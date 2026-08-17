import { Hono } from "hono";
import { cors } from "hono/cors";
import { RegisterToSquareInputSchema, UpdateSquareItemInputSchema } from "@square-connect/shared";
import {
  archiveSquareItem,
  batchRetrieveInventoryCounts,
  batchRetrieveSquareItems,
  deleteCatalogItem,
  deleteCatalogImage,
  DuplicateSkuError,
  listSquareCategories,
  registerItemInSquare,
  resolveInventoryLocationId,
  retrieveInventoryCount,
  retrieveSquareItem,
  SquareApiError,
  setInventoryPhysicalCount,
  updateItemInSquare,
  uploadCatalogImage,
  type SquareItemSnapshot,
} from "./square";
import {
  archiveActiveItem,
  archiveDeletedItem,
  createItemPhoto,
  deleteItemPhoto,
  getActiveSquareItem,
  getActiveItemDeleteTarget,
  getItemIdBySquareObjectId,
  getItemPhoto,
  getItemSquareObjectId,
  getItemsBySquareVariationIds,
  listActiveSquareItems,
  listAllItemPhotos,
  listItemPhotos,
  markItemPhotoDeleted,
  recordWebhookEvent,
  saveCatalogUpdatedAt,
  saveItemPhotoSquareImageId,
  updateItemBySquareId,
  updateItemBySquareVariationId,
  type ActiveSquareItem,
  type SquareItemPatch,
} from "./supabase";
import { verifySquareWebhookSignature } from "./webhook";

type Bindings = {
  ITEM_IMAGES: R2Bucket;
  SQUARE_ACCESS_TOKEN: string;
  SQUARE_ENV: string;
  SQUARE_LOCATION_ID?: string;
  SQUARE_WEBHOOK_SIGNATURE_KEY: string;
  SQUARE_WEBHOOK_NOTIFICATION_URL: string;
  SUPABASE_URL: string;
  SUPABASE_SECRET_KEY?: string;
  SUPABASE_SERVICE_ROLE_KEY?: string;
};

const app = new Hono<{ Bindings: Bindings }>();

app.use(
  "/api/*",
  cors({
    origin: (origin) =>
      /^http:\/\/(?:localhost|127\.0\.0\.1):517[3-9]$/.test(origin)
        ? origin
        : "http://localhost:5173",
    allowMethods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
    allowHeaders: ["Content-Type"],
  }),
);

app.get("/health", (c) => c.json({ ok: true }));

const MAX_SQUARE_IMAGE_BYTES = 15_000_000;
const IMAGE_TYPES = {
  "image/jpeg": { extension: "jpg", signature: "jpeg" },
  "image/pjpeg": { extension: "jpg", signature: "jpeg" },
  "image/png": { extension: "png", signature: "png" },
  "image/gif": { extension: "gif", signature: "gif" },
} as const;

type ImageContentType = keyof typeof IMAGE_TYPES;
type PhotoRole = "main" | "sub";

function isValidItemId(value: string): boolean {
  return /^[A-Za-z0-9_-]{1,100}$/.test(value);
}

