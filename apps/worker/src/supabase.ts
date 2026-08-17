export type SupabaseConfig = {
  url: string;
  secretKey: string;
  authorization?: string;
};

export type ItemPhotoRecord = {
  item_photo_id: string;
  item_id: string;
  role: "main" | "sub";
  storage_path: string;
  square_image_id: string | null;
  width: number | null;
  height: number | null;
  sort: number;
  pending_delete_at: string | null;
  deleted_at: string | null;
};

export async function getItemSquareObjectId(
  config: SupabaseConfig,
  itemId: string,
): Promise<string | null> {
  const response = await supabaseRequest(
    config,
    `items?item_id=eq.${encodeURIComponent(itemId)}&select=square_object_id&limit=1`,
  );
  const rows = (await response.json()) as { square_object_id: string | null }[];
  return rows[0]?.square_object_id ?? null;
}

export type ActiveItemDeleteTarget = {
  item_id: string;
  square_object_id: string | null;
};

export async function getActiveItemDeleteTarget(
  config: SupabaseConfig,
  itemId: string,
): Promise<ActiveItemDeleteTarget | null> {
  const response = await supabaseRequest(
    config,
    `items?item_id=eq.${encodeURIComponent(itemId)}&deleted_at=is.null&select=item_id,square_object_id&limit=1`,
  );
  const rows = (await response.json()) as ActiveItemDeleteTarget[];
  return rows[0] ?? null;
}

export async function getItemIdBySquareObjectId(
  config: SupabaseConfig,
  squareObjectId: string,
): Promise<string | null> {
  const response = await supabaseRequest(
    config,
    `items?square_object_id=eq.${encodeURIComponent(squareObjectId)}&select=item_id&limit=1`,
  );
  const rows = (await response.json()) as Array<{ item_id: string }>;
  return rows[0]?.item_id ?? null;
}

export async function archiveDeletedItem(
  config: SupabaseConfig,
  itemId: string,
  archivedAt: string,
  squareDeleted: boolean,
): Promise<void> {
  await supabaseRequest(config, `items?item_id=eq.${encodeURIComponent(itemId)}&deleted_at=is.null`, {
    method: "PATCH",
    headers: { Prefer: "return=minimal" },
    body: JSON.stringify({
      deleted_at: archivedAt,
      updated_at: archivedAt,
      ...(squareDeleted ? { square_deleted_at: archivedAt, square_synced_at: archivedAt } : {}),
    }),
  });
}

// アーカイブ（system-managed）はsquare_deleted_at/square_synced_atを変更しない。
// Square側の削除処理（archiveDeletedItem）とは明確に分ける。
export async function archiveActiveItem(
  config: SupabaseConfig,
  itemId: string,
  archivedAt: string,
): Promise<void> {
  await supabaseRequest(config, `items?item_id=eq.${encodeURIComponent(itemId)}&deleted_at=is.null`, {
    method: "PATCH",
    headers: { Prefer: "return=minimal" },
    body: JSON.stringify({
      deleted_at: archivedAt,
      updated_at: archivedAt,
    }),
  });
}

export type SquareVariationItemLookup = {
  item_id: string;
  square_object_id: string;
};

// inventory.count.updated Webhookは在庫バリエーションIDしか受け取らないため、
// Square商品（Catalog Item）をアーカイブする前にitem_idを解決する。
export async function getItemsBySquareVariationIds(
  config: SupabaseConfig,
  squareVariationIds: string[],
): Promise<Map<string, SquareVariationItemLookup>> {
  const result = new Map<string, SquareVariationItemLookup>();
  if (squareVariationIds.length === 0) return result;
  const ids = squareVariationIds.map((id) => encodeURIComponent(id)).join(",");
  const response = await supabaseRequest(
    config,
    `items?square_variation_id=in.(${ids})&deleted_at=is.null&square_object_id=not.is.null&select=item_id,square_object_id,square_variation_id`,
  );
  const rows = (await response.json()) as Array<{
    item_id: string;
    square_object_id: string | null;
    square_variation_id: string | null;
  }>;
  for (const row of rows) {
    if (row.square_variation_id && row.square_object_id) {
      result.set(row.square_variation_id, { item_id: row.item_id, square_object_id: row.square_object_id });
    }
  }
  return result;
}

