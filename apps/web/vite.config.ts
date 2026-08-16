import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  // ONNX Runtimeはimport.meta.urlを基準にWASMを読み込む。事前バンドルすると
  // 開発サーバー上で相対先のWASMが失われるため、元のモジュールとして配信する。
  optimizeDeps: {
    exclude: ["onnxruntime-web"],
  },
});
