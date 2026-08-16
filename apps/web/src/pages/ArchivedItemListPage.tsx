import { useEffect, useMemo, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { ItemListTabs } from "../components/ItemListTabs";
import { formatArchivedAt, getArchiveReason } from "../lib/archivePresentation";
import {
  sortCategoriesForRegistration,
  sortParentCategoriesForRegistration,
} from "../lib/categorySorting";
import { useItems, type MockItem, type SquareCategory } from "../store/ItemsContext";

type SortKey = "archivedDesc" | "mgmtNoAsc" | "mgmtNoDesc" | "priceAsc" | "priceDesc" | "title";
type CategoryOption = Pick<SquareCategory, "id" | "name" | "parentName">;

function matchesQuery(item: MockItem, query: string): boolean {
  const normalized = query.trim().toLowerCase();
  return !normalized
    || item.title.toLowerCase().includes(normalized)
    || item.mgmtNo.toLowerCase().includes(normalized);
}

function matchesCategory(
  item: MockItem,
  parent: CategoryOption | undefined,
  child: CategoryOption | undefined,
  categories: SquareCategory[],
): boolean {
  if (!parent) return true;
  if (child) return item.categoryId === child.id || (!item.categoryId && item.category === child.name);

  if (item.categoryId) {
    const itemCategory = categories.find((category) => category.id === item.categoryId);
    return itemCategory?.id === parent.id || itemCategory?.parentId === parent.id;
  }
  if (!item.category) return false;
  return categories.some((category) =>
    category.name === item.category
    && (category.id === parent.id || category.parentId === parent.id));
}

export function ArchivedItemListPage() {
  const location = useLocation();
  const navigationNotice = (location.state as { notice?: string } | null)?.notice;
  const {
    companyName,
    items,
    archivedItems,
    archivedItemsLoading,
    archivedItemsError,
    reloadItems,
    reloadArchivedItems,
    squareCategories,
    categoriesLoading,
    categoriesError,
    loadSquareCategories,
  } = useItems();
  const [query, setQuery] = useState("");
  const [parentCategoryId, setParentCategoryId] = useState("");
  const [childCategoryId, setChildCategoryId] = useState("");
  const [sortKey, setSortKey] = useState<SortKey>("archivedDesc");

  useEffect(() => {
    loadSquareCategories();
  }, [loadSquareCategories]);

  useEffect(() => {
    const handleFocus = () => {
      void Promise.all([reloadItems(), reloadArchivedItems()]).catch((error: unknown) => {
        console.error("Archived item list refresh on focus failed", error);
      });
    };
    window.addEventListener("focus", handleFocus);
    return () => window.removeEventListener("focus", handleFocus);
  }, [reloadArchivedItems, reloadItems]);

  const parentCategories = useMemo(
    () => sortParentCategoriesForRegistration(squareCategories ?? [], archivedItems),
    [archivedItems, squareCategories],
  );
  const selectedParentCategory = useMemo(
    () => parentCategories.find((category) => category.id === parentCategoryId),
    [parentCategories, parentCategoryId],
  );
  const childCategories = useMemo(
    () => sortCategoriesForRegistration(
      (squareCategories ?? []).filter((category) => category.parentId === selectedParentCategory?.id),
      archivedItems,
    ),
    [archivedItems, selectedParentCategory?.id, squareCategories],
  );
  const selectedChildCategory = useMemo(
    () => childCategories.find((category) => category.id === childCategoryId),
    [childCategories, childCategoryId],
  );

  const visibleItems = useMemo(() => {
    const filtered = archivedItems.filter((item) =>
      matchesQuery(item, query)
      && matchesCategory(item, selectedParentCategory, selectedChildCategory, squareCategories ?? []));

    if (sortKey === "archivedDesc") {
      filtered.sort((a, b) => Date.parse(b.archivedAt ?? "") - Date.parse(a.archivedAt ?? ""));
    }
    if (sortKey === "mgmtNoAsc") filtered.sort((a, b) => Number(a.mgmtNo) - Number(b.mgmtNo));
    if (sortKey === "mgmtNoDesc") filtered.sort((a, b) => Number(b.mgmtNo) - Number(a.mgmtNo));
    if (sortKey === "priceAsc") filtered.sort((a, b) => a.price - b.price);
    if (sortKey === "priceDesc") filtered.sort((a, b) => b.price - a.price);
    if (sortKey === "title") filtered.sort((a, b) => a.title.localeCompare(b.title, "ja"));
    return filtered;
  }, [archivedItems, query, selectedParentCategory, selectedChildCategory, sortKey, squareCategories]);

  return (
    <div className="screen">
      <div className="header">
        <div className="item-list-header-row">
          <h1 className="item-list-title">
            {companyName && <span className="item-list-company-name">{companyName}</span>}
            <span>商品一覧</span>
          </h1>
          <Link to="/items/new" className="btn btn-primary">登録</Link>
        </div>
      </div>

      <div className="content item-list-controls" style={{ paddingBottom: 0 }}>
        <ItemListTabs
          activeCount={items.length}
          archivedCount={archivedItems.length}
          archivedCountLoading={archivedItemsLoading}
        />
        {navigationNotice && <p className="list-notice" role="status">{navigationNotice}</p>}
        <div className="filter-bar">
          <input
            className="input"
            placeholder="商品名・SKUで検索"
            aria-label="アーカイブ商品を検索"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          <div className="filter-options">
            <select
              className="select"
              aria-label="大カテゴリで絞り込み"
              value={parentCategoryId}
              onChange={(event) => {
                setParentCategoryId(event.target.value);
                setChildCategoryId("");
              }}
              disabled={categoriesLoading}
            >
              <option value="">大カテゴリ：すべて</option>
              {parentCategories.map((category) => (
                <option key={category.id} value={category.id}>{category.name}</option>
              ))}
            </select>
            <select
              className="select"
              aria-label="中カテゴリで絞り込み"
              value={childCategoryId}
              onChange={(event) => setChildCategoryId(event.target.value)}
              disabled={categoriesLoading || !selectedParentCategory || childCategories.length === 0}
            >
              <option value="">
                {!selectedParentCategory
                  ? "中カテゴリ：すべて"
                  : childCategories.length === 0 ? "中カテゴリなし" : "中カテゴリ：すべて"}
              </option>
              {childCategories.map((category) => (
                <option key={category.id} value={category.id}>{category.name}</option>
              ))}
            </select>
          </div>
          <div className="filter-meta">
            <span className="filter-count">{visibleItems.length}件</span>
            <label className="filter-sort-label">
              <span>並び替え</span>
              <select
                className="select filter-sort"
                aria-label="アーカイブ商品の並び順"
                value={sortKey}
                onChange={(event) => setSortKey(event.target.value as SortKey)}
              >
                <option value="archivedDesc">新しく追加された順</option>
                <option value="mgmtNoAsc">商品番号 昇順</option>
                <option value="mgmtNoDesc">商品番号 降順</option>
                <option value="priceAsc">価格が安い順</option>
                <option value="priceDesc">価格が高い順</option>
                <option value="title">商品名順</option>
              </select>
            </label>
          </div>
          {categoriesLoading && <p className="filter-message">Squareのカテゴリを取得中…</p>}
          {categoriesError && <p className="form-error filter-message">{categoriesError}</p>}
        </div>
      </div>

      {archivedItemsLoading ? (
        <div className="content"><p className="empty-message">アーカイブを読み込んでいます…</p></div>
      ) : archivedItemsError ? (
        <div className="content"><p className="form-error">{archivedItemsError}</p></div>
      ) : archivedItems.length === 0 ? (
        <div className="content archive-empty-state">
          <p className="archive-empty-title">アーカイブされた商品はありません</p>
          <p className="empty-message">売切やSquareで削除済みの商品は、今後こちらに表示されます。</p>
        </div>
      ) : visibleItems.length === 0 ? (
        <div className="content"><p className="empty-message">条件に一致する商品がありません。</p></div>
      ) : (
        <ul className="list archived-item-list">
          {visibleItems.map((item) => {
            const reason = getArchiveReason(item);
            return (
              <li key={item.id} className="list-item archived-list-item">
                <div className="archived-item-primary">
                  <p className="list-item-title">{item.title || "（商品名未設定）"}</p>
                  <p className="subtitle">{item.mgmtNo} ・ ¥{item.price.toLocaleString()}</p>
                </div>
                <div className="archived-item-meta">
                  <span className={`badge archive-reason archive-reason-${reason === "売切" ? "sold-out" : reason === "Squareで削除済み" ? "square-deleted" : "manual"}`}>
                    {reason}
                  </span>
                  <time dateTime={item.archivedAt ?? undefined}>
                    {formatArchivedAt(item.archivedAt)}
                  </time>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