function isValidPhotoId(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

async function hasExpectedImageSignature(file: File, contentType: ImageContentType): Promise<boolean> {
  const bytes = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  const signature = IMAGE_TYPES[contentType].signature;
  if (signature === "jpeg") return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (signature === "png") {
    return [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((byte, index) => bytes[index] === byte);
  }
  const header = new TextDecoder().decode(bytes.slice(0, 6));
  return header === "GIF87a" || header === "GIF89a";
}

function photoUrl(requestUrl: string, storagePath: string): string {
  return new URL(`/media/${storagePath}`, requestUrl).toString();
}

function squareConfig(env: Bindings) {
  return { accessToken: env.SQUARE_ACCESS_TOKEN, environment: env.SQUARE_ENV };
}

function resolveSquareInventoryLocation(env: Bindings) {
  return resolveInventoryLocationId(squareConfig(env), env.SQUARE_LOCATION_ID);
}

function supabaseConfig(env: Bindings) {
  const secretKey = env.SUPABASE_SECRET_KEY?.trim();
  const legacyServiceRoleKey = env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  return {
    url: env.SUPABASE_URL,
    secretKey: secretKey || legacyServiceRoleKey || "",
    ...(!secretKey && legacyServiceRoleKey
      ? { authorization: `Bearer ${legacyServiceRoleKey}` }
      : {}),
  };
}

function squareSnapshotPatch(
  snapshot: SquareItemSnapshot,
  syncedAt: string,
  contentChanged = true,
  autoArchive = false,
): SquareItemPatch {
  if (snapshot.isDeleted) {
    return {
      square_version: snapshot.version,
      square_synced_at: syncedAt,
      square_deleted_at: syncedAt,
      ...(autoArchive ? { deleted_at: syncedAt } : {}),
      ...(contentChanged ? { updated_at: syncedAt } : {}),
    };
  }
  // Square側でis_archived: trueが検出された場合は、autoArchiveの指定に関わらず
  // システム側もアーカイブする（Squareでの直接アーカイブをシステムへ反映するため）。
  const shouldArchive = snapshot.isArchived === true || (autoArchive && snapshot.inventoryCount === 0);
  return {
    ...(snapshot.mgmtNo ? { mgmt_no: snapshot.mgmtNo } : {}),
    ...(snapshot.title ? { title: snapshot.title } : {}),
    ...(snapshot.price !== undefined ? { price: snapshot.price } : {}),
    ...(snapshot.inventoryCount !== undefined ? { inventory_count: snapshot.inventoryCount } : {}),
    description: snapshot.description ?? null,
    square_category_id: snapshot.categoryId ?? null,
    ...(snapshot.squareVariationId ? { square_variation_id: snapshot.squareVariationId } : {}),
    square_version: snapshot.version,
    square_synced_at: syncedAt,
    square_deleted_at: null,
    ...(shouldArchive ? { deleted_at: syncedAt } : {}),
    ...(contentChanged ? { updated_at: syncedAt } : {}),
  };
}

async function updateSquareSnapshots(
  database: ReturnType<typeof supabaseConfig>,
  snapshots: SquareItemSnapshot[],
  syncedAt: string,
  changedObjectIds: ReadonlySet<string>,
  autoArchive = false,
): Promise<void> {
  // Supabaseへ一度に大量接続しないよう、最大10件ずつ更新する。
  for (let offset = 0; offset < snapshots.length; offset += 10) {
    await Promise.all(
      snapshots.slice(offset, offset + 10).map((snapshot) =>
        updateItemBySquareId(
          database,
          snapshot.squareObjectId,
          squareSnapshotPatch(
            snapshot,
            syncedAt,
            changedObjectIds.has(snapshot.squareObjectId),
            autoArchive,
          ),
        ),
      ),
    );
  }
}

function hasSquareSnapshotChanged(item: ActiveSquareItem, snapshot: SquareItemSnapshot): boolean {
  if (snapshot.isDeleted) return item.square_deleted_at === null;
  return (
    snapshot.isArchived === true
    || item.square_deleted_at !== null
    || (snapshot.mgmtNo !== undefined && snapshot.mgmtNo !== item.mgmt_no)
    || (snapshot.title !== undefined && snapshot.title !== item.title)
    || (snapshot.price !== undefined && snapshot.price !== item.price)
    || (snapshot.inventoryCount !== undefined && snapshot.inventoryCount !== item.inventory_count)
    || (snapshot.description ?? null) !== item.description
    || (snapshot.categoryId ?? null) !== (item.square_category_id ?? null)
    || (snapshot.squareVariationId !== undefined
      && snapshot.squareVariationId !== item.square_variation_id)
  );
}

async function syncPhotoToSquare(
  env: Bindings,
  photo: Awaited<ReturnType<typeof listItemPhotos>>[number],
  squareObjectId: string,
): Promise<string> {
  if (photo.square_image_id) return photo.square_image_id;
  const object = await env.ITEM_IMAGES.get(photo.storage_path);
  if (!object) throw new Error(`R2 object not found: ${photo.storage_path}`);

  const fileName = photo.storage_path.split("/").at(-1) ?? `${photo.item_photo_id}.jpg`;
  const source = await object.blob();
  const contentType = object.httpMetadata?.contentType ?? source.type;
  const file = source.type || !contentType
    ? source
    : new Blob([await source.arrayBuffer()], { type: contentType });
  const squareImageId = await uploadCatalogImage(squareConfig(env), {
    squareObjectId,
    itemPhotoId: photo.item_photo_id,
    fileName,
    file,
    isPrimary: photo.role === "main",
  });
  await saveItemPhotoSquareImageId(supabaseConfig(env), photo.item_photo_id, squareImageId);
  return squareImageId;
}

async function syncItemPhotosToSquare(env: Bindings, itemId: string, squareObjectId: string) {
  const photos = await listItemPhotos(supabaseConfig(env), itemId);
  const pendingDeletionPhotos = photos.filter((photo) => photo.pending_delete_at);
  const activePhotos = photos.filter((photo) => !photo.pending_delete_at);
  const failures: string[] = [];
  let deleted = 0;

  // 削除予定は「Squareを更新」が押された時だけSquareへ反映する。
  // Square削除後もR2原本とDB行は保持し、DB側だけ論理削除する。
  for (const photo of pendingDeletionPhotos) {
    try {
      if (photo.square_image_id) {
        await deleteCatalogImage(squareConfig(env), photo.square_image_id);
      }
      await markItemPhotoDeleted(supabaseConfig(env), itemId, photo.item_photo_id);
      deleted += 1;
    } catch (error) {
      console.error("Pending Square image deletion failed", photo.item_photo_id, error);
      failures.push(photo.item_photo_id);
    }
  }

  const currentMain = activePhotos.find((photo) => photo.role === "main");
  const staleMainPhotos = currentMain
    ? activePhotos.filter((photo) => photo.role === "main" && photo.item_photo_id !== currentMain.item_photo_id)
    : [];
  const currentPhotos = activePhotos.filter(
    (photo) => photo.role === "sub" || photo.item_photo_id === currentMain?.item_photo_id,
  );
  let synced = 0;
  let currentMainSynced = Boolean(currentMain?.square_image_id);
  for (const photo of currentPhotos) {
    if (photo.square_image_id) continue;
    try {
      await syncPhotoToSquare(env, photo, squareObjectId);
      synced += 1;
      if (photo.item_photo_id === currentMain?.item_photo_id) currentMainSynced = true;
    } catch (error) {
      console.error("Square image sync failed", photo.item_photo_id, error);
      failures.push(photo.item_photo_id);
    }
  }

  if (currentMainSynced) {
    for (const stalePhoto of staleMainPhotos) {
      try {
        if (stalePhoto.square_image_id) await deleteCatalogImage(squareConfig(env), stalePhoto.square_image_id);
        await markItemPhotoDeleted(supabaseConfig(env), itemId, stalePhoto.item_photo_id);
        deleted += 1;
      } catch (error) {
        console.error("Stale Square main image cleanup failed", stalePhoto.item_photo_id, error);
        failures.push(stalePhoto.item_photo_id);
      }
    }
  }
  return { synced, deleted, failures };
}

async function deleteStoredItemPhotos(env: Bindings, itemId: string): Promise<number> {
  const database = supabaseConfig(env);
  // 写真単体の削除で論理削除済みになったR2原本も、商品削除時にはまとめて消す。
  const photos = await listAllItemPhotos(database, itemId);
  for (const photo of photos) {
    // R2削除は同じキーで再実行できる。DB更新に失敗しても次回安全に再試行できる。
    await env.ITEM_IMAGES.delete(photo.storage_path);
    await markItemPhotoDeleted(database, itemId, photo.item_photo_id);
  }
  return photos.length;
}

app.post("/api/items/:id/photos", async (c) => {
  const itemId = c.req.param("id");
  if (!isValidItemId(itemId)) return c.json({ error: "invalid_item_id", message: "商品IDが不正です" }, 400);

  let form: FormData;
  try {
    form = await c.req.formData();
  } catch {
    return c.json({ error: "invalid_form_data", message: "画像を読み込めませんでした" }, 400);
  }

  const file = form.get("file") as File | null;
  const role = form.get("role");
  if (!(file instanceof File) || file.size === 0) {
    return c.json({ error: "image_required", message: "画像ファイルを選択してください" }, 400);
  }
  if (role !== "main" && role !== "sub") {
    return c.json({ error: "invalid_photo_role", message: "写真の種類が不正です" }, 400);
  }
  if (file.size > MAX_SQUARE_IMAGE_BYTES) {
    return c.json({ error: "image_too_large", message: "画像は15MB以下にしてください" }, 413);
  }
  if (!(file.type in IMAGE_TYPES)) {
    return c.json({ error: "unsupported_image_type", message: "JPEG・PJPEG・PNG・GIF形式の画像を選択してください" }, 415);
  }

  const contentType = file.type as ImageContentType;
  if (!(await hasExpectedImageSignature(file, contentType))) {
    return c.json({ error: "invalid_image", message: "画像ファイルの内容を確認してください" }, 415);
  }

  const itemPhotoId = crypto.randomUUID();
  const storagePath = `items/${itemId}/${itemPhotoId}.${IMAGE_TYPES[contentType].extension}`;
  const database = supabaseConfig(c.env);

  try {
    // multipart/form-dataから得たFileのstreamは長さ不明として扱われる場合がある。
    // R2は長さ不明のstreamを拒否するため、上限15MBを検証したうえでArrayBufferとして保存する。
    const imageBytes = await file.arrayBuffer();
    await c.env.ITEM_IMAGES.put(storagePath, imageBytes, {
      httpMetadata: { contentType },
      customMetadata: { itemId, itemPhotoId, role },
    });

    let photo;
    try {
      photo = await createItemPhoto(database, {
        item_photo_id: itemPhotoId,
        item_id: itemId,
        role,
        storage_path: storagePath,
        square_image_id: null,
        width: null,
        height: null,
        sort: 0,
        pending_delete_at: null,
        deleted_at: null,
      });
    } catch (error) {
      await c.env.ITEM_IMAGES.delete(storagePath);
      throw error;
    }

    return c.json(
      {
        photo: {
          id: photo.item_photo_id,
          itemId: photo.item_id,
          role: photo.role,
          storagePath: photo.storage_path,
          previewUrl: photoUrl(c.req.url, photo.storage_path),
          squareImageId: photo.square_image_id,
          pendingDelete: false,
        },
      },
      201,
    );
  } catch (error) {
    console.error("Photo upload failed", error);
    return c.json({ error: "photo_upload_failed", message: "写真の保存に失敗しました" }, 500);
  }
});

app.delete("/api/items/:id/photos/:photoId", async (c) => {
  const itemId = c.req.param("id");
  const itemPhotoId = c.req.param("photoId");
  if (!isValidItemId(itemId) || !isValidPhotoId(itemPhotoId)) {
    return c.json({ error: "invalid_photo_id", message: "写真IDが不正です" }, 400);
  }

  try {
    const database = supabaseConfig(c.env);
    const squareObjectId = await getItemSquareObjectId(database, itemId);
    if (squareObjectId) {
      return c.json({
        error: "registered_photo_requires_square_update",
        message: "登録済み商品の写真は、削除予定にしてからSquareを更新してください",
      }, 409);
    }
    const photo = await getItemPhoto(
      database,
      itemId,
      itemPhotoId,
    );
    if (!photo) return c.json({ error: "photo_not_found", message: "写真が見つかりません" }, 404);
    if (photo.square_image_id) {
      return c.json({
        error: "registered_photo_requires_square_update",
        message: "Squareへ反映済みの写真は、削除予定にしてからSquareを更新してください",
      }, 409);
    }
    await c.env.ITEM_IMAGES.delete(photo.storage_path);
    await deleteItemPhoto(database, itemId, itemPhotoId);
    return c.json({ ok: true });
  } catch (error) {
    console.error("Photo delete failed", error);
    return c.json({ error: "photo_delete_failed", message: "写真の削除に失敗しました" }, 500);
  }
});

app.post("/api/items/:id/photos/sync-to-square", async (c) => {
  const itemId = c.req.param("id");
  if (!isValidItemId(itemId)) return c.json({ error: "invalid_item_id", message: "商品IDが不正です" }, 400);
  try {
    const squareObjectId = await getItemSquareObjectId(supabaseConfig(c.env), itemId);
    if (!squareObjectId) {
      return c.json({ error: "item_not_registered", message: "先に商品をSquareへ登録してください" }, 409);
    }
    const result = await syncItemPhotosToSquare(c.env, itemId, squareObjectId);
    if (result.failures.length) {
      return c.json({
        error: "square_image_sync_failed",
        message: "一部の写真をSquareへ反映できませんでした",
        synced: result.synced,
      }, 502);
    }
    return c.json({ ok: true, synced: result.synced, deleted: result.deleted });
  } catch (error) {
    console.error("Square image sync failed", error);
    return c.json({ error: "square_image_sync_failed", message: "写真をSquareへ反映できませんでした" }, 502);
  }
});

app.get("/media/:storagePath{.+}", async (c) => {
  const storagePath = c.req.param("storagePath");
  if (!/^items\/[A-Za-z0-9_-]{1,100}\/[0-9a-f-]{36}\.(jpg|png|gif)$/i.test(storagePath)) {
    return c.notFound();
  }
  const object = await c.env.ITEM_IMAGES.get(storagePath);
  if (!object) return c.notFound();

  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set("etag", object.httpEtag);
  headers.set("cache-control", "public, max-age=31536000, immutable");
  headers.set("x-content-type-options", "nosniff");
  return new Response(object.body, { headers });
});

type CatalogVersionUpdatedEvent = {
  merchant_id?: string;
  type?: string;
  event_id?: string;
  data?: { object?: { catalog_version?: { updated_at?: string } } };
};

type InventoryCountUpdatedEvent = {
  merchant_id?: string;
  type?: string;
  event_id?: string;
  data?: {
    object?: {
      inventory_counts?: Array<{
        catalog_object_id?: string;
        catalog_object_type?: string;
        location_id?: string;
        state?: string;
      }>;
    };
  };
};

async function syncCatalogWebhook(
  env: Bindings,
  event: CatalogVersionUpdatedEvent,
  catalogUpdatedAt: string,
): Promise<void> {
  const database = supabaseConfig(env);
  const activeItems = await listActiveSquareItems(database);
  const currentItems = new Map(activeItems.map((item) => [item.square_object_id, item]));
  const snapshots = activeItems.length > 0
    ? await batchRetrieveSquareItems(
        squareConfig(env),
        activeItems.map((item) => item.square_object_id),
      )
    : [];
  const changedSnapshots = snapshots.filter((snapshot) => {
    const currentItem = currentItems.get(snapshot.squareObjectId);
    return currentItem ? hasSquareSnapshotChanged(currentItem, snapshot) : false;
  });
  const syncedAt = new Date().toISOString();

  // catalog.version.updatedには変更商品IDが含まれない。Squareカタログ全体を
  // 過去分から走査せず、システムで管理中の商品だけを一括取得して比較する。
  for (let offset = 0; offset < changedSnapshots.length; offset += 3) {
    await Promise.all(changedSnapshots.slice(offset, offset + 3).map(async (snapshot) => {
      if (snapshot.isDeleted) {
        const itemId = await getItemIdBySquareObjectId(database, snapshot.squareObjectId);
        if (itemId) await deleteStoredItemPhotos(env, itemId);
      }
      await updateItemBySquareId(
        database,
        snapshot.squareObjectId,
        snapshot.isDeleted
          ? {
              square_version: snapshot.version,
              square_synced_at: syncedAt,
              square_deleted_at: catalogUpdatedAt,
              deleted_at: syncedAt,
              updated_at: syncedAt,
            }
          : squareSnapshotPatch(snapshot, syncedAt, true),
      );
    }));
  }

  await saveCatalogUpdatedAt(database, event.merchant_id as string, catalogUpdatedAt);
  await recordWebhookEvent(database, event.event_id as string, "catalog.version.updated");
  console.log("Square catalog webhook synced", {
    eventId: event.event_id,
    targeted: activeItems.length,
    changed: changedSnapshots.length,
    deleted: changedSnapshots.filter((snapshot) => snapshot.isDeleted).length,
  });
}

app.post("/api/webhooks/square", async (c) => {
  const rawBody = await c.req.text();
  const isValid = await verifySquareWebhookSignature(
    c.req.header("x-square-hmacsha256-signature") ?? null,
    c.env.SQUARE_WEBHOOK_SIGNATURE_KEY,
    c.env.SQUARE_WEBHOOK_NOTIFICATION_URL,
    rawBody,
  );
  if (!isValid) return c.json({ error: "invalid_signature" }, 403);

  let event: CatalogVersionUpdatedEvent | InventoryCountUpdatedEvent;
  try {
    event = JSON.parse(rawBody) as CatalogVersionUpdatedEvent | InventoryCountUpdatedEvent;
  } catch {
    return c.json({ error: "invalid_json" }, 400);
  }

  if (event.type === "inventory.count.updated") {
    const eventId = event.event_id;
    const inventoryCounts = (event as InventoryCountUpdatedEvent).data?.object?.inventory_counts;
    if (!event.merchant_id || !eventId || !Array.isArray(inventoryCounts)) {
      return c.json({ error: "invalid_event" }, 400);
    }

    const database = supabaseConfig(c.env);
    try {
      const locationId = await resolveSquareInventoryLocation(c.env);
      const variationIds = [...new Set(
        inventoryCounts
          .filter((count) =>
            count.catalog_object_type === "ITEM_VARIATION"
            && count.location_id === locationId
            && count.state === "IN_STOCK"
            && Boolean(count.catalog_object_id),
          )
          .map((count) => count.catalog_object_id as string),
      )];
      const currentCounts = await batchRetrieveInventoryCounts(
        squareConfig(c.env),
        variationIds,
        locationId,
      );
      const soldOutVariationIds = variationIds.filter((id) => (currentCounts.get(id) ?? 0) === 0);
      // Squareのバリエーションからitem_id・square_object_idを解決するのは、
      // アーカイブが必要になった売切商品だけに絞る。
      const soldOutItems = soldOutVariationIds.length > 0
        ? await getItemsBySquareVariationIds(database, soldOutVariationIds)
        : new Map<string, { item_id: string; square_object_id: string }>();
      const syncedAt = new Date().toISOString();
      let archived = 0;

      // 通常は1件だが、一括在庫変更WebhookでもSquare・Supabaseへ接続しすぎないよう3件ずつ処理する。
      for (let offset = 0; offset < variationIds.length; offset += 3) {
        const batch = variationIds.slice(offset, offset + 3);
        await Promise.all(batch.map(async (variationId) => {
          const inventoryCount = currentCounts.get(variationId) ?? 0;
          if (inventoryCount === 0) {
            const target = soldOutItems.get(variationId);
            if (target) {
              // Squareのアーカイブが失敗した場合はここで例外を投げ、Supabaseを更新せずに
              // Webhookハンドラ全体を非200で終わらせてSquareに再送させる。
              // 既にアーカイブ済みの商品はarchiveSquareItem側で冪等に成功する。
              await archiveSquareItem(squareConfig(c.env), target.square_object_id);
            }
            archived += 1;
          }
          return updateItemBySquareVariationId(database, variationId, {
            inventory_count: inventoryCount,
            square_synced_at: syncedAt,
            square_deleted_at: null,
            updated_at: syncedAt,
            ...(inventoryCount === 0 ? { deleted_at: syncedAt } : {}),
          });
        }));
      }
      await recordWebhookEvent(database, eventId, event.type);
      return c.json({ ok: true, syncedItems: variationIds.length, archived });
    } catch (error) {
      console.error("Square inventory webhook sync failed", error);
      return c.json({ error: "sync_failed" }, 500);
    }
  }

  if (event.type !== "catalog.version.updated") return c.json({ ok: true, ignored: true });

  const merchantId = event.merchant_id;
  const eventId = event.event_id;
  const catalogUpdatedAt = (event as CatalogVersionUpdatedEvent).data?.object?.catalog_version?.updated_at;
  if (!merchantId || !eventId || !catalogUpdatedAt || Number.isNaN(Date.parse(catalogUpdatedAt))) {
    return c.json({ error: "invalid_event" }, 400);
  }

  c.executionCtx.waitUntil(
    syncCatalogWebhook(c.env, event as CatalogVersionUpdatedEvent, catalogUpdatedAt).catch((error) => {
      console.error("Square catalog webhook background sync failed", error);
    }),
  );
  return c.json({ ok: true, accepted: true });
});

app.post("/api/items/:id/register-to-square", async (c) => {
  const itemId = c.req.param("id");
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(itemId)) {
    return c.json({ error: "invalid_item_id", message: "商品IDが不正です" }, 400);
  }

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "invalid_json", message: "JSON形式のリクエストが必要です" }, 400);
  }

  const parsed = RegisterToSquareInputSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      {
        error: "validation_error",
        message: "登録内容を確認してください",
        issues: parsed.error.issues,
      },
      400,
    );
  }

  try {
    const result = await registerItemInSquare(
      {
        accessToken: c.env.SQUARE_ACCESS_TOKEN,
        environment: c.env.SQUARE_ENV,
      },
      parsed.data,
      `square-connect-item-${itemId}`,
    );
    let inventorySyncWarning: string | undefined;
    try {
      const locationId = await resolveSquareInventoryLocation(c.env);
      await setInventoryPhysicalCount(squareConfig(c.env), {
        squareVariationId: result.squareVariationId,
        locationId,
        quantity: parsed.data.inventoryCount,
      });
    } catch (error) {
      console.error("Square item created but inventory sync failed", error);
      inventorySyncWarning = "商品は登録しましたが、在庫数をSquareへ反映できませんでした";
    }
    let imageSyncWarning: string | undefined;
    if (parsed.data.hasPhotos) {
      try {
        const imageSync = await syncItemPhotosToSquare(c.env, itemId, result.squareObjectId);
        if (imageSync.failures.length) {
          imageSyncWarning = "商品は登録しましたが、一部の写真をSquareへ反映できませんでした";
        }
      } catch (error) {
        console.error("Square item created but image sync failed", error);
        imageSyncWarning = "商品は登録しましたが、写真をSquareへ反映できませんでした";
      }
    }
    return c.json({
      ...result,
      ...(inventorySyncWarning ? { inventorySyncWarning } : {}),
      ...(imageSyncWarning ? { imageSyncWarning } : {}),
    }, 201);
  } catch (error) {
    if (error instanceof DuplicateSkuError) {
      return c.json(
        {
          error: "sku_already_exists",
          message: `SKU ${error.sku} はSquareに登録済みです`,
        },
        409,
      );
    }
    if (error instanceof SquareApiError) {
      console.error("Square API request failed", error.status, error.errors);
      return c.json(
        {
          error: "square_api_error",
          message: "Squareへの登録に失敗しました",
        },
        502,
      );
    }

    console.error("Square registration failed", error);
    return c.json(
      {
        error: "configuration_error",
        message: "Square連携の設定を確認してください",
      },
      500,
    );
  }
});

