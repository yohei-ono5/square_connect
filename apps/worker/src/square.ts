import {
  type RegisterToSquareInput,
  type RegisterToSquareResult,
  type UpdateSquareItemInput,
} from "@square-connect/shared";

const SQUARE_API_VERSION = "2026-07-15";

export type SquareConfig = {
  accessToken: string;
  environment: string;
};

type SquareError = {
  category?: string;
  code?: string;
  detail?: string;
  field?: string;
};

type SearchCatalogResponse = {
  objects?: CatalogItemObject[];
  cursor?: string;
  latest_time?: string;
  errors?: SquareError[];
};

type CatalogIdMapping = {
  client_object_id?: string;
  object_id?: string;
};

type UpsertCatalogResponse = {
  catalog_object?: { id?: string };
  id_mappings?: CatalogIdMapping[];
  errors?: SquareError[];
};

type CatalogVariationObject = {
  type?: string;
  id?: string;
  version?: number;
  is_deleted?: boolean;
  present_at_all_locations?: boolean;
  item_variation_data?: {
    item_id?: string;
    name?: string;
    sku?: string;
    pricing_type?: string;
    price_money?: { amount?: number; currency?: string };
    [key: string]: unknown;
  };
  [key: string]: unknown;
};

type CatalogItemObject = {
  type?: string;
  id?: string;
  version?: number;
  is_deleted?: boolean;
  present_at_all_locations?: boolean;
  item_data?: {
    name?: string;
    description?: string;
    is_archived?: boolean;
    categories?: Array<{ id?: string; ordinal?: number }>;
    reporting_category?: { id?: string; ordinal?: number };
    variations?: CatalogVariationObject[];
    [key: string]: unknown;
  };
  [key: string]: unknown;
};

type RetrieveCatalogResponse = {
  object?: CatalogItemObject;
  errors?: SquareError[];
};

type BatchRetrieveCatalogResponse = {
  objects?: CatalogItemObject[];
  errors?: SquareError[];
};

type ListLocationsResponse = {
  locations?: Array<{
    id?: string;
    name?: string;
    status?: string;
    is_main_location?: boolean;
  }>;
  errors?: SquareError[];
};

type InventoryCount = {
  catalog_object_id?: string;
  location_id?: string;
  state?: string;
  quantity?: string;
};

type InventoryCountsResponse = {
  counts?: InventoryCount[];
  cursor?: string;
  errors?: SquareError[];
};

export class SquareApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly errors: SquareError[],
  ) {
    super(errors[0]?.detail ?? "Square API request failed");
    this.name = "SquareApiError";
  }
}

export class DuplicateSkuError extends Error {
  constructor(public readonly sku: string) {
    super(`SKU ${sku} is already registered in Square`);
    this.name = "DuplicateSkuError";
  }
}

function getBaseUrl(environment: string): string {
  if (environment === "sandbox") return "https://connect.squareupsandbox.com";
  if (environment === "production") return "https://connect.squareup.com";
  throw new Error(`Unsupported SQUARE_ENV: ${environment}`);
}

