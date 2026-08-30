import type { BackgroundRemovalMetrics, BackgroundRemovalStage } from "./backgroundRemoval";
import type { PromptedRemovalMetrics, PromptedRemovalStage } from "./promptedBackgroundRemoval";

// クイック登録・商品詳細のどちらの写真追加からも同じ白抜き処理・表示文言を使う。
export type PhotoProcessingMetrics =
  | ({ mode: "automatic" } & BackgroundRemovalMetrics)
  | ({ mode: "selection" } & PromptedRemovalMetrics);

export type PhotoProcessingStage = BackgroundRemovalStage | PromptedRemovalStage;

export const BACKGROUND_STAGE_LABELS: Record<PhotoProcessingStage, string> = {
  preparing: "画像を準備中…",
  "loading-model": "モデルを準備して切り抜き中…",
  processing: "商品を切り抜き中…",
  encoding: "指定した写真を解析中…",
  segmenting: "囲んだ商品を切り抜き中…",
  compositing: "白背景を作成中…",
};

export function formatBackgroundRemovalSeconds(milliseconds: number): string {
  return `${(milliseconds / 1000).toFixed(1)}秒`;
}