app.patch("/api/items/:id/square", async (c) => {
  const itemId = c.req.param("id");
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(itemId)) {
    return c.json({ error: "invalid_item_id", message: "商品IDが不正です" }, 400);
  }

  const parsed = UpdateSquareItemInputSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json({ error: "validation_error", message: "更新内容を確認してください", issues: parsed.error.issues }, 400);
  }

  try {
    const result = await updateItemInSquare(
      { accessToken: c.env.SQUARE_ACCESS_TOKEN, environment: c.env.SQUARE_ENV },
      parsed.data,
    );
    const locationId = await resolveSquareInventoryLocation(c.env);
    await setInventoryPhysicalCount(squareConfig(c.env), {
      squareVariationId: result.squareVariationId,
      locationId,
      quantity: parsed.data.inventoryCount,
    });
    return c.json(result);
  } catch (error) {
    if (error instanceof SquareApiError) {
      console.error("Square update failed", error.status, error.errors);
      return c.json({ error: "square_api_error", message: "Squareの商品更新に失敗しました" }, 502);
    }
    console.error("Square update failed", error);
    return c.json({ error: "configuration_error", message: "Square連携の設定を確認してください" }, 500);
  }
});

app.post("/api/items/sync-active-from-square", async (c) => {
  try {
    const database = supabaseConfig(c.env);
    // 一覧と同じ条件（未アーカイブ）かつSquare登録済みの商品だけを対象にする。
    const activeItems = await listActiveSquareItems(database);
    const squareObjectIds = activeItems.map((item) => item.square_object_id);
    if (squareObjectIds.length === 0) {
      return c.json({
        targeted: 0,
        changed: 0,
        unchanged: 0,
        deleted: 0,
        soldOut: 0,
        archived: 0,
        missing: 0,
      });
    }

    const catalogSnapshots = await batchRetrieveSquareItems(squareConfig(c.env), squareObjectIds);
    const variationIds = catalogSnapshots.flatMap((snapshot) =>
      snapshot.squareVariationId ? [snapshot.squareVariationId] : [],
    );
    const locationId = await resolveSquareInventoryLocation(c.env);
    const inventoryCounts = await batchRetrieveInventoryCounts(
      squareConfig(c.env),
      variationIds,
      locationId,
    );
    const snapshots = catalogSnapshots.map((snapshot) => ({
      ...snapshot,
      ...(snapshot.squareVariationId
        ? { inventoryCount: inventoryCounts.get(snapshot.squareVariationId) ?? 0 }
        : {}),
    }));
    const syncedAt = new Date().toISOString();
    const currentItems = new Map(activeItems.map((item) => [item.square_object_id, item]));
    const changedSnapshots = snapshots.filter((snapshot) => {
      const currentItem = currentItems.get(snapshot.squareObjectId);
      return currentItem ? hasSquareSnapshotChanged(currentItem, snapshot) : false;
    });
    const changedObjectIds = new Set(changedSnapshots.map((snapshot) => snapshot.squareObjectId));
    await updateSquareSnapshots(database, snapshots, syncedAt, changedObjectIds, true);

    const returnedIds = new Set(snapshots.map((snapshot) => snapshot.squareObjectId));
    const deletedSnapshots = snapshots.filter((snapshot) => snapshot.isDeleted);
    const soldOutSnapshots = snapshots.filter(
      (snapshot) => !snapshot.isDeleted && snapshot.inventoryCount === 0,
    );
    return c.json({
      targeted: squareObjectIds.length,
      changed: changedSnapshots.length,
      unchanged: snapshots.length - changedSnapshots.length,
      deleted: deletedSnapshots.length,
      soldOut: soldOutSnapshots.length,
      archived: deletedSnapshots.length + soldOutSnapshots.length,
      missing: squareObjectIds.filter((id) => !returnedIds.has(id)).length,
      syncedAt,
    });
  } catch (error) {
    if (error instanceof SquareApiError) {
      console.error("Square active item sync failed", error.status, error.errors);
      return c.json({ error: "square_api_error", message: "Squareの商品一覧を更新できませんでした" }, 502);
    }
    console.error("Square active item sync failed", error);
    return c.json({ error: "sync_failed", message: "商品一覧の更新に失敗しました" }, 500);
  }
});