export type ActiveSquareItem = {
  square_object_id: string;
  square_variation_id: string | null;
  mgmt_no: string;
  title: string;
  price: number;
  inventory_count: number;
  description: string | null;
  square_category_id: string | null;
  square_deleted_at: string | null;
};

const ACTIVE_SQUARE_ITEM_COLUMNS =
  "square_object_id,square_variation_id,mgmt_no,title,price,inventory_count,description,square_category_id,square_deleted_at";

export async function getActiveSquareItem(
  config: SupabaseConfig,
  itemId: string,
): Promise<ActiveSquareItem | null> {
  const response = await supabaseRequest(
    config,
    `items?item_id=eq.${encodeURIComponent(itemId)}&deleted_at=is.null&square_object_id=not.is.null&select=${ACTIVE_SQUARE_ITEM_COLUMNS}&limit=1`,
  );
  const rows = (await response.json()) as Array<ActiveSquareItem & { square_object_id: string | null }>;
  const row = rows[0];
  return row?.square_object_id ? { ...row, square_object_id: row.square_object_id } : null;
}

export async function listActiveSquareItems(config: SupabaseConfig): Promise<ActiveSquareItem[]> {
  const response = await supabaseRequest(
    config,
    `items?deleted_at=is.null&square_object_id=not.is.null&select=${ACTIVE_SQUARE_ITEM_COLUMNS}`,
  );
  const rows = (await response.json()) as Array<ActiveSquareItem & { square_object_id: string | null }>;
  const items = new Map<string, ActiveSquareItem>();
  for (const row of rows) {
    if (row.square_object_id) {
      items.set(row.square_object_id, { ...row, square_object_id: row.square_object_id });
    }
  }
  return [...items.values()];
}

export async function listItemPhotos(
  config: SupabaseConfig,
  itemId: string,
): Promise<ItemPhotoRecord[]> {
  const response = await supabaseRequest(
    config,
    `item_photos?item_id=eq.${encodeURIComponent(itemId)}&deleted_at=is.null&select=*&order=created_at.desc`,
  );
  return (await response.json()) as ItemPhotoRecord[];
}

export async function listAllItemPhotos(
  config: SupabaseConfig,
  itemId: string,
): Promise<ItemPhotoRecord[]> {
  const response = await supabaseRequest(
    config,
    `item_photos?item_id=eq.${encodeURIComponent(itemId)}&select=*&order=created_at.desc`,
  );
  return (await response.json()) as ItemPhotoRecord[];
}

export async function getItemPhoto(
  config: SupabaseConfig,
  itemId: string,
  itemPhotoId: string,
): Promise<ItemPhotoRecord | null> {
  const response = await supabaseRequest(
    config,
    `item_photos?item_id=eq.${encodeURIComponent(itemId)}&item_photo_id=eq.${encodeURIComponent(itemPhotoId)}&deleted_at=is.null&select=*&limit=1`,
  );
  const rows = (await response.json()) as ItemPhotoRecord[];
  return rows[0] ?? null;
}

export async function saveItemPhotoSquareImageId(
  config: SupabaseConfig,
  itemPhotoId: string,
  squareImageId: string,
): Promise<void> {
  await supabaseRequest(
    config,
    `item_photos?item_photo_id=eq.${encodeURIComponent(itemPhotoId)}`,
    {
      method: "PATCH",
      headers: { Prefer: "return=minimal" },
      body: JSON.stringify({ square_image_id: squareImageId }),
    },
  );
}

function assertConfig(config: SupabaseConfig) {
  if (!config.url) throw new Error("SUPABASE_URL is not configured");
  if (!config.secretKey) throw new Error("SUPABASE_SECRET_KEY is not configured");
}

