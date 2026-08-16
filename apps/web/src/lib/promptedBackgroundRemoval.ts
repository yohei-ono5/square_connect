import { refineForegroundByBackgroundColor } from "./backgroundColorRefinement";

const MODEL_WIDTH = 1024;
const MODEL_HEIGHT = 684;
const MAX_ANALYSIS_EDGE = 640;
const MAX_SQUARE_IMAGE_BYTES = 15_000_000;
const JPEG_QUALITY_CANDIDATES = [0.98, 0.95, 0.92] as const;
const ENCODER_URL = `${import.meta.env.BASE_URL}models/mobile_sam.encoder.quant.onnx`;
const DECODER_URL = `${import.meta.env.BASE_URL}models/mobile_sam.decoder.quant.onnx`;

export type SelectionBox = {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
};

export type SelectionPoint = {
  x: number;
  y: number;
};

export type BackgroundSelectionPrompt = {
  box: SelectionBox;
  boundaryPoints: SelectionPoint[];
};

export type PromptedRemovalStage =
  | "preparing"
  | "loading-model"
  | "encoding"
  | "segmenting"
  | "compositing";

export type PromptedRemovalMetrics = {
  backend: "webgpu" | "wasm";
  modelLoadMs: number;
  encoderMs: number;
  decoderMs: number;
  totalMs: number;
  outputWidth: number;
  outputHeight: number;
};

export type PromptedRemovalResult = {
  file: File;
  metrics: PromptedRemovalMetrics;
};

type WorkerSuccess = {
  type: "result";
  id: string;
  backend: "webgpu" | "wasm";
  mask: ArrayBuffer;
  modelLoadMs: number;
  encoderMs: number;
  decoderMs: number;
};

type WorkerFailure = {
  type: "error";
  id: string;
  message: string;
};

type PendingInference = {
  resolve: (result: WorkerSuccess) => void;
  reject: (error: Error) => void;
};

let inferenceWorker: Worker | null = null;
const pendingInferences = new Map<string, PendingInference>();

function getInferenceWorker(): Worker {
  if (inferenceWorker) return inferenceWorker;
  inferenceWorker = new Worker(new URL("./promptedBackgroundRemoval.worker.ts", import.meta.url), {
    type: "module",
  });
  inferenceWorker.addEventListener("message", (event: MessageEvent<WorkerSuccess | WorkerFailure>) => {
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
      pending.reject(new Error("なぞり指定の背景処理を開始できませんでした"));
    }
    pendingInferences.clear();
    inferenceWorker?.terminate();
    inferenceWorker = null;
  });
  return inferenceWorker;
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

function modelInput(bitmap: ImageBitmap) {
  const scale = Math.min(MODEL_WIDTH / bitmap.width, MODEL_HEIGHT / bitmap.height);
  const scaledWidth = Math.max(1, Math.round(bitmap.width * scale));
  const scaledHeight = Math.max(1, Math.round(bitmap.height * scale));
  const canvas = makeCanvas(MODEL_WIDTH, MODEL_HEIGHT);
  const context = canvasContext(canvas);
  context.fillStyle = "#000";
  context.fillRect(0, 0, MODEL_WIDTH, MODEL_HEIGHT);
  context.drawImage(bitmap, 0, 0, scaledWidth, scaledHeight);
  const pixels = context.getImageData(0, 0, MODEL_WIDTH, MODEL_HEIGHT).data;
  const input = new Float32Array(MODEL_WIDTH * MODEL_HEIGHT * 3);
  for (let pixelIndex = 0; pixelIndex < MODEL_WIDTH * MODEL_HEIGHT; pixelIndex += 1) {
    const rgbaIndex = pixelIndex * 4;
    const rgbIndex = pixelIndex * 3;
    input[rgbIndex] = pixels[rgbaIndex];
    input[rgbIndex + 1] = pixels[rgbaIndex + 1];
    input[rgbIndex + 2] = pixels[rgbaIndex + 2];
  }
  return { input, scale, scaledWidth, scaledHeight };
}

export function createPromptInputs(
  prompt: BackgroundSelectionPrompt,
  imageWidth: number,
  imageHeight: number,
  scale: number,
): { pointCoords: number[]; pointLabels: number[] } {
  return {
    pointCoords: [
      prompt.box.x1 * imageWidth * scale,
      prompt.box.y1 * imageHeight * scale,
      prompt.box.x2 * imageWidth * scale,
      prompt.box.y2 * imageHeight * scale,
      0,
      0,
    ],
    pointLabels: [2, 3, -1],
  };
}