app.post("/api/items/:id/archive", async (c) => {
  const itemId = c.req.param("id");
  if (!isValidItemId(itemId)) {
    return c.json({ error: "invalid_item_id", message: "商品IDが不正です" }, 400);
  }

  try {
    const database = supabaseConfig(c.env);
    const target = await getActiveItemDeleteTarget(database, itemId);
    if (!target) {
      return c.json({ error: "item_not_found", message: "商品が見つかりません" }, 404);
    }

    if (target.square_object_id) {
      try {
        await archiveSquareItem(squareConfig(c.env), target.square_object_id);
      } catch (error) {
        if (error instanceof SquareApiError && error.status === 404) {
          // SquareAPIで既に削除済みの商品は、既存のSquare削除処理と同じ扱いにする。
          const archivedAt = new Date().toISOString();
          await deleteStoredItemPhotos(c.env, itemId);
          await archiveDeletedItem(database, itemId, archivedAt, true);
          return c.json({ archivedAt, squareArchived: false, squareDeleted: true });
        }
        throw error;
      }
    }

    // Squareへの反映が成功した後だけSupabaseをアーカイブする。R2画像は削除しない。
    const archivedAt = new Date().toISOString();
    await archiveActiveItem(database, itemId, archivedAt);
    return c.json({ archivedAt, squareArchived: Boolean(target.square_object_id), squareDeleted: false });
  } catch (error) {
    if (error instanceof SquareApiError) {
      console.error("Square item archive failed", error.status, error.errors);
      return c.json({ error: "square_api_error", message: "Squareの商品をアーカイブできませんでした" }, 502);
    }
    console.error("Item archive failed", error);
    return c.json({ error: "archive_failed", message: "商品をアーカイブできませんでした" }, 500);
  }
});

