import type { MockItem } from "../store/ItemsContext";

export type ArchiveReason = "Squareで削除済み" | "売切" | "手動アーカイブ";

export function getArchiveReason(item: MockItem): ArchiveReason {
  if (item.squareDeletedAt) return "Squareで削除済み";
  if (item.squareObjectId && item.inventoryCount === 0) return "売切";
  return "手動アーカイブ";
}

export function formatArchivedAt(value: string | null | undefined): string {
  if (!value) return "日時不明";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "日時不明";
  return new Intl.DateTimeFormat("ja-JP", {
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}