export function selectionBoxFromPoints(points: SelectionPoint[]): SelectionBox | null {
  if (points.length === 0) return null;
  return points.reduce<SelectionBox>((box, point) => ({
    x1: Math.min(box.x1, point.x),
    y1: Math.min(box.y1, point.y),
    x2: Math.max(box.x2, point.x),
    y2: Math.max(box.y2, point.y),
  }), {
    x1: points[0].x,
    y1: points[0].y,
    x2: points[0].x,
    y2: points[0].y,
  });
}

function runInference(
  input: Float32Array,
  prompt: BackgroundSelectionPrompt,
  imageWidth: number,
  imageHeight: number,
  scale: number,
): Promise<WorkerSuccess> {
  const id = crypto.randomUUID();
  const worker = getInferenceWorker();
  return new Promise((resolve, reject) => {
    pendingInferences.set(id, { resolve, reject });
    const { pointCoords, pointLabels } = createPromptInputs(
      prompt,
      imageWidth,
      imageHeight,
      scale,
    );
    worker.postMessage({
      type: "run",
      id,
      encoderUrl: ENCODER_URL,
      decoderUrl: DECODER_URL,
      input: input.buffer,
      inputWidth: MODEL_WIDTH,
      inputHeight: MODEL_HEIGHT,
      pointCoords,
      pointLabels,
    }, [input.buffer]);
  });
}

export function maskLogitToAlpha(logit: number): number {
  // SAMの境界値は0。狭い範囲だけをなだらかにして、輪郭のギザつきを抑える。
  const normalized = Math.max(0, Math.min(1, (logit + 0.75) / 1.5));
  return Math.round(normalized * normalized * (3 - 2 * normalized) * 255);
}

function maskCanvas(values: Float32Array): HTMLCanvasElement {
  const canvas = makeCanvas(MODEL_WIDTH, MODEL_HEIGHT);
  const context = canvasContext(canvas);
  const image = context.createImageData(MODEL_WIDTH, MODEL_HEIGHT);
  for (let index = 0; index < MODEL_WIDTH * MODEL_HEIGHT; index += 1) {
    const rgbaIndex = index * 4;
    image.data[rgbaIndex] = 255;
    image.data[rgbaIndex + 1] = 255;
    image.data[rgbaIndex + 2] = 255;
    image.data[rgbaIndex + 3] = maskLogitToAlpha(values[index] ?? -1);
  }
  context.putImageData(image, 0, 0);
  return canvas;
}

function boundaryCanvas(
  points: SelectionPoint[],
  width: number,
  height: number,
): HTMLCanvasElement {
  const canvas = makeCanvas(width, height);
  const context = canvasContext(canvas);
  if (points.length < 3) return canvas;
  context.fillStyle = "#fff";
  context.beginPath();
  context.moveTo(points[0].x * width, points[0].y * height);
  for (const point of points.slice(1)) {
    context.lineTo(point.x * width, point.y * height);
  }
  context.closePath();
  context.fill();
  return canvas;
}