app.delete("/api/items/:id/square", async (c) => {
  const itemId = c.req.param("id");
  if (!isValidItemId(itemId)) {
    return c.json({ error: "invalid_item_id", message: "商品IDが不正です" }, 400);
  }

  try {
    const database = supabaseConfig(c.env);
    const target = await getActiveItemDeleteTarget(database, itemId);
    if (!target) {
      return c.json({ error: "item_not_found", message: "商品が見つかりません" }, 404);
    }

    const squareDeleted = Boolean(target.square_object_id);
    if (target.square_object_id) {
      await deleteCatalogItem(squareConfig(c.env), target.square_object_id);
    }

    const photosDeleted = await deleteStoredItemPhotos(c.env, itemId);
    const archivedAt = new Date().toISOString();
    await archiveDeletedItem(database, itemId, archivedAt, squareDeleted);
    return c.json({ squareDeleted, archivedAt, photosDeleted });
  } catch (error) {
    if (error instanceof SquareApiError) {
      console.error("Square item deletion failed", error.status, error.errors);
      return c.json({ error: "square_api_error", message: "Squareの商品を削除できませんでした" }, 502);
    }
    console.error("Item deletion failed", error);
    return c.json({ error: "delete_failed", message: "商品を削除できませんでした" }, 500);
  }
});

