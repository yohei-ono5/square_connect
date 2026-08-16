const MODEL_SIZE = 320;
const MAX_OUTPUT_EDGE = 2400;
const MODEL_URL = `${import.meta.env.BASE_URL}models/u2netp.onnx`;

export type BackgroundRemovalStage = "preparing" | "loading-model" | "processing" | "compositing";

export type BackgroundRemovalMetrics = {
  backend: "webgpu" | "wasm";
  modelLoadMs: number;
  inferenceMs: number;
  totalMs: number;
  outputWidth: number;
  outputHeight: number;
};

export type BackgroundRemovalResult = {
  file: File;
  metrics: BackgroundRemovalMetrics;
};

type WorkerResult = {
  type: "result";
  id: string;
  backend: "webgpu" | "wasm";
  mask: ArrayBuffer;
  modelLoadMs: number;
  inferenceMs: number;
};

type WorkerFailure = {
  type: "error";
  id: string;
  message: string;
};

type PendingInference = {
  resolve: (result: WorkerResult) => void;
  reject: (error: Error) => void;
};

let inferenceWorker: Worker | null = null;
const pendingInferences = new Map<string, PendingInference>();

function getInferenceWorker(): Worker {
  if (inferenceWorker) return inferenceWorker;
  inferenceWorker = new Worker(new URL("./backgroundRemoval.worker.ts", import.meta.url), {
    type: "module",
  });
  inferenceWorker.addEventListener("message", (event: MessageEvent<WorkerResult | WorkerFailure>) => {
    const pending = pendingInferences.get(event.data.id);
    if (!pending) return;
    pendingInferences.delete(event.data.id);
    if (event.data.type === "error") {
      pending.reject(new Error(event.data.message));
      return;
    }
    pending.resolve(event.data);
  });
  inferenceWorker.addEventListener("error", () => {
    for (const pending of pendingInferences.values()) {
      pending.reject(new Error("背景処理を開始できませんでした"));
    }
    pendingInferences.clear();
    inferenceWorker?.terminate();
    inferenceWorker = null;
  });
  return inferenceWorker;
}

function runInference(input: Float32Array): Promise<WorkerResult> {
  const id = crypto.randomUUID();
  const worker = getInferenceWorker();
  return new Promise((resolve, reject) => {
    pendingInferences.set(id, { resolve, reject });
    worker.postMessage({
      type: "run",
      id,
      modelUrl: MODEL_URL,
      input: input.buffer,
      width: MODEL_SIZE,
      height: MODEL_SIZE,
    }, [input.buffer]);
  });
}

function makeCanvas(width: number, height: number): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

function canvasContext(canvas: HTMLCanvasElement): CanvasRenderingContext2D {
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) throw new Error("画像処理を開始できませんでした");
  return context;
}

function outputDimensions(width: number, height: number) {
  const scale = Math.min(1, MAX_OUTPUT_EDGE / Math.max(width, height));
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

function prepareInput(bitmap: ImageBitmap): Float32Array {
  const canvas = makeCanvas(MODEL_SIZE, MODEL_SIZE);
  const context = canvasContext(canvas);
  context.drawImage(bitmap, 0, 0, MODEL_SIZE, MODEL_SIZE);
  const pixels = context.getImageData(0, 0, MODEL_SIZE, MODEL_SIZE).data;
  const planeSize = MODEL_SIZE * MODEL_SIZE;
  const tensor = new Float32Array(planeSize * 3);
  const means = [0.485, 0.456, 0.406];
  const standardDeviations = [0.229, 0.224, 0.225];

  for (let pixelIndex = 0; pixelIndex < planeSize; pixelIndex += 1) {
    const rgbaIndex = pixelIndex * 4;
    for (let channel = 0; channel < 3; channel += 1) {
      tensor[channel * planeSize + pixelIndex] =
        (pixels[rgbaIndex + channel] / 255 - means[channel]) / standardDeviations[channel];
    }
  }
  return tensor;
}

export function normalizeMaskValues(values: Float32Array): Uint8ClampedArray {
  let minimum = Number.POSITIVE_INFINITY;
  let maximum = Number.NEGATIVE_INFINITY;
  for (const value of values) {
    minimum = Math.min(minimum, value);
    maximum = Math.max(maximum, value);
  }
  const range = maximum - minimum;
  const normalized = new Uint8ClampedArray(values.length);
  if (!Number.isFinite(range) || range <= Number.EPSILON) return normalized;
  for (let index = 0; index < values.length; index += 1) {
    normalized[index] = Math.round(((values[index] - minimum) / range) * 255);
  }
  return normalized;
}

function maskCanvas(values: Float32Array): HTMLCanvasElement {
  const normalized = normalizeMaskValues(values);
  const canvas = makeCanvas(MODEL_SIZE, MODEL_SIZE);
  const context = canvasContext(canvas);
  const image = context.createImageData(MODEL_SIZE, MODEL_SIZE);
  for (let index = 0; index < normalized.length; index += 1) {
    const rgbaIndex = index * 4;
    image.data[rgbaIndex] = 255;
    image.data[rgbaIndex + 1] = 255;
    image.data[rgbaIndex + 2] = 255;
    image.data[rgbaIndex + 3] = normalized[index];
  }
  context.putImageData(image, 0, 0);
  return canvas;
}

function canvasToJpeg(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error("白背景画像を作成できませんでした"));
    }, "image/jpeg", 0.92);
  });
}

function processedFileName(fileName: string): string {
  const baseName = fileName.replace(/\.[^.]+$/, "") || "photo";
  return `${baseName}-white-background.jpg`;
}

export async function removeBackgroundLocally(
  file: File,
  onStage?: (stage: BackgroundRemovalStage) => void,
): Promise<BackgroundRemovalResult> {
  const startedAt = performance.now();
  onStage?.("preparing");
  const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
  try {
    const input = prepareInput(bitmap);
    onStage?.("loading-model");
    const inference = await runInference(input);
    onStage?.("processing");

    const expectedMaskLength = MODEL_SIZE * MODEL_SIZE;
    const mask = new Float32Array(inference.mask);
    if (mask.length < expectedMaskLength) throw new Error("切り抜きマスクのサイズが不正です");

    onStage?.("compositing");
    const dimensions = outputDimensions(bitmap.width, bitmap.height);
    const output = makeCanvas(dimensions.width, dimensions.height);
    const context = canvasContext(output);
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = "high";
    context.drawImage(bitmap, 0, 0, dimensions.width, dimensions.height);
    context.globalCompositeOperation = "destination-in";
    context.drawImage(maskCanvas(mask.subarray(0, expectedMaskLength)), 0, 0, dimensions.width, dimensions.height);
    context.globalCompositeOperation = "destination-over";
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, dimensions.width, dimensions.height);
    context.globalCompositeOperation = "source-over";

    const blob = await canvasToJpeg(output);
    return {
      file: new File([blob], processedFileName(file.name), {
        type: "image/jpeg",
        lastModified: Date.now(),
      }),
      metrics: {
        backend: inference.backend,
        modelLoadMs: inference.modelLoadMs,
        inferenceMs: inference.inferenceMs,
        totalMs: performance.now() - startedAt,
        outputWidth: dimensions.width,
        outputHeight: dimensions.height,
      },
    };
  } finally {
    bitmap.close();
  }
}