function analysisDimensions(width: number, height: number) {
  const scale = Math.min(1, MAX_ANALYSIS_EDGE / Math.max(width, height));
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

function alphaValues(canvas: HTMLCanvasElement): Uint8ClampedArray {
  const pixels = canvasContext(canvas).getImageData(0, 0, canvas.width, canvas.height).data;
  const alpha = new Uint8ClampedArray(canvas.width * canvas.height);
  for (let index = 0; index < alpha.length; index += 1) {
    alpha[index] = pixels[index * 4 + 3];
  }
  return alpha;
}

function alphaCanvas(
  alpha: Uint8ClampedArray,
  width: number,
  height: number,
): HTMLCanvasElement {
  const canvas = makeCanvas(width, height);
  const context = canvasContext(canvas);
  const image = context.createImageData(width, height);
  for (let index = 0; index < alpha.length; index += 1) {
    const rgbaIndex = index * 4;
    image.data[rgbaIndex] = 255;
    image.data[rgbaIndex + 1] = 255;
    image.data[rgbaIndex + 2] = 255;
    image.data[rgbaIndex + 3] = alpha[index];
  }
  context.putImageData(image, 0, 0);
  return canvas;
}

function refinedSelectionMask(
  bitmap: ImageBitmap,
  prompt: BackgroundSelectionPrompt,
  samMask: Float32Array,
  prepared: { scaledWidth: number; scaledHeight: number },
): HTMLCanvasElement {
  const dimensions = analysisDimensions(bitmap.width, bitmap.height);
  const image = makeCanvas(dimensions.width, dimensions.height);
  const imageContext = canvasContext(image);
  imageContext.drawImage(bitmap, 0, 0, dimensions.width, dimensions.height);
  const rgba = imageContext.getImageData(0, 0, dimensions.width, dimensions.height).data;

  const boundary = boundaryCanvas(
    prompt.boundaryPoints,
    dimensions.width,
    dimensions.height,
  );
  const insideMask = alphaValues(boundary);

  const scaledSamMask = makeCanvas(dimensions.width, dimensions.height);
  const samContext = canvasContext(scaledSamMask);
  samContext.imageSmoothingEnabled = true;
  samContext.imageSmoothingQuality = "high";
  samContext.drawImage(
    maskCanvas(samMask),
    0,
    0,
    prepared.scaledWidth,
    prepared.scaledHeight,
    0,
    0,
    dimensions.width,
    dimensions.height,
  );

  return alphaCanvas(refineForegroundByBackgroundColor({
    rgba,
    width: dimensions.width,
    height: dimensions.height,
    insideMask,
    samAlpha: alphaValues(scaledSamMask),
  }), dimensions.width, dimensions.height);
}

export function outputDimensions(width: number, height: number) {
  return {
    width: Math.max(1, Math.round(width)),
    height: Math.max(1, Math.round(height)),
  };
}

function canvasToJpegAtQuality(canvas: HTMLCanvasElement, quality: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error("白背景画像を作成できませんでした"));
    }, "image/jpeg", quality);
  });
}

async function canvasToJpeg(canvas: HTMLCanvasElement): Promise<Blob> {
  let lastBlob: Blob | null = null;
  for (const quality of JPEG_QUALITY_CANDIDATES) {
    lastBlob = await canvasToJpegAtQuality(canvas, quality);
    if (lastBlob.size <= MAX_SQUARE_IMAGE_BYTES) return lastBlob;
  }
  return lastBlob as Blob;
}

function processedFileName(fileName: string): string {
  const baseName = fileName.replace(/\.[^.]+$/, "") || "photo";
  return `${baseName}-selected-white-background.jpg`;
}

export async function removeSelectedBackgroundLocally(
  file: File,
  prompt: BackgroundSelectionPrompt,
  onStage?: (stage: PromptedRemovalStage) => void,
): Promise<PromptedRemovalResult> {
  const startedAt = performance.now();
  onStage?.("preparing");
  const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
  try {
    const prepared = modelInput(bitmap);
    onStage?.("loading-model");
    const inferencePromise = runInference(
      prepared.input,
      prompt,
      bitmap.width,
      bitmap.height,
      prepared.scale,
    );
    onStage?.("encoding");
    const inference = await inferencePromise;
    onStage?.("segmenting");
    const mask = new Float32Array(inference.mask);
    if (mask.length < MODEL_WIDTH * MODEL_HEIGHT) {
      throw new Error("切り抜きマスクのサイズが不正です");
    }

    onStage?.("compositing");
    const dimensions = outputDimensions(bitmap.width, bitmap.height);
    const output = makeCanvas(dimensions.width, dimensions.height);
    const context = canvasContext(output);
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = "high";
    context.drawImage(bitmap, 0, 0, dimensions.width, dimensions.height);
    context.globalCompositeOperation = "destination-in";
    // 囲み外から背景色を学習し、内側へ色が連続する背景だけを除外する。
    // MobileSAMは境界判定の補助に使い、囲み線自体を最終輪郭にはしない。
    context.drawImage(
      refinedSelectionMask(bitmap, prompt, mask, prepared),
      0,
      0,
      dimensions.width,
      dimensions.height,
    );
    context.globalCompositeOperation = "destination-over";
    context.fillStyle = "#fff";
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
        encoderMs: inference.encoderMs,
        decoderMs: inference.decoderMs,
        totalMs: performance.now() - startedAt,
        outputWidth: dimensions.width,
        outputHeight: dimensions.height,
      },
    };
  } finally {
    bitmap.close();
  }
}