async function squareRequest<T>(
  config: SquareConfig,
  path: string,
  body: unknown,
  fetcher: typeof fetch,
  method: "POST" | "GET" | "DELETE" = "POST",
): Promise<T> {
  let response: Response;
  try {
    response = await fetcher(`${getBaseUrl(config.environment)}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${config.accessToken}`,
        "Content-Type": "application/json",
        "Square-Version": SQUARE_API_VERSION,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new SquareApiError(0, [{ detail: "Could not reach Square API" }]);
  }

  let payload: (T & { errors?: SquareError[] }) | undefined;
  try {
    payload = (await response.json()) as T & { errors?: SquareError[] };
  } catch {
    throw new SquareApiError(response.status, [{ detail: "Square API returned an invalid response" }]);
  }

  if (!response.ok || payload.errors?.length) {
    throw new SquareApiError(response.status, payload.errors ?? []);
  }

  return payload;
}

type CreateCatalogImageResponse = {
  image?: { id?: string };
  errors?: SquareError[];
};

export async function uploadCatalogImage(
  config: SquareConfig,
  input: {
    squareObjectId: string;
    itemPhotoId: string;
    fileName: string;
    file: Blob;
    isPrimary: boolean;
  },
  fetcher: typeof fetch = fetch,
): Promise<string> {
  if (!config.accessToken) throw new Error("SQUARE_ACCESS_TOKEN is not configured");

  const form = new FormData();
  form.append("file", input.file, input.fileName);
  form.append("request", JSON.stringify({
    idempotency_key: `square-connect-image-${input.itemPhotoId}`,
    object_id: input.squareObjectId,
    is_primary: input.isPrimary,
    image: {
      type: "IMAGE",
      id: `#image-${input.itemPhotoId}`,
      image_data: { name: input.fileName },
    },
  }));

  let response: Response;
  try {
    response = await fetcher(`${getBaseUrl(config.environment)}/v2/catalog/images`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.accessToken}`,
        Accept: "application/json",
        "Square-Version": SQUARE_API_VERSION,
      },
      body: form,
    });
  } catch {
    throw new SquareApiError(0, [{ detail: "Could not reach Square image API" }]);
  }

  let payload: CreateCatalogImageResponse;
  try {
    payload = (await response.json()) as CreateCatalogImageResponse;
  } catch {
    throw new SquareApiError(response.status, [{ detail: "Square image API returned an invalid response" }]);
  }
  if (!response.ok || payload.errors?.length) {
    throw new SquareApiError(response.status, payload.errors ?? []);
  }
  if (!payload.image?.id) {
    throw new SquareApiError(502, [{ detail: "Square image API response did not include an image ID" }]);
  }
  return payload.image.id;
}

export async function deleteCatalogImage(
  config: SquareConfig,
  squareImageId: string,
  fetcher: typeof fetch = fetch,
): Promise<void> {
  try {
    await squareRequest<{ deleted_object_ids?: string[] }>(
      config,
      `/v2/catalog/object/${encodeURIComponent(squareImageId)}`,
      undefined,
      fetcher,
      "DELETE",
    );
  } catch (error) {
    // Square削除成功後にDB更新だけ失敗した場合も安全に再試行できるよう、
    // 既に存在しない画像は削除済みとして扱う。
    if (
      error instanceof SquareApiError
      && (error.status === 404 || error.errors.some((detail) => detail.code === "NOT_FOUND"))
    ) {
      return;
    }
    throw error;
  }
}

export async function deleteCatalogItem(
  config: SquareConfig,
  squareObjectId: string,
  fetcher: typeof fetch = fetch,
): Promise<void> {
  if (!config.accessToken) throw new Error("SQUARE_ACCESS_TOKEN is not configured");
  try {
    await squareRequest<{ deleted_object_ids?: string[] }>(
      config,
      `/v2/catalog/object/${encodeURIComponent(squareObjectId)}`,
      undefined,
      fetcher,
      "DELETE",
    );
  } catch (error) {
    // Squareでの削除後にアプリ側の保存だけ失敗した場合でも再実行できるよう、
    // 既に存在しない商品は削除済みとして扱う。
    if (
      error instanceof SquareApiError
      && (error.status === 404 || error.errors.some((detail) => detail.code === "NOT_FOUND"))
    ) {
      return;
    }
    throw error;
  }
}

function mappedId(response: UpsertCatalogResponse, clientId: string): string | undefined {
  return response.id_mappings?.find((mapping) => mapping.client_object_id === clientId)?.object_id;
}

async function findSquareItemBySku(
  config: SquareConfig,
  sku: string,
  fetcher: typeof fetch,
): Promise<RegisterToSquareResult | null> {
  const search = await squareRequest<SearchCatalogResponse>(
    config,
    "/v2/catalog/search",
    {
      object_types: ["ITEM_VARIATION"],
      include_deleted_objects: false,
      include_related_objects: false,
      query: { exact_query: { attribute_name: "sku", attribute_value: sku } },
      limit: 1,
    },
    fetcher,
  );
  const variation = search.objects?.[0] as CatalogVariationObject | undefined;
  const squareObjectId = variation?.item_variation_data?.item_id;
  if (!variation?.id || !squareObjectId) return null;
  return { squareObjectId, squareVariationId: variation.id };
}

export async function registerItemInSquare(
  config: SquareConfig,
  input: RegisterToSquareInput,
  idempotencyKey: string,
  fetcher: typeof fetch = fetch,
): Promise<RegisterToSquareResult> {
  if (!config.accessToken) throw new Error("SQUARE_ACCESS_TOKEN is not configured");

  const existing = await findSquareItemBySku(config, input.mgmtNo, fetcher);
  if (existing) throw new DuplicateSkuError(input.mgmtNo);

  let upsert: UpsertCatalogResponse;
  try {
    upsert = await squareRequest<UpsertCatalogResponse>(
      config,
      "/v2/catalog/object",
      {
        idempotency_key: idempotencyKey,
        object: {
          type: "ITEM",
          id: "#item",
          // Sandbox Dashboardで目視確認しやすいよう、まずは全ロケーション表示で作成する。
          // 本番運用の「非公開作成→確認→公開」は、公開フロー確定時に切り替える。
          present_at_all_locations: true,
          item_data: {
            name: input.title,
            ...(input.description !== undefined ? { description: input.description } : {}),
            product_type: "REGULAR",
            ...(input.categoryId
              ? {
                  categories: [{ id: input.categoryId }],
                  reporting_category: {
                    id: input.reportingCategoryId ?? input.categoryId,
                  },
                }
              : {}),
            variations: [
              {
                type: "ITEM_VARIATION",
                id: "#variation",
                present_at_all_locations: true,
                item_variation_data: {
                  item_id: "#item",
                  name: "通常",
                  sku: input.mgmtNo,
                  track_inventory: true,
                  pricing_type: "FIXED_PRICING",
                  price_money: {
                    amount: input.price,
                    currency: "JPY",
                  },
                },
              },
            ],
          },
        },
      },
      fetcher,
    );
  } catch (error) {
    // Squareが商品を作成した直後に応答だけ失われると、ブラウザには失敗と見えても
    // Squareには商品が残る。SKUを再照会して作成済みなら成功としてIDを返す。
    try {
      const recovered = await findSquareItemBySku(config, input.mgmtNo, fetcher);
      if (recovered) return recovered;
    } catch (recoveryError) {
      console.error("Square registration recovery search failed", recoveryError);
    }
    throw error;
  }

  const squareObjectId = upsert.catalog_object?.id ?? mappedId(upsert, "#item");
  const squareVariationId = mappedId(upsert, "#variation");
  if (!squareObjectId || !squareVariationId) {
    throw new SquareApiError(502, [{ detail: "Square API response did not include created object IDs" }]);
  }

  return { squareObjectId, squareVariationId };
}

// SquareのUpsertは部分更新ではなくオブジェクト全体を置き換えるため、必ず最新の
// CatalogItemを取得し、変更対象だけを書き換えてからversion付きで送り返す。
export async function updateItemInSquare(
  config: SquareConfig,
  input: UpdateSquareItemInput,
  fetcher: typeof fetch = fetch,
): Promise<RegisterToSquareResult> {
  if (!config.accessToken) throw new Error("SQUARE_ACCESS_TOKEN is not configured");

  const retrieved = await squareRequest<RetrieveCatalogResponse>(
    config,
    `/v2/catalog/object/${encodeURIComponent(input.squareObjectId)}?include_related_objects=true`,
    undefined,
    fetcher,
    "GET",
  );
  const item = retrieved.object;
  if (!item?.id || item.type !== "ITEM" || item.is_deleted || !item.version || !item.item_data) {
    throw new SquareApiError(404, [{ detail: "Square item was not found or cannot be updated" }]);
  }

  const variations = item.item_data.variations ?? [];
  const variationIndex = variations.findIndex(
    (variation) => variation.type === "ITEM_VARIATION" && !variation.is_deleted && variation.item_variation_data,
  );
  if (variationIndex < 0) {
    throw new SquareApiError(422, [{ detail: "Square item does not have an editable variation" }]);
  }

  const variation = variations[variationIndex];
  const updatedVariation: CatalogVariationObject = {
    ...variation,
    item_variation_data: {
      ...variation.item_variation_data,
      item_id: item.id,
      sku: input.mgmtNo,
      track_inventory: true,
      pricing_type: "FIXED_PRICING",
      price_money: { amount: input.price, currency: "JPY" },
    },
  };
  const updatedVariations = [...variations];
  updatedVariations[variationIndex] = updatedVariation;

  const updatedItemData = {
    ...item.item_data,
    name: input.title,
    description: input.description ?? "",
    variations: updatedVariations,
  };
  if (input.categoryId !== undefined) {
    updatedItemData.categories = input.categoryId ? [{ id: input.categoryId }] : [];
    if (input.categoryId) {
      updatedItemData.reporting_category = {
        id: input.reportingCategoryId ?? input.categoryId,
      };
    } else {
      delete updatedItemData.reporting_category;
    }
  }

  const updatedItem: CatalogItemObject = {
    ...item,
    item_data: updatedItemData,
  };

  const upsert = await squareRequest<UpsertCatalogResponse>(
    config,
    "/v2/catalog/object",
    {
      idempotency_key: crypto.randomUUID(),
      object: updatedItem,
    },
    fetcher,
  );

  const squareObjectId = upsert.catalog_object?.id ?? item.id;
  const squareVariationId = updatedVariation.id;
  if (!squareVariationId) {
    throw new SquareApiError(502, [{ detail: "Square API response did not include an item variation ID" }]);
  }
  return { squareObjectId, squareVariationId };
}

// Square公式のアーカイブ機能（item_data.is_archived）を使う。Upsertはオブジェクト全体を
// 置き換えるため、最新のCatalogItemを取得し、is_archivedだけを変更して送り返す。
// 既にis_archived: trueの場合は不要なUpsertを行わず、冪等に成功として扱う。
export async function archiveSquareItem(
  config: SquareConfig,
  squareObjectId: string,
  fetcher: typeof fetch = fetch,
): Promise<void> {
  if (!config.accessToken) throw new Error("SQUARE_ACCESS_TOKEN is not configured");

  const retrieved = await squareRequest<RetrieveCatalogResponse>(
    config,
    `/v2/catalog/object/${encodeURIComponent(squareObjectId)}?include_related_objects=true`,
    undefined,
    fetcher,
    "GET",
  );
  const item = retrieved.object;
  if (!item?.id || item.type !== "ITEM" || item.is_deleted || !item.version || !item.item_data) {
    throw new SquareApiError(404, [{ detail: "Square item was not found or cannot be archived" }]);
  }
  if (item.item_data.is_archived === true) return;

  const archivedItem: CatalogItemObject = {
    ...item,
    item_data: { ...item.item_data, is_archived: true },
  };

  await squareRequest<UpsertCatalogResponse>(
    config,
    "/v2/catalog/object",
    {
      idempotency_key: crypto.randomUUID(),
      object: archivedItem,
    },
    fetcher,
  );
}

export type SquareItemSnapshot = {
  squareObjectId: string;
  squareVariationId?: string;
  version?: number;
  isDeleted: boolean;
  isArchived?: boolean;
  mgmtNo?: string;
  title?: string;
  price?: number;
  description?: string;
  categoryId?: string;
  inventoryCount?: number;
};

export async function resolveInventoryLocationId(
  config: SquareConfig,
  configuredLocationId?: string,
  fetcher: typeof fetch = fetch,
): Promise<string> {
  if (configuredLocationId?.trim()) return configuredLocationId.trim();
  const response = await squareRequest<ListLocationsResponse>(
    config,
    "/v2/locations",
    undefined,
    fetcher,
    "GET",
  );
  const activeLocations = (response.locations ?? []).filter(
    (location) => location.id && location.status === "ACTIVE",
  );
  const mainLocation = activeLocations.find((location) => location.is_main_location);
  const selected = mainLocation ?? (activeLocations.length === 1 ? activeLocations[0] : undefined);
  if (!selected?.id) {
    throw new SquareApiError(422, [{
      detail: "Inventory location could not be determined. Configure SQUARE_LOCATION_ID.",
    }]);
  }
  return selected.id;
}

export async function setInventoryPhysicalCount(
  config: SquareConfig,
  input: {
    squareVariationId: string;
    locationId: string;
    quantity: number;
  },
  fetcher: typeof fetch = fetch,
): Promise<void> {
  await squareRequest<InventoryCountsResponse>(
    config,
    "/v2/inventory/changes/batch-create",
    {
      idempotency_key: crypto.randomUUID(),
      changes: [{
        type: "PHYSICAL_COUNT",
        physical_count: {
          reference_id: crypto.randomUUID(),
          catalog_object_id: input.squareVariationId,
          state: "IN_STOCK",
          location_id: input.locationId,
          quantity: String(input.quantity),
          occurred_at: new Date().toISOString(),
        },
      }],
      ignore_unchanged_counts: false,
    },
    fetcher,
  );
}

function parseInventoryQuantity(counts: InventoryCount[], variationId: string, locationId: string): number {
  const count = counts.find(
    (candidate) =>
      candidate.catalog_object_id === variationId
      && candidate.location_id === locationId
      && candidate.state === "IN_STOCK",
  );
  const quantity = Number(count?.quantity ?? 0);
  return Number.isFinite(quantity) && quantity >= 0 ? Math.trunc(quantity) : 0;
}

export async function retrieveInventoryCount(
  config: SquareConfig,
  squareVariationId: string,
  locationId: string,
  fetcher: typeof fetch = fetch,
): Promise<number> {
  const response = await squareRequest<InventoryCountsResponse>(
    config,
    `/v2/inventory/${encodeURIComponent(squareVariationId)}?location_ids=${encodeURIComponent(locationId)}`,
    undefined,
    fetcher,
    "GET",
  );
  return parseInventoryQuantity(response.counts ?? [], squareVariationId, locationId);
}

export async function batchRetrieveInventoryCounts(
  config: SquareConfig,
  squareVariationIds: string[],
  locationId: string,
  fetcher: typeof fetch = fetch,
): Promise<Map<string, number>> {
  const uniqueIds = [...new Set(squareVariationIds)];
  const result = new Map<string, number>();
  for (let offset = 0; offset < uniqueIds.length; offset += 1000) {
    const ids = uniqueIds.slice(offset, offset + 1000);
    const response = await squareRequest<InventoryCountsResponse>(
      config,
      "/v2/inventory/counts/batch-retrieve",
      {
        catalog_object_ids: ids,
        location_ids: [locationId],
        states: ["IN_STOCK"],
      },
      fetcher,
    );
    for (const variationId of ids) {
      result.set(variationId, parseInventoryQuantity(response.counts ?? [], variationId, locationId));
    }
  }
  return result;
}

function catalogItemToSnapshot(item: CatalogItemObject): SquareItemSnapshot | null {
  if (!item.id || item.type !== "ITEM") return null;
  if (item.is_deleted) {
    return { squareObjectId: item.id, version: item.version, isDeleted: true };
  }

  const variation = item.item_data?.variations?.find(
    (candidate) => candidate.type === "ITEM_VARIATION" && !candidate.is_deleted,
  );
  const variationData = variation?.item_variation_data;
  const mgmtNo = variationData?.sku;
  const squareName = item.item_data?.name;
  const suffix = mgmtNo ? ` ${mgmtNo}` : "";
  const title = squareName && suffix && squareName.endsWith(suffix)
    ? squareName.slice(0, -suffix.length)
    : squareName;

  const reportingCategoryId = item.item_data?.reporting_category?.id;
  const categoryId = item.item_data?.categories
    ?.find((category) => category.id && category.id !== reportingCategoryId)
    ?.id ?? reportingCategoryId ?? item.item_data?.categories?.[0]?.id;

  return {
    squareObjectId: item.id,
    squareVariationId: variation?.id,
    version: item.version,
    isDeleted: false,
    isArchived: item.item_data?.is_archived === true,
    mgmtNo,
    title,
    price: variationData?.price_money?.amount,
    description: item.item_data?.description,
    categoryId,
  };
}

export async function retrieveSquareItem(
  config: SquareConfig,
  squareObjectId: string,
  fetcher: typeof fetch = fetch,
): Promise<SquareItemSnapshot> {
  if (!config.accessToken) throw new Error("SQUARE_ACCESS_TOKEN is not configured");
  const retrieved = await squareRequest<RetrieveCatalogResponse>(
    config,
    `/v2/catalog/object/${encodeURIComponent(squareObjectId)}?include_related_objects=true`,
    undefined,
    fetcher,
    "GET",
  );
  const snapshot = retrieved.object ? catalogItemToSnapshot(retrieved.object) : null;
  if (!snapshot) throw new SquareApiError(404, [{ detail: "Square item was not found" }]);
  return snapshot;
}

export async function batchRetrieveSquareItems(
  config: SquareConfig,
  squareObjectIds: string[],
  fetcher: typeof fetch = fetch,
): Promise<SquareItemSnapshot[]> {
  if (!config.accessToken) throw new Error("SQUARE_ACCESS_TOKEN is not configured");
  const uniqueIds = [...new Set(squareObjectIds)];
  const snapshots: SquareItemSnapshot[] = [];

  for (let offset = 0; offset < uniqueIds.length; offset += 1000) {
    const response = await squareRequest<BatchRetrieveCatalogResponse>(
      config,
      "/v2/catalog/batch-retrieve",
      {
        object_ids: uniqueIds.slice(offset, offset + 1000),
        include_related_objects: false,
        include_deleted_objects: true,
      },
      fetcher,
    );
    for (const item of response.objects ?? []) {
      const snapshot = catalogItemToSnapshot(item);
      if (snapshot) snapshots.push(snapshot);
    }
  }
  return snapshots;
}

export async function searchChangedSquareItems(
  config: SquareConfig,
  beginTime: string,
  fetcher: typeof fetch = fetch,
): Promise<SquareItemSnapshot[]> {
  if (!config.accessToken) throw new Error("SQUARE_ACCESS_TOKEN is not configured");

  const objects: CatalogItemObject[] = [];
  let cursor: string | undefined;
  do {
    const page = await squareRequest<SearchCatalogResponse>(
      config,
      "/v2/catalog/search",
      {
        object_types: ["ITEM"],
        include_deleted_objects: true,
        include_related_objects: true,
        begin_time: beginTime,
        ...(cursor ? { cursor } : {}),
      },
      fetcher,
    );
    objects.push(...(page.objects ?? []));
    cursor = page.cursor;
  } while (cursor);

  return objects.flatMap((item) => {
    const snapshot = catalogItemToSnapshot(item);
    return snapshot ? [snapshot] : [];
  });
}

type CatalogCategoryObject = {
  id?: string;
  category_data?: { name?: string; parent_category?: { id?: string } };
};

type ListCatalogResponse = {
  objects?: CatalogCategoryObject[];
  cursor?: string;
  errors?: SquareError[];
};

export type SquareCategory = {
  id: string;
  name: string;
  parentId: string | null;
  parentName: string | null;
};

// カテゴリはSquareのダッシュボードで設定済みのものを取得するだけで、アプリからは作成しない。
// 階層（parent_category）がある場合は表示用に親カテゴリ名を添える。
export async function listSquareCategories(
  config: SquareConfig,
  fetcher: typeof fetch = fetch,
): Promise<SquareCategory[]> {
  if (!config.accessToken) throw new Error("SQUARE_ACCESS_TOKEN is not configured");

  const all: CatalogCategoryObject[] = [];
  let cursor: string | undefined;
  do {
    const params = new URLSearchParams({ types: "CATEGORY" });
    if (cursor) params.set("cursor", cursor);
    const page = await squareRequest<ListCatalogResponse>(
      config,
      `/v2/catalog/list?${params.toString()}`,
      undefined,
      fetcher,
      "GET",
    );
    all.push(...(page.objects ?? []));
    cursor = page.cursor;
  } while (cursor);

  const nameById = new Map(all.map((obj) => [obj.id, obj.category_data?.name ?? ""]));

  return all
    .filter((obj): obj is CatalogCategoryObject & { id: string; category_data: { name: string } } =>
      Boolean(obj.id && obj.category_data?.name),
    )
    .map((obj) => {
      const parentId = obj.category_data.parent_category?.id;
      return {
        id: obj.id,
        name: obj.category_data.name,
        parentId: parentId ?? null,
        parentName: parentId ? (nameById.get(parentId) ?? null) : null,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name, "ja"));
}
