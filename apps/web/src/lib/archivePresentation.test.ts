import { describe, expect, it } from "vitest";
import type { MockItem } from "../store/ItemsContext";
import { formatArchivedAt, getArchiveReason } from "./archivePresentation";

function item(patch: Partial<MockItem> = {}): MockItem {
  return {
    id: "item-1",
    storeId: "store-1",
    status: "draft",
    mgmtNo: "001",
    title: "テスト商品",
    price: 1000,
    inventoryCount: 1,
    gender: null,
    category: null,
    categoryId: null,
    size: null,
    condition: null,
    measurements: null,
    description: null,
    squareObjectId: null,
    photos: [],
    ...patch,
  };
}

describe("getArchiveReason", () => {
  it("Square削除済みを最優先で表示する", () => {
    expect(getArchiveReason(item({
      squareObjectId: "square-1",
      squareDeletedAt: "2026-08-16T01:00:00.000Z",
      inventoryCount: 0,
    }))).toBe("Squareで削除済み");
  });

  it("Square登録済みで在庫0なら売切と表示する", () => {
    expect(getArchiveReason(item({ squareObjectId: "square-1", inventoryCount: 0 }))).toBe("売切");
  });

  it("それ以外は手動アーカイブと表示する", () => {
    expect(getArchiveReason(item())).toBe("手動アーカイブ");
  });
});

describe("formatArchivedAt", () => {
  it("不正な日時は日時不明と表示する", () => {
    expect(formatArchivedAt("invalid")).toBe("日時不明");
    expect(formatArchivedAt(null)).toBe("日時不明");
  });
});
