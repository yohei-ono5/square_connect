import * as ort from "onnxruntime-web/webgpu";

type InferenceRequest = {
  type: "run";
  id: string;
  modelUrl: string;
  input: ArrayBuffer;
  width: number;
  height: number;
};

type InferenceSuccess = {
  type: "result";
  id: string;
  backend: "webgpu" | "wasm";
  mask: ArrayBuffer;
  modelLoadMs: number;
  inferenceMs: number;
};

type InferenceFailure = {
  type: "error";
  id: string;
  message: string;
};

let sessionPromise: Promise<{
  session: ort.InferenceSession;
  backend: "webgpu" | "wasm";
  modelLoadMs: number;
}> | null = null;

ort.env.wasm.numThreads = 1;
ort.env.wasm.proxy = false;

async function createSession(modelUrl: string) {
  const startedAt = performance.now();
  const supportsWebGpu = "gpu" in navigator;
  const session = await ort.InferenceSession.create(modelUrl, {
    // WebGPUで未対応の演算子や初期化失敗があっても、同じセッション作成の中で
    // WASMへフォールバックさせる。別々に初期化すると失敗状態が残る場合がある。
    executionProviders: supportsWebGpu ? ["webgpu", "wasm"] : ["wasm"],
    graphOptimizationLevel: "all",
  });
  return {
    session,
    backend: supportsWebGpu ? "webgpu" as const : "wasm" as const,
    modelLoadMs: performance.now() - startedAt,
  };
}

self.addEventListener("message", async (event: MessageEvent<InferenceRequest>) => {
  if (event.data.type !== "run") return;
  const { id, modelUrl, input, width, height } = event.data;

  try {
    sessionPromise ??= createSession(modelUrl);
    const { session, backend, modelLoadMs } = await sessionPromise;
    const inputName = session.inputNames[0];
    const outputName = session.outputNames[0];
    if (!inputName || !outputName) throw new Error("モデルの入出力を確認できませんでした");

    const tensor = new ort.Tensor("float32", new Float32Array(input), [1, 3, height, width]);
    const inferenceStartedAt = performance.now();
    const outputs = await session.run({ [inputName]: tensor });
    const inferenceMs = performance.now() - inferenceStartedAt;
    const output = outputs[outputName];
    if (!output || !(output.data instanceof Float32Array)) {
      throw new Error("切り抜きマスクを作成できませんでした");
    }

    const mask = output.data.slice().buffer;
    const response: InferenceSuccess = {
      type: "result",
      id,
      backend,
      mask,
      modelLoadMs,
      inferenceMs,
    };
    self.postMessage(response, { transfer: [mask] });
  } catch (error) {
    // 初期化失敗を保持すると再試行できないため、次回はセッション作成からやり直す。
    sessionPromise = null;
    const response: InferenceFailure = {
      type: "error",
      id,
      message: error instanceof Error ? error.message : "背景処理に失敗しました",
    };
    self.postMessage(response);
  }
});
