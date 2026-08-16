import * as ort from "onnxruntime-web/webgpu";

type InferenceRequest = {
  type: "run";
  id: string;
  encoderUrl: string;
  decoderUrl: string;
  input: ArrayBuffer;
  inputWidth: number;
  inputHeight: number;
  pointCoords: number[];
  pointLabels: number[];
};

type ModelSessions = {
  encoder: ort.InferenceSession;
  decoder: ort.InferenceSession;
  backend: "webgpu" | "wasm";
  modelLoadMs: number;
};

let sessionsPromise: Promise<ModelSessions> | null = null;

ort.env.wasm.numThreads = 1;
ort.env.wasm.proxy = false;

async function createSessions(encoderUrl: string, decoderUrl: string): Promise<ModelSessions> {
  const startedAt = performance.now();
  const supportsWebGpu = "gpu" in navigator;
  const executionProviders = supportsWebGpu ? ["webgpu", "wasm"] : ["wasm"];
  // ONNX Runtime WebはWebGPUセッションを同時に初期化できないため、
  // エンコーダーとデコーダーを順番に準備する。
  const encoder = await ort.InferenceSession.create(encoderUrl, {
    executionProviders,
    graphOptimizationLevel: "all",
  });
  const decoder = await ort.InferenceSession.create(decoderUrl, {
    executionProviders,
    graphOptimizationLevel: "all",
  });
  return {
    encoder,
    decoder,
    backend: supportsWebGpu ? "webgpu" : "wasm",
    modelLoadMs: performance.now() - startedAt,
  };
}

self.addEventListener("message", async (event: MessageEvent<InferenceRequest>) => {
  if (event.data.type !== "run") return;
  const {
    id,
    encoderUrl,
    decoderUrl,
    input,
    inputWidth,
    inputHeight,
    pointCoords,
    pointLabels,
  } = event.data;

  try {
    sessionsPromise ??= createSessions(encoderUrl, decoderUrl);
    const { encoder, decoder, backend, modelLoadMs } = await sessionsPromise;

    const encoderStartedAt = performance.now();
    const encoderOutputs = await encoder.run({
      input_image: new ort.Tensor(
        "float32",
        new Float32Array(input),
        [inputHeight, inputWidth, 3],
      ),
    });
    const encoderMs = performance.now() - encoderStartedAt;
    const imageEmbeddings = encoderOutputs.image_embeddings;
    if (!imageEmbeddings) throw new Error("画像の特徴を解析できませんでした");

    if (pointCoords.length !== pointLabels.length * 2) {
      throw new Error("なぞり指定の座標が不正です");
    }
    const pointCoordsTensor = new ort.Tensor(
      "float32",
      new Float32Array(pointCoords),
      [1, pointLabels.length, 2],
    );
    const pointLabelsTensor = new ort.Tensor(
      "float32",
      new Float32Array(pointLabels),
      [1, pointLabels.length],
    );
    const decoderStartedAt = performance.now();
    const decoderOutputs = await decoder.run({
      image_embeddings: imageEmbeddings,
      point_coords: pointCoordsTensor,
      point_labels: pointLabelsTensor,
      mask_input: new ort.Tensor("float32", new Float32Array(256 * 256), [1, 1, 256, 256]),
      has_mask_input: new ort.Tensor("float32", new Float32Array([0]), [1]),
      orig_im_size: new ort.Tensor(
        "float32",
        new Float32Array([inputHeight, inputWidth]),
        [2],
      ),
    });
    const decoderMs = performance.now() - decoderStartedAt;
    const output = decoderOutputs.masks;
    if (!output || !(output.data instanceof Float32Array)) {
      throw new Error("指定範囲の切り抜きマスクを作成できませんでした");
    }

    const mask = output.data.slice().buffer;
    self.postMessage({
      type: "result",
      id,
      backend,
      mask,
      modelLoadMs,
      encoderMs,
      decoderMs,
    }, { transfer: [mask] });
  } catch (error) {
    sessionsPromise = null;
    self.postMessage({
      type: "error",
      id,
      message: error instanceof Error ? error.message : "なぞり指定の背景処理に失敗しました",
    });
  }
});