app.post("/api/items/:id/sync-from-square", async (c) => {
  const itemId = c.req.param("id");
  if (!isValidItemId(itemId)) {
    return c.json({ error: "invalid_item_id", message: "商品IDが不正です" }, 400);
  }

  try {
    const database = supabaseConfig(c.env);
    const currentItem = await getActiveSquareItem(database, itemId);
    if (!currentItem) {
      return c.json({ error: "item_not_registered", message: "この商品はSquareに登録されていません" }, 409);
    }
    const squareObjectId = currentItem.square_object_id;

    // Supabaseに保存済みのSquare商品IDだけを取得対象にし、SKU検索による別商品の
    // 誤更新を避ける。
    let catalogSnapshot: SquareItemSnapshot;
    try {
      catalogSnapshot = await retrieveSquareItem(squareConfig(c.env), squareObjectId);
    } catch (error) {
      // RetrieveCatalogObjectは削除済み商品を404で返す。通信失敗として扱わず、
      // Webhookを取りこぼした場合の手動復旧として画像削除とアーカイブを行う。
      if (!(error instanceof SquareApiError) || error.status !== 404) throw error;
      const archivedAt = new Date().toISOString();
      await deleteStoredItemPhotos(c.env, itemId);
      await archiveDeletedItem(database, itemId, archivedAt, true);
      return c.json({
        item: {
          squareObjectId,
          isDeleted: true,
          description: null,
          categoryId: null,
          archived: true,
        },
        changed: true,
        syncedAt: archivedAt,
      });
    }
    if (catalogSnapshot.isDeleted) {
      const archivedAt = new Date().toISOString();
      await deleteStoredItemPhotos(c.env, itemId);
      await archiveDeletedItem(database, itemId, archivedAt, true);
      return c.json({
        item: {
          squareObjectId,
          isDeleted: true,
          description: null,
          categoryId: null,
          archived: true,
        },
        changed: true,
        syncedAt: archivedAt,
      });
    }
    const inventoryCount = !catalogSnapshot.isDeleted && catalogSnapshot.squareVariationId
      ? await retrieveInventoryCount(
          squareConfig(c.env),
          catalogSnapshot.squareVariationId,
          await resolveSquareInventoryLocation(c.env),
        )
      : undefined;
    const snapshot = { ...catalogSnapshot, ...(inventoryCount !== undefined ? { inventoryCount } : {}) };
    const syncedAt = new Date().toISOString();
    const changed = hasSquareSnapshotChanged(currentItem, snapshot);
    await updateItemBySquareId(
      database,
      squareObjectId,
      squareSnapshotPatch(snapshot, syncedAt, changed),
    );

    return c.json({
      item: {
        squareObjectId: snapshot.squareObjectId,
        isDeleted: snapshot.isDeleted,
        isArchived: snapshot.isArchived === true,
        archived: snapshot.isArchived === true,
        ...(snapshot.mgmtNo ? { mgmtNo: snapshot.mgmtNo } : {}),
        ...(snapshot.title ? { title: snapshot.title } : {}),
        ...(snapshot.price !== undefined ? { price: snapshot.price } : {}),
        ...(snapshot.inventoryCount !== undefined ? { inventoryCount: snapshot.inventoryCount } : {}),
        description: snapshot.description ?? null,
        categoryId: snapshot.categoryId ?? null,
      },
      changed,
      syncedAt,
    });
  } catch (error) {
    if (error instanceof SquareApiError) {
      console.error("Square item fetch failed", error.status, error.errors);
      return c.json({ error: "square_api_error", message: "Squareの最新情報を取得できませんでした" }, 502);
    }
    console.error("Square item sync failed", error);
    return c.json({ error: "sync_failed", message: "Squareの最新情報を保存できませんでした" }, 500);
  }
});

app.get("/api/square/categories", async (c) => {
  try {
    const categories = await listSquareCategories({
      accessToken: c.env.SQUARE_ACCESS_TOKEN,
      environment: c.env.SQUARE_ENV,
    });
    return c.json({ categories });
  } catch (error) {
    if (error instanceof SquareApiError) {
      console.error("Square category fetch failed", error.status, error.errors);
      return c.json({ error: "square_api_error", message: "カテゴリの取得に失敗しました" }, 502);
    }

    console.error("Square category fetch failed", error);
    return c.json({ error: "configuration_error", message: "Square連携の設定を確認してください" }, 500);
  }
});

export default app;
