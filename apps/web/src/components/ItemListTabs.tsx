import { NavLink } from "react-router-dom";

export function ItemListTabs({
  activeCount,
  archivedCount,
  archivedCountLoading = false,
}: {
  activeCount: number;
  archivedCount: number;
  archivedCountLoading?: boolean;
}) {
  return (
    <nav className="item-list-tabs" aria-label="商品一覧の切り替え">
      <NavLink
        to="/"
        end
        className={({ isActive }) => `item-list-tab ${isActive ? "active" : ""}`.trim()}
      >
        <span>商品一覧</span>
        <span className="item-list-tab-count">{activeCount}件</span>
      </NavLink>
      <NavLink
        to="/archives"
        className={({ isActive }) => `item-list-tab ${isActive ? "active" : ""}`.trim()}
      >
        <span>アーカイブ</span>
        <span className="item-list-tab-count">
          {archivedCountLoading ? "読込中" : `${archivedCount}件`}
        </span>
      </NavLink>
    </nav>
  );
}