async function supabaseRequest(
  config: SupabaseConfig,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  assertConfig(config);
  const response = await fetch(`${config.url.replace(/\/$/, "")}/rest/v1/${path}`, {
    ...init,
    headers: {
      // 新しいSecret keyはapikeyだけで認証する。旧service_role JWTを使う
      // ローカル環境では、後方互換のためAuthorizationも付与する。
      apikey: config.secretKey,
      ...(config.authorization ? { Authorization: config.authorization } : {}),
      "Content-Type": "application/json",
      ...init.headers,
    },
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error(`Supabase request failed (${response.status}): ${detail}`);
  }
  return response;
}

export async function getLastCatalogUpdatedAt(
  config: SupabaseConfig,
  merchantId: string,
): Promise<string | null> {
  const response = await supabaseRequest(
    config,
    `square_sync_state?merchant_id=eq.${encodeURIComponent(merchantId)}&select=last_catalog_updated_at&limit=1`,
  );
  const rows = (await response.json()) as { last_catalog_updated_at?: string }[];
  return rows[0]?.last_catalog_updated_at ?? null;
}

export async function saveCatalogUpdatedAt(
  config: SupabaseConfig,
  merchantId: string,
  updatedAt: string,
): Promise<void> {
  await supabaseRequest(config, "square_sync_state?on_conflict=merchant_id", {
    method: "POST",
    headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
    body: JSON.stringify({ merchant_id: merchantId, last_catalog_updated_at: updatedAt, updated_at: new Date().toISOString() }),
  });
}

export async function recordWebhookEvent(
  config: SupabaseConfig,
  eventId: string,
  eventType: string,
): Promise<void> {
  await supabaseRequest(config, "square_webhook_events?on_conflict=square_event_id", {
    method: "POST",
    headers: { Prefer: "resolution=ignore-duplicates,return=minimal" },
    body: JSON.stringify({ square_event_id: eventId, event_type: eventType }),
  });
}

export type SquareItemPatch = {
  mgmt_no?: string;
  title?: string;
  price?: number;
  inventory_count?: number;
  description?: string | null;
  square_category_id?: string | null;
  square_variation_id?: string;
  square_version?: number;
  square_synced_at: string;
  square_deleted_at: string | null;
  updated_at?: string;
  deleted_at?: string;
};

export async function updateItemBySquareId(
  config: SupabaseConfig,
  squareObjectId: string,
  patch: SquareItemPatch,
): Promise<void> {
  await supabaseRequest(config, `items?square_object_id=eq.${encodeURIComponent(squareObjectId)}`, {
    method: "PATCH",
    headers: { Prefer: "return=minimal" },
    body: JSON.stringify(patch),
  });
}

export async function updateItemBySquareVariationId(
  config: SupabaseConfig,
  squareVariationId: string,
  patch: SquareItemPatch,
): Promise<void> {
  await supabaseRequest(
    config,
    `items?square_variation_id=eq.${encodeURIComponent(squareVariationId)}&deleted_at=is.null`,
    {
      method: "PATCH",
      headers: { Prefer: "return=minimal" },
      body: JSON.stringify(patch),
    },
  );
}

export async function createItemPhoto(
  config: SupabaseConfig,
  photo: ItemPhotoRecord,
): Promise<ItemPhotoRecord> {
  const response = await supabaseRequest(config, "item_photos", {
    method: "POST",
    headers: { Prefer: "return=representation" },
    body: JSON.stringify(photo),
  });
  const rows = (await response.json()) as ItemPhotoRecord[];
  if (!rows[0]) throw new Error("Supabase did not return the created photo");
  return rows[0];
}

export async function deleteItemPhoto(
  config: SupabaseConfig,
  itemId: string,
  itemPhotoId: string,
): Promise<ItemPhotoRecord | null> {
  const response = await supabaseRequest(
    config,
    `item_photos?item_id=eq.${encodeURIComponent(itemId)}&item_photo_id=eq.${encodeURIComponent(itemPhotoId)}`,
    {
      method: "DELETE",
      headers: { Prefer: "return=representation" },
    },
  );
  const rows = (await response.json()) as ItemPhotoRecord[];
  return rows[0] ?? null;
}

export async function markItemPhotoDeleted(
  config: SupabaseConfig,
  itemId: string,
  itemPhotoId: string,
): Promise<void> {
  await supabaseRequest(
    config,
    `item_photos?item_id=eq.${encodeURIComponent(itemId)}&item_photo_id=eq.${encodeURIComponent(itemPhotoId)}&deleted_at=is.null`,
    {
      method: "PATCH",
      headers: { Prefer: "return=minimal" },
      body: JSON.stringify({
        pending_delete_at: null,
        deleted_at: new Date().toISOString(),
      }),
    },
  );
}
