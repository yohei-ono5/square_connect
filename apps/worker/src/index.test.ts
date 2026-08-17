import { afterEach, describe, expect, it, vi } from "vitest";
import app from "./index";

const r2Get = vi.fn();
const r2Put = vi.fn();
const r2Delete = vi.fn();

const env = {
  ITEM_IMAGES: {
    get: r2Get,
    put: r2Put,
    delete: r2Delete,
  } as unknown as R2Bucket,
  SQUARE_ACCESS_TOKEN: "sandbox-token",
  SQUARE_ENV: "sandbox",
  SQUARE_LOCATION_ID: "square-location-1",
  SQUARE_WEBHOOK_SIGNATURE_KEY: "webhook-secret",
  SQUARE_WEBHOOK_NOTIFICATION_URL: "https://worker.example.com/api/webhooks/square",
  SUPABASE_URL: "https://project.supabase.co",
  SUPABASE_SECRET_KEY: "sb_secret_test",
};

function squareResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

async function squareWebhookSignature(body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(env.SQUARE_WEBHOOK_SIGNATURE_KEY),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const bytes = new Uint8Array(
    await crypto.subtle.sign(
      "HMAC",
      key,
      new TextEncoder().encode(env.SQUARE_WEBHOOK_NOTIFICATION_URL + body),
    ),
  );
  return btoa(String.fromCharCode(...bytes));
}

function backgroundExecutionContext() {
  const tasks: Promise<unknown>[] = [];
  return {
    executionCtx: {
      waitUntil(promise: Promise<unknown>) {
        tasks.push(promise);
      },
      passThroughOnException() {},
    } as unknown as ExecutionContext,
    drain: () => Promise.all(tasks),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe("development CORS", () => {
  it("allows the Vite fallback port used by the local app", async () => {
    const response = await app.request(
      "/api/items/sync-active-from-square",
      {
        method: "OPTIONS",
        headers: {
          Origin: "http://127.0.0.1:5174",
          "Access-Control-Request-Method": "POST",
        },
      },
      env,
    );

    expect(response.headers.get("access-control-allow-origin")).toBe("http://127.0.0.1:5174");
  });
});

describe("item photo storage", () => {
  it("serves a stored R2 image from its media URL", async () => {
    const itemId = "22c9f0c8-a7be-4438-a1a2-1c7a6722dbd4";
    const itemPhotoId = "499f220d-0607-496e-8922-23bebafa30e4";
    const storagePath = `items/${itemId}/${itemPhotoId}.jpg`;
    const imageBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
    r2Get.mockResolvedValueOnce({
      body: imageBytes,
      httpEtag: '"photo-etag"',
      writeHttpMetadata(headers: Headers) {
        headers.set("content-type", "image/jpeg");
      },
    });

    const response = await app.request(`/media/${storagePath}`, {}, env);

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/jpeg");
    expect(response.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(imageBytes);
    expect(r2Get).toHaveBeenCalledWith(storagePath);
  });

  it("stores a Square-compatible image in R2 and records it in Supabase", async () => {
    const itemId = "7d616551-670b-4fe9-88d1-3a32ab423b20";
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        squareResponse([
          {
            item_photo_id: "a8ae5959-69c9-4d25-b369-d27bfeb52bd8",
            item_id: itemId,
            role: "main",
            storage_path: `items/${itemId}/a8ae5959-69c9-4d25-b369-d27bfeb52bd8.png`,
            width: null,
            height: null,
            sort: 0,
          },
        ], 201),
      );
    const body = new FormData();
    body.append("role", "main");
    body.append(
      "file",
      new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])], "item.png", {
        type: "image/png",
      }),
    );

    const response = await app.request(`/api/items/${itemId}/photos`, { method: "POST", body }, env);

    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({
      photo: { itemId, role: "main", previewUrl: expect.stringContaining(`/media/items/${itemId}/`) },
    });
    expect(r2Put).toHaveBeenCalledOnce();
    expect(r2Put.mock.calls[0][1]).toBeInstanceOf(ArrayBuffer);
    expect(String(r2Put.mock.calls[0][0])).toMatch(new RegExp(`^items/${itemId}/[0-9a-f-]+\\.png$`));
    expect(fetchSpy.mock.calls[0][0]).toBe("https://project.supabase.co/rest/v1/item_photos");
    const supabaseHeaders = new Headers(fetchSpy.mock.calls[0][1]?.headers);
    expect(supabaseHeaders.get("apikey")).toBe("sb_secret_test");
    expect(supabaseHeaders.has("Authorization")).toBe(false);
    expect(fetchSpy).toHaveBeenCalledOnce();
  });

  it("does not contact Square while a photo is only being attached", async () => {
    const itemId = "7d616551-670b-4fe9-88d1-3a32ab423b20";
    const itemPhotoId = "a8ae5959-69c9-4d25-b369-d27bfeb52bd8";
    const fetchSpy = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(squareResponse([{
        item_photo_id: itemPhotoId,
        item_id: itemId,
        role: "main",
        storage_path: `items/${itemId}/${itemPhotoId}.png`,
        square_image_id: null,
        width: null,
        height: null,
        sort: 0,
      }], 201));
    const body = new FormData();
    body.append("role", "main");
    body.append(
      "file",
      new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])], "item.png", {
        type: "image/png",
      }),
    );

    const response = await app.request(`/api/items/${itemId}/photos`, { method: "POST", body }, env);

    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({
      photo: { id: itemPhotoId },
    });
    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(r2Put).toHaveBeenCalledOnce();
    expect(r2Delete).not.toHaveBeenCalled();
  });

  it("rejects WebP before writing to R2", async () => {
    const body = new FormData();
    body.append("role", "main");
    body.append("file", new File(["webp"], "item.webp", { type: "image/webp" }));

    const response = await app.request("/api/items/item-1/photos", { method: "POST", body }, env);

    expect(response.status).toBe(415);
    expect(await response.json()).toMatchObject({ error: "unsupported_image_type" });
    expect(r2Put).not.toHaveBeenCalled();
  });

  it("rejects files larger than Square's 15 MB limit", async () => {
    const body = new FormData();
    body.append("role", "sub");
    body.append("file", new File([new Uint8Array(15_000_001)], "large.jpg", { type: "image/jpeg" }));

    const response = await app.request("/api/items/item-1/photos", { method: "POST", body }, env);

    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({ error: "image_too_large" });
    expect(r2Put).not.toHaveBeenCalled();
  });

  it("physically deletes temporary photos only for an unregistered item", async () => {
    const itemId = "7d616551-670b-4fe9-88d1-3a32ab423b20";
    const itemPhotoId = "a8ae5959-69c9-4d25-b369-d27bfeb52bd8";
    const storagePath = `items/${itemId}/${itemPhotoId}.jpg`;
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(squareResponse([{ square_object_id: null }]))
      .mockResolvedValueOnce(squareResponse([{
        item_photo_id: itemPhotoId,
        item_id: itemId,
        role: "main",
        storage_path: storagePath,
        square_image_id: null,
      }]))
      .mockResolvedValueOnce(squareResponse([]));

    const response = await app.request(
      `/api/items/${itemId}/photos/${itemPhotoId}`,
      { method: "DELETE" },
      env,
    );

    expect(response.status).toBe(200);
    expect(r2Delete).toHaveBeenCalledWith(storagePath);
    expect(fetchSpy.mock.calls[2][0]).toContain(`item_photos?item_id=eq.${itemId}&item_photo_id=eq.${itemPhotoId}`);
  });

  it("rejects immediate deletion for a Square-registered item", async () => {
    const itemId = "7d616551-670b-4fe9-88d1-3a32ab423b20";
    const itemPhotoId = "a8ae5959-69c9-4d25-b369-d27bfeb52bd8";
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(squareResponse([{ square_object_id: "square-item-1" }]));

    const response = await app.request(
      `/api/items/${itemId}/photos/${itemPhotoId}`,
      { method: "DELETE" },
      env,
    );

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: "registered_photo_requires_square_update" });
    expect(r2Delete).not.toHaveBeenCalled();
  });

  it("applies pending photo deletion on Square update and retains the R2 original", async () => {
    const itemId = "7d616551-670b-4fe9-88d1-3a32ab423b20";
    const itemPhotoId = "a8ae5959-69c9-4d25-b369-d27bfeb52bd8";
    const storagePath = `items/${itemId}/${itemPhotoId}.jpg`;
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(squareResponse([{ square_object_id: "square-item-1" }]))
      .mockResolvedValueOnce(squareResponse([{
        item_photo_id: itemPhotoId,
        item_id: itemId,
        role: "main",
        storage_path: storagePath,
        square_image_id: "square-image-1",
        pending_delete_at: "2026-07-31T08:00:00.000Z",
        deleted_at: null,
      }]))
      .mockResolvedValueOnce(squareResponse({ deleted_object_ids: ["square-image-1"] }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));

    const response = await app.request(
      `/api/items/${itemId}/photos/sync-to-square`,
      { method: "POST" },
      env,
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ synced: 0, deleted: 1 });
    expect(fetchSpy.mock.calls[2][0]).toBe(
      "https://connect.squareupsandbox.com/v2/catalog/object/square-image-1",
    );
    expect(fetchSpy.mock.calls[3][0]).toContain(`item_photos?item_id=eq.${itemId}`);
    expect(JSON.parse(String(fetchSpy.mock.calls[3][1]?.body))).toMatchObject({
      pending_delete_at: null,
      deleted_at: expect.any(String),
    });
    expect(r2Delete).not.toHaveBeenCalled();
  });
});

describe("POST /api/items/:id/register-to-square", () => {
  it("rejects invalid input before contacting Square", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    const response = await app.request(
      "/api/items/item-1/register-to-square",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Tシャツ", price: -1 }),
      },
      env,
    );

    expect(response.status).toBe(400);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("returns 409 when the SKU already exists", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(squareResponse({
      objects: [{ id: "variation-1", item_variation_data: { item_id: "square-item-1" } }],
    }));

    const response = await app.request(
      "/api/items/item-1/register-to-square",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mgmtNo: "T0001", title: "Tシャツ", price: 3000 }),
      },
      env,
    );

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: "sku_already_exists" });
  });

  it("creates a dashboard-visible JPY item after checking the SKU", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(squareResponse({ objects: [] }))
      .mockResolvedValueOnce(
        squareResponse({
          catalog_object: { id: "square-item-1" },
          id_mappings: [
            { client_object_id: "#item", object_id: "square-item-1" },
            { client_object_id: "#variation", object_id: "square-variation-1" },
          ],
        }),
      )
      .mockResolvedValueOnce(squareResponse({ counts: [] }));

    const response = await app.request(
      "/api/items/7d61/register-to-square",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mgmtNo: "T0002",
          title: "ディズニー Tシャツ",
          price: 3000,
          description: "ディズニー Tシャツ\n\n商品説明",
          categoryId: "square-category-tshirt",
          reportingCategoryId: "square-category-tops",
        }),
      },
      env,
    );

    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({
      squareObjectId: "square-item-1",
      squareVariationId: "square-variation-1",
    });
    // 写真が添付されていないため、Supabaseの写真取得やSquare画像同期は行わない。
    expect(fetchSpy).toHaveBeenCalledTimes(3);

    const [searchUrl, searchInit] = fetchSpy.mock.calls[0];
    expect(searchUrl).toBe("https://connect.squareupsandbox.com/v2/catalog/search");
    expect(JSON.parse(String(searchInit?.body))).toMatchObject({
      query: { exact_query: { attribute_name: "sku", attribute_value: "T0002" } },
    });

    const [upsertUrl, upsertInit] = fetchSpy.mock.calls[1];
    expect(upsertUrl).toBe("https://connect.squareupsandbox.com/v2/catalog/object");
    expect(JSON.parse(String(upsertInit?.body))).toMatchObject({
      idempotency_key: "square-connect-item-7d61",
      object: {
        present_at_all_locations: true,
        item_data: {
          name: "ディズニー Tシャツ",
          description: "ディズニー Tシャツ\n\n商品説明",
          categories: [{ id: "square-category-tshirt" }],
          reporting_category: { id: "square-category-tops" },
          variations: [
            {
              present_at_all_locations: true,
              item_variation_data: {
                sku: "T0002",
                track_inventory: true,
                price_money: { amount: 3000, currency: "JPY" },
              },
            },
          ],
        },
      },
    });
    expect(fetchSpy.mock.calls[2][0]).toBe(
      "https://connect.squareupsandbox.com/v2/inventory/changes/batch-create",
    );
    expect(JSON.parse(String(fetchSpy.mock.calls[2][1]?.body))).toMatchObject({
      changes: [{
        type: "PHYSICAL_COUNT",
        physical_count: {
          catalog_object_id: "square-variation-1",
          location_id: "square-location-1",
          quantity: "1",
          state: "IN_STOCK",
        },
      }],
    });
  });

  it("retrieves the exact Square item by its stored object ID and updates Supabase", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(squareResponse([{
        square_object_id: "square-item-1",
        square_variation_id: "square-variation-1",
        mgmt_no: "T0001",
        title: "更新前の商品",
        price: 3000,
        inventory_count: 1,
        description: "更新前の説明",
        square_category_id: "square-category-old",
        square_deleted_at: null,
      }]))
      .mockResolvedValueOnce(squareResponse({
        object: {
          type: "ITEM",
          id: "square-item-1",
          version: 123,
          item_data: {
            name: "更新後の商品 T0100",
            description: "Squareで更新した説明",
            categories: [
              { id: "square-category-tops" },
              { id: "square-category-tshirt" },
            ],
            reporting_category: { id: "square-category-tops" },
            variations: [{
              type: "ITEM_VARIATION",
              id: "square-variation-1",
              item_variation_data: {
                item_id: "square-item-1",
                sku: "T0100",
                price_money: { amount: 4500, currency: "JPY" },
              },
            }],
          },
        },
      }))
      .mockResolvedValueOnce(squareResponse({
        counts: [{
          catalog_object_id: "square-variation-1",
          location_id: "square-location-1",
          state: "IN_STOCK",
          quantity: "2",
        }],
      }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));

    const response = await app.request(
      "/api/items/item-1/sync-from-square",
      { method: "POST" },
      env,
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      changed: true,
      item: {
        squareObjectId: "square-item-1",
        isDeleted: false,
        mgmtNo: "T0100",
        title: "更新後の商品",
        price: 4500,
        inventoryCount: 2,
        description: "Squareで更新した説明",
        categoryId: "square-category-tshirt",
      },
    });
    expect(fetchSpy.mock.calls[1][0]).toBe(
      "https://connect.squareupsandbox.com/v2/catalog/object/square-item-1?include_related_objects=true",
    );
    expect(fetchSpy.mock.calls[1][1]?.method).toBe("GET");
    expect(fetchSpy.mock.calls[2][0]).toContain("/v2/inventory/square-variation-1");
    expect(JSON.parse(String(fetchSpy.mock.calls[3][1]?.body))).toMatchObject({
      mgmt_no: "T0100",
      title: "更新後の商品",
      price: 4500,
      inventory_count: 2,
      description: "Squareで更新した説明",
      square_category_id: "square-category-tshirt",
      square_variation_id: "square-variation-1",
      square_version: 123,
      square_deleted_at: null,
      updated_at: expect.any(String),
    });
  });

  it("archives the item and deletes its R2 photos when Square returns 404", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(squareResponse([{
        square_object_id: "square-item-deleted",
        square_variation_id: "square-variation-deleted",
        mgmt_no: "T0199",
        title: "削除済み商品",
        price: 4900,
        inventory_count: 1,
        description: null,
        square_category_id: null,
        square_deleted_at: null,
      }]))
      .mockResolvedValueOnce(squareResponse({
        errors: [{ code: "NOT_FOUND", detail: "Catalog object not found" }],
      }, 404))
      .mockResolvedValueOnce(squareResponse([{
        item_photo_id: "photo-deleted",
        item_id: "item-1",
        role: "main",
        storage_path: "items/item-1/photo-deleted.jpg",
        square_image_id: "square-image-deleted",
        width: null,
        height: null,
        sort: 0,
        pending_delete_at: null,
        deleted_at: null,
      }]))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));

    const response = await app.request(
      "/api/items/item-1/sync-from-square",
      { method: "POST" },
      env,
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      changed: true,
      item: {
        squareObjectId: "square-item-deleted",
        isDeleted: true,
        archived: true,
      },
    });
    expect(r2Delete).toHaveBeenCalledWith("items/item-1/photo-deleted.jpg");
    expect(JSON.parse(String(fetchSpy.mock.calls[4][1]?.body))).toMatchObject({
      deleted_at: expect.any(String),
      updated_at: expect.any(String),
      square_deleted_at: expect.any(String),
      square_synced_at: expect.any(String),
    });
  });

  it("updates only the Square sync time when the detail values have not changed", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(squareResponse([{
        square_object_id: "square-item-1",
        square_variation_id: "square-variation-1",
        mgmt_no: "T0111",
        title: "更新商品",
        price: 5100,
        inventory_count: 1,
        description: "同じ説明",
        square_category_id: null,
        square_deleted_at: null,
      }]))
      .mockResolvedValueOnce(squareResponse({
        object: {
          type: "ITEM",
          id: "square-item-1",
          version: 333,
          item_data: {
            name: "更新商品",
            description: "同じ説明",
            variations: [{
              type: "ITEM_VARIATION",
              id: "square-variation-1",
              item_variation_data: {
                sku: "T0111",
                price_money: { amount: 5100, currency: "JPY" },
              },
            }],
          },
        },
      }))
      .mockResolvedValueOnce(squareResponse({
        counts: [{
          catalog_object_id: "square-variation-1",
          location_id: "square-location-1",
          state: "IN_STOCK",
          quantity: "1",
        }],
      }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));

    const response = await app.request(
      "/api/items/item-1/sync-from-square",
      { method: "POST" },
      env,
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ changed: false });
    const patch = JSON.parse(String(fetchSpy.mock.calls[3][1]?.body));
    expect(patch).toMatchObject({
      square_synced_at: expect.any(String),
      square_version: 333,
    });
    expect(patch).not.toHaveProperty("updated_at");
  });

  it("detects a Square item archived directly in Square and archives it without deleting photos", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(squareResponse([{
        square_object_id: "square-item-archived",
        square_variation_id: "square-variation-archived",
        mgmt_no: "T0301",
        title: "手動取得アーカイブ商品",
        price: 3300,
        inventory_count: 1,
        description: "説明",
        square_category_id: null,
        square_deleted_at: null,
      }]))
      .mockResolvedValueOnce(squareResponse({
        object: {
          type: "ITEM",
          id: "square-item-archived",
          version: 42,
          item_data: {
            name: "手動取得アーカイブ商品 T0301",
            description: "説明",
            is_archived: true,
            variations: [{
              type: "ITEM_VARIATION",
              id: "square-variation-archived",
              item_variation_data: { sku: "T0301", price_money: { amount: 3300, currency: "JPY" } },
            }],
          },
        },
      }))
      .mockResolvedValueOnce(squareResponse({
        counts: [{
          catalog_object_id: "square-variation-archived",
          location_id: "square-location-1",
          state: "IN_STOCK",
          quantity: "1",
        }],
      }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));

    const response = await app.request(
      "/api/items/item-1/sync-from-square",
      { method: "POST" },
      env,
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      changed: true,
      item: {
        squareObjectId: "square-item-archived",
        isDeleted: false,
        isArchived: true,
        archived: true,
      },
    });
    expect(r2Delete).not.toHaveBeenCalled();
    expect(JSON.parse(String(fetchSpy.mock.calls[3][1]?.body))).toMatchObject({
      deleted_at: expect.any(String),
      square_deleted_at: null,
    });
  });

  it("recovers created Square IDs when the upsert response is lost", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(squareResponse({ objects: [] }))
      .mockRejectedValueOnce(new TypeError("connection reset"))
      .mockResolvedValueOnce(squareResponse({
        objects: [{
          type: "ITEM_VARIATION",
          id: "square-variation-recovered",
          item_variation_data: { item_id: "square-item-recovered", sku: "T0088" },
        }],
      }))
      .mockResolvedValueOnce(squareResponse([]));

    const response = await app.request(
      "/api/items/item-recovered/register-to-square",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mgmtNo: "T0088", title: "復旧商品", price: 3000 }),
      },
      env,
    );

    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({
      squareObjectId: "square-item-recovered",
      squareVariationId: "square-variation-recovered",
    });
  });

  it("uploads the R2 main photo and attaches it to the created Square item", async () => {
    const itemId = "7d616551-670b-4fe9-88d1-3a32ab423b20";
    const itemPhotoId = "a8ae5959-69c9-4d25-b369-d27bfeb52bd8";
    const storagePath = `items/${itemId}/${itemPhotoId}.png`;
    r2Get.mockResolvedValueOnce({
      blob: () => Promise.resolve(new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: "image/png" })),
      httpMetadata: { contentType: "image/png" },
    });
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(squareResponse({ objects: [] }))
      .mockResolvedValueOnce(squareResponse({
        catalog_object: { id: "square-item-1" },
        id_mappings: [
          { client_object_id: "#item", object_id: "square-item-1" },
          { client_object_id: "#variation", object_id: "square-variation-1" },
        ],
      }))
      .mockResolvedValueOnce(squareResponse({ counts: [] }))
      .mockResolvedValueOnce(squareResponse([{
        item_photo_id: itemPhotoId,
        item_id: itemId,
        role: "main",
        storage_path: storagePath,
        square_image_id: null,
        width: null,
        height: null,
        sort: 0,
      }]))
      .mockResolvedValueOnce(squareResponse({ image: { id: "square-image-1" } }, 201))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));

    const response = await app.request(
      `/api/items/${itemId}/register-to-square`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mgmtNo: "T0090", title: "画像付きTシャツ", price: 3000, hasPhotos: true }),
      },
      env,
    );

    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({
      squareObjectId: "square-item-1",
      squareVariationId: "square-variation-1",
    });
    expect(JSON.parse(String(fetchSpy.mock.calls[1][1]?.body)).object.item_data)
      .not.toHaveProperty("categories");
    expect(JSON.parse(String(fetchSpy.mock.calls[1][1]?.body)).object.item_data)
      .not.toHaveProperty("reporting_category");
    expect(r2Get).toHaveBeenCalledWith(storagePath);
    expect(fetchSpy.mock.calls[4][0]).toBe("https://connect.squareupsandbox.com/v2/catalog/images");
    const imageForm = fetchSpy.mock.calls[4][1]?.body as FormData;
    expect(imageForm).toBeInstanceOf(FormData);
    expect(JSON.parse(String(imageForm.get("request")))).toMatchObject({
      object_id: "square-item-1",
      is_primary: true,
      idempotency_key: `square-connect-image-${itemPhotoId}`,
    });
    expect(fetchSpy.mock.calls[5][0]).toContain(`item_photos?item_photo_id=eq.${itemPhotoId}`);
    expect(JSON.parse(String(fetchSpy.mock.calls[5][1]?.body))).toEqual({ square_image_id: "square-image-1" });
  });

  it("returns the created item IDs with a warning when only image upload fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    r2Get.mockResolvedValueOnce({
      blob: () => Promise.resolve(new Blob(["image"], { type: "image/jpeg" })),
      httpMetadata: { contentType: "image/jpeg" },
    });
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(squareResponse({ objects: [] }))
      .mockResolvedValueOnce(squareResponse({
        catalog_object: { id: "square-item-2" },
        id_mappings: [{ client_object_id: "#variation", object_id: "square-variation-2" }],
      }))
      .mockResolvedValueOnce(squareResponse({ counts: [] }))
      .mockResolvedValueOnce(squareResponse([{
        item_photo_id: "a8ae5959-69c9-4d25-b369-d27bfeb52bd8",
        item_id: "item-2",
        role: "main",
        storage_path: "items/item-2/a8ae5959-69c9-4d25-b369-d27bfeb52bd8.jpg",
        square_image_id: null,
      }]))
      .mockResolvedValueOnce(squareResponse({ errors: [{ detail: "image rejected" }] }, 400));

    const response = await app.request(
      "/api/items/item-2/register-to-square",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mgmtNo: "T0091", title: "画像失敗", price: 3000, hasPhotos: true }),
      },
      env,
    );

    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({
      squareObjectId: "square-item-2",
      squareVariationId: "square-variation-2",
      imageSyncWarning: expect.any(String),
    });
  });

  it("does not expose Square error details to the browser", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      squareResponse(
        {
          errors: [{ category: "AUTHENTICATION_ERROR", code: "UNAUTHORIZED", detail: "secret detail" }],
        },
        401,
      ),
    );

    const response = await app.request(
      "/api/items/item-1/register-to-square",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mgmtNo: "T0003", title: "Tシャツ", price: 3000 }),
      },
      env,
    );

    expect(response.status).toBe(502);
    expect(await response.text()).not.toContain("secret detail");
  });
});

describe("POST /api/items/sync-active-from-square", () => {
  it("supports the legacy service role key used by existing local settings", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(squareResponse([]));
    const { SUPABASE_SECRET_KEY: _unused, ...baseEnv } = env;
    const legacyEnv = {
      ...baseEnv,
      SUPABASE_SERVICE_ROLE_KEY: "legacy-service-role-jwt",
    };

    const response = await app.request(
      "/api/items/sync-active-from-square",
      { method: "POST" },
      legacyEnv,
    );

    expect(response.status).toBe(200);
    const headers = new Headers(fetchSpy.mock.calls[0][1]?.headers);
    expect(headers.get("apikey")).toBe("legacy-service-role-jwt");
    expect(headers.get("Authorization")).toBe("Bearer legacy-service-role-jwt");
  });

  it("batch retrieves only active registered item IDs and updates Supabase", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(squareResponse([
        {
          square_object_id: "square-item-1",
          square_variation_id: "old-variation",
          mgmt_no: "T0001",
          title: "更新前商品",
          price: 1000,
          inventory_count: 1,
          description: null,
          square_deleted_at: null,
        },
        {
          square_object_id: "square-item-2",
          square_variation_id: "square-variation-2",
          mgmt_no: "T0002",
          title: "削除対象商品",
          price: 2000,
          inventory_count: 1,
          description: null,
          square_deleted_at: null,
        },
      ]))
      .mockResolvedValueOnce(squareResponse({
        objects: [
          {
            type: "ITEM",
            id: "square-item-1",
            version: 111,
            item_data: {
              name: "更新商品 T0111",
              description: "一括更新した説明",
              variations: [{
                type: "ITEM_VARIATION",
                id: "square-variation-1",
                item_variation_data: {
                  sku: "T0111",
                  price_money: { amount: 5100, currency: "JPY" },
                },
              }],
            },
          },
          {
            type: "ITEM",
            id: "square-item-2",
            version: 222,
            is_deleted: true,
          },
        ],
      }))
      .mockResolvedValueOnce(squareResponse({
        counts: [{
          catalog_object_id: "square-variation-1",
          location_id: "square-location-1",
          state: "IN_STOCK",
          quantity: "1",
        }],
      }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));

    const response = await app.request(
      "/api/items/sync-active-from-square",
      { method: "POST" },
      env,
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      targeted: 2,
      changed: 2,
      unchanged: 0,
      deleted: 1,
      soldOut: 0,
      archived: 1,
      missing: 0,
    });
    expect(fetchSpy.mock.calls[0][0]).toBe(
      "https://project.supabase.co/rest/v1/items?deleted_at=is.null&square_object_id=not.is.null&select=square_object_id,square_variation_id,mgmt_no,title,price,inventory_count,description,square_category_id,square_deleted_at",
    );
    expect(fetchSpy.mock.calls[1][0]).toBe(
      "https://connect.squareupsandbox.com/v2/catalog/batch-retrieve",
    );
    expect(JSON.parse(String(fetchSpy.mock.calls[1][1]?.body))).toEqual({
      object_ids: ["square-item-1", "square-item-2"],
      include_related_objects: false,
      include_deleted_objects: true,
    });
    expect(fetchSpy.mock.calls[2][0]).toBe(
      "https://connect.squareupsandbox.com/v2/inventory/counts/batch-retrieve",
    );
    expect(JSON.parse(String(fetchSpy.mock.calls[3][1]?.body))).toMatchObject({
      mgmt_no: "T0111",
      title: "更新商品",
      price: 5100,
      description: "一括更新した説明",
      square_variation_id: "square-variation-1",
      square_version: 111,
      square_deleted_at: null,
    });
    expect(JSON.parse(String(fetchSpy.mock.calls[4][1]?.body))).toMatchObject({
      square_version: 222,
      deleted_at: expect.any(String),
    });
    expect(JSON.parse(String(fetchSpy.mock.calls[4][1]?.body)).square_deleted_at).toEqual(expect.any(String));
  });

  it("automatically archives an item when Square inventory reaches zero", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(squareResponse([{
        square_object_id: "square-item-1",
        square_variation_id: "square-variation-1",
        mgmt_no: "T0001",
        title: "売切商品",
        price: 1000,
        inventory_count: 1,
        description: null,
        square_deleted_at: null,
      }]))
      .mockResolvedValueOnce(squareResponse({
        objects: [{
          type: "ITEM",
          id: "square-item-1",
          version: 333,
          item_data: {
            name: "売切商品 T0001",
            variations: [{
              type: "ITEM_VARIATION",
              id: "square-variation-1",
              item_variation_data: {
                sku: "T0001",
                price_money: { amount: 1000, currency: "JPY" },
              },
            }],
          },
        }],
      }))
      .mockResolvedValueOnce(squareResponse({
        counts: [{
          catalog_object_id: "square-variation-1",
          location_id: "square-location-1",
          state: "IN_STOCK",
          quantity: "0",
        }],
      }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));

    const response = await app.request(
      "/api/items/sync-active-from-square",
      { method: "POST" },
      env,
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      targeted: 1,
      changed: 1,
      deleted: 0,
      soldOut: 1,
      archived: 1,
      missing: 0,
    });
    expect(fetchSpy).toHaveBeenCalledTimes(4);
    expect(JSON.parse(String(fetchSpy.mock.calls[3][1]?.body))).toMatchObject({
      inventory_count: 0,
      square_deleted_at: null,
      deleted_at: expect.any(String),
    });
  });

  it("does not contact Square when there are no active registered items", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(squareResponse([]));

    const response = await app.request(
      "/api/items/sync-active-from-square",
      { method: "POST" },
      env,
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      targeted: 0,
      changed: 0,
      unchanged: 0,
      deleted: 0,
      soldOut: 0,
      archived: 0,
      missing: 0,
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("reports no changes when the Square values match Supabase", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(squareResponse([{
        square_object_id: "square-item-1",
        square_variation_id: "square-variation-1",
        mgmt_no: "T0111",
        title: "更新商品",
        price: 5100,
        inventory_count: 1,
        description: "同じ説明",
        square_deleted_at: null,
      }]))
      .mockResolvedValueOnce(squareResponse({
        objects: [{
          type: "ITEM",
          id: "square-item-1",
          version: 333,
          item_data: {
            name: "更新商品 T0111",
            description: "同じ説明",
            variations: [{
              type: "ITEM_VARIATION",
              id: "square-variation-1",
              item_variation_data: {
                sku: "T0111",
                price_money: { amount: 5100, currency: "JPY" },
              },
            }],
          },
        }],
      }))
      .mockResolvedValueOnce(squareResponse({
        counts: [{
          catalog_object_id: "square-variation-1",
          location_id: "square-location-1",
          state: "IN_STOCK",
          quantity: "1",
        }],
      }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));

    const response = await app.request(
      "/api/items/sync-active-from-square",
      { method: "POST" },
      env,
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      targeted: 1,
      changed: 0,
      unchanged: 1,
      deleted: 0,
      soldOut: 0,
      archived: 0,
      missing: 0,
    });
    expect(fetchSpy).toHaveBeenCalledTimes(4);
    expect(JSON.parse(String(fetchSpy.mock.calls[3][1]?.body))).toMatchObject({
      square_synced_at: expect.any(String),
      square_version: 333,
    });
    expect(JSON.parse(String(fetchSpy.mock.calls[3][1]?.body))).not.toHaveProperty("updated_at");
    expect(JSON.parse(String(fetchSpy.mock.calls[3][1]?.body))).not.toHaveProperty("deleted_at");
  });
});

describe("POST /api/items/:id/archive", () => {
  it("retrieves the full Square item, sets is_archived, and preserves every other field", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(squareResponse([{
        item_id: "item-1",
        square_object_id: "square-item-1",
      }]))
      .mockResolvedValueOnce(squareResponse({
        object: {
          type: "ITEM",
          id: "square-item-1",
          version: 77,
          present_at_all_locations: true,
          item_data: {
            name: "アーカイブ対象商品 T0001",
            description: "説明文",
            abbreviation: "ARC",
            categories: [{ id: "square-category-tops" }],
            reporting_category: { id: "square-category-tops" },
            image_ids: ["square-image-1"],
            variations: [{
              type: "ITEM_VARIATION",
              id: "square-variation-1",
              version: 77,
              item_variation_data: {
                item_id: "square-item-1",
                name: "通常",
                sku: "T0001",
                pricing_type: "FIXED_PRICING",
                price_money: { amount: 2500, currency: "JPY" },
                track_inventory: true,
              },
            }],
          },
        },
      }))
      .mockResolvedValueOnce(squareResponse({ catalog_object: { id: "square-item-1" } }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));

    const response = await app.request(
      "/api/items/item-1/archive",
      { method: "POST" },
      env,
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      archivedAt: expect.any(String),
      squareArchived: true,
      squareDeleted: false,
    });
    expect(fetchSpy.mock.calls[1][0]).toBe(
      "https://connect.squareupsandbox.com/v2/catalog/object/square-item-1?include_related_objects=true",
    );
    const upsertBody = JSON.parse(String(fetchSpy.mock.calls[2][1]?.body));
    expect(upsertBody.object).toMatchObject({
      id: "square-item-1",
      version: 77,
      present_at_all_locations: true,
      item_data: {
        name: "アーカイブ対象商品 T0001",
        description: "説明文",
        abbreviation: "ARC",
        is_archived: true,
        categories: [{ id: "square-category-tops" }],
        reporting_category: { id: "square-category-tops" },
        image_ids: ["square-image-1"],
        variations: [{
          id: "square-variation-1",
          item_variation_data: { sku: "T0001", price_money: { amount: 2500, currency: "JPY" } },
        }],
      },
    });
    expect(upsertBody.idempotency_key).toEqual(expect.any(String));
    const patchBody = JSON.parse(String(fetchSpy.mock.calls[3][1]?.body));
    expect(patchBody).toMatchObject({ deleted_at: expect.any(String), updated_at: expect.any(String) });
    expect(patchBody).not.toHaveProperty("square_deleted_at");
    expect(patchBody).not.toHaveProperty("square_synced_at");
    expect(r2Delete).not.toHaveBeenCalled();
  });

  it("archives without contacting Square when the item is not registered", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(squareResponse([{
        item_id: "item-2",
        square_object_id: null,
      }]))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));

    const response = await app.request(
      "/api/items/item-2/archive",
      { method: "POST" },
      env,
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ squareArchived: false, squareDeleted: false });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(r2Delete).not.toHaveBeenCalled();
  });

  it("treats an item already archived in Square as an idempotent success without an extra upsert", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(squareResponse([{
        item_id: "item-3",
        square_object_id: "square-item-3",
      }]))
      .mockResolvedValueOnce(squareResponse({
        object: {
          type: "ITEM",
          id: "square-item-3",
          version: 12,
          item_data: { name: "既にアーカイブ済み", is_archived: true, variations: [] },
        },
      }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));

    const response = await app.request(
      "/api/items/item-3/archive",
      { method: "POST" },
      env,
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ squareArchived: true });
    // 既にis_archived: trueのため、Upsertを送らずSupabase更新へ進む。
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });

  it("does not archive locally when the Square archive fails", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(squareResponse([{
        item_id: "item-4",
        square_object_id: "square-item-4",
      }]))
      .mockResolvedValueOnce(squareResponse({
        object: {
          type: "ITEM",
          id: "square-item-4",
          version: 5,
          item_data: { name: "アーカイブ失敗商品", variations: [] },
        },
      }))
      .mockResolvedValueOnce(squareResponse({
        errors: [{ code: "UNAUTHORIZED", detail: "invalid token" }],
      }, 401));

    const response = await app.request(
      "/api/items/item-4/archive",
      { method: "POST" },
      env,
    );

    expect(response.status).toBe(502);
    // Squareのアーカイブに失敗した場合はSupabaseへのPATCHを送らない。
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });
});

describe("DELETE /api/items/:id/square", () => {
  it("deletes a registered item from Square and archives it in Supabase", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(squareResponse([{
        item_id: "item-1",
        square_object_id: "square-item-1",
      }]))
      .mockResolvedValueOnce(squareResponse({ deleted_object_ids: ["square-item-1"] }))
      .mockResolvedValueOnce(squareResponse([{
        item_photo_id: "photo-1",
        item_id: "item-1",
        role: "main",
        storage_path: "items/item-1/photo-1.jpg",
        square_image_id: "square-image-1",
        width: null,
        height: null,
        sort: 0,
        pending_delete_at: null,
        deleted_at: null,
      }]))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));

    const response = await app.request(
      "/api/items/item-1/square",
      { method: "DELETE" },
      env,
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      squareDeleted: true,
      archivedAt: expect.any(String),
      photosDeleted: 1,
    });
    expect(fetchSpy.mock.calls[0][0]).toBe(
      "https://project.supabase.co/rest/v1/items?item_id=eq.item-1&deleted_at=is.null&select=item_id,square_object_id&limit=1",
    );
    expect(fetchSpy.mock.calls[1][0]).toBe(
      "https://connect.squareupsandbox.com/v2/catalog/object/square-item-1",
    );
    expect(fetchSpy.mock.calls[1][1]?.method).toBe("DELETE");
    expect(r2Delete).toHaveBeenCalledWith("items/item-1/photo-1.jpg");
    expect(fetchSpy.mock.calls[3][0]).toContain("/rest/v1/item_photos?");
    expect(JSON.parse(String(fetchSpy.mock.calls[4][1]?.body))).toMatchObject({
      deleted_at: expect.any(String),
      updated_at: expect.any(String),
      square_deleted_at: expect.any(String),
      square_synced_at: expect.any(String),
    });
  });

  it("archives an unregistered item without contacting Square", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(squareResponse([{
        item_id: "item-1",
        square_object_id: null,
      }]))
      .mockResolvedValueOnce(squareResponse([]))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));

    const response = await app.request(
      "/api/items/item-1/square",
      { method: "DELETE" },
      env,
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ squareDeleted: false });
    expect(fetchSpy).toHaveBeenCalledTimes(3);
    expect(fetchSpy.mock.calls[2][0]).toContain("/rest/v1/items?item_id=eq.item-1");
    const patchBody = JSON.parse(String(fetchSpy.mock.calls[2][1]?.body));
    expect(patchBody).not.toHaveProperty("square_deleted_at");
    expect(patchBody).not.toHaveProperty("square_synced_at");
  });

  it("treats an item already missing from Square as deleted and archives it", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(squareResponse([{
        item_id: "item-1",
        square_object_id: "missing-square-item",
      }]))
      .mockResolvedValueOnce(squareResponse({
        errors: [{ code: "NOT_FOUND", detail: "catalog object was not found" }],
      }, 404))
      .mockResolvedValueOnce(squareResponse([]))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));

    const response = await app.request(
      "/api/items/item-1/square",
      { method: "DELETE" },
      env,
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ squareDeleted: true });
    expect(fetchSpy).toHaveBeenCalledTimes(4);
    expect(JSON.parse(String(fetchSpy.mock.calls[3][1]?.body))).toMatchObject({
      deleted_at: expect.any(String),
      square_deleted_at: expect.any(String),
    });
  });

  it("does not archive locally when the Square deletion fails", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(squareResponse([{
        item_id: "item-1",
        square_object_id: "square-item-1",
      }]))
      .mockResolvedValueOnce(squareResponse({
        errors: [{ code: "UNAUTHORIZED", detail: "invalid token" }],
      }, 401));

    const response = await app.request(
      "/api/items/item-1/square",
      { method: "DELETE" },
      env,
    );

    expect(response.status).toBe(502);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });
});

describe("PATCH /api/items/:id/square", () => {
  it("retrieves the latest object and preserves Square-only fields when updating", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        squareResponse({
          object: {
            type: "ITEM",
            id: "square-item-1",
            version: 123,
            present_at_all_locations: true,
            item_data: {
              name: "旧商品名 T0001",
              abbreviation: "OLD",
              product_type: "REGULAR",
              variations: [
                {
                  type: "ITEM_VARIATION",
                  id: "square-variation-1",
                  version: 123,
                  present_at_all_locations: true,
                  item_variation_data: {
                    item_id: "square-item-1",
                    name: "通常",
                    sku: "T0001",
                    pricing_type: "FIXED_PRICING",
                    price_money: { amount: 2000, currency: "JPY" },
                    stockable: true,
                  },
                },
              ],
            },
          },
        }),
      )
      .mockResolvedValueOnce(squareResponse({ catalog_object: { id: "square-item-1" } }))
      .mockResolvedValueOnce(squareResponse({ counts: [] }));

    const response = await app.request(
      "/api/items/item-1/square",
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          squareObjectId: "square-item-1",
          mgmtNo: "T0002",
          title: "更新商品",
          price: 3500,
          inventoryCount: 3,
          categoryId: "square-category-chino",
          reportingCategoryId: "square-category-pants",
          description: "更新説明",
        }),
      },
      env,
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      squareObjectId: "square-item-1",
      squareVariationId: "square-variation-1",
    });
    expect(fetchSpy.mock.calls[0][0]).toBe(
      "https://connect.squareupsandbox.com/v2/catalog/object/square-item-1?include_related_objects=true",
    );
    const [, upsertInit] = fetchSpy.mock.calls[1];
    expect(JSON.parse(String(upsertInit?.body))).toMatchObject({
      object: {
        id: "square-item-1",
        version: 123,
        item_data: {
          name: "更新商品",
          description: "更新説明",
          abbreviation: "OLD",
          categories: [{ id: "square-category-chino" }],
          reporting_category: { id: "square-category-pants" },
          variations: [
            {
              id: "square-variation-1",
              item_variation_data: {
                name: "通常",
                sku: "T0002",
                track_inventory: true,
                price_money: { amount: 3500, currency: "JPY" },
                stockable: true,
              },
            },
          ],
        },
      },
    });
    expect(fetchSpy.mock.calls[2][0]).toBe(
      "https://connect.squareupsandbox.com/v2/inventory/changes/batch-create",
    );
    expect(JSON.parse(String(fetchSpy.mock.calls[2][1]?.body))).toMatchObject({
      changes: [{
        physical_count: {
          catalog_object_id: "square-variation-1",
          location_id: "square-location-1",
          quantity: "3",
        },
      }],
    });
  });
});

describe("POST /api/webhooks/square", () => {
  it("rejects an invalid signature without accessing Square or Supabase", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const response = await app.request(
      "/api/webhooks/square",
      {
        method: "POST",
        headers: { "x-square-hmacsha256-signature": "invalid" },
        body: "{}",
      },
      env,
    );
    expect(response.status).toBe(403);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("responds immediately and updates only a system-managed Square item in the background", async () => {
    const body = JSON.stringify({
      merchant_id: "merchant-1",
      type: "catalog.version.updated",
      event_id: "event-1",
      data: { object: { catalog_version: { updated_at: "2026-07-20T01:00:00Z" } } },
    });
    const signature = await squareWebhookSignature(body);
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(squareResponse([{
        square_object_id: "square-item-1",
        square_variation_id: "square-variation-1",
        mgmt_no: "T0001",
        title: "更新前の商品",
        price: 3000,
        inventory_count: 1,
        description: "更新前の説明",
        square_category_id: null,
        square_deleted_at: null,
      }]))
      .mockResolvedValueOnce(
        squareResponse({
          objects: [
            {
              type: "ITEM",
              id: "square-item-1",
              version: 456,
              item_data: {
                name: "Squareで更新 T0099",
                description: "Square側の説明",
                variations: [
                  {
                    type: "ITEM_VARIATION",
                    id: "square-variation-1",
                    item_variation_data: {
                      sku: "T0099",
                      price_money: { amount: 4200, currency: "JPY" },
                    },
                  },
                ],
              },
            },
          ],
        }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(null, { status: 201 }))
      .mockResolvedValueOnce(new Response(null, { status: 201 }));
    const background = backgroundExecutionContext();

    const response = await app.request(
      "/api/webhooks/square",
      {
        method: "POST",
        headers: { "x-square-hmacsha256-signature": signature },
        body,
      },
      env,
      background.executionCtx,
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, accepted: true });
    await background.drain();
    expect(fetchSpy.mock.calls[1][0]).toBe("https://connect.squareupsandbox.com/v2/catalog/batch-retrieve");
    expect(JSON.parse(String(fetchSpy.mock.calls[1][1]?.body))).toMatchObject({
      object_ids: ["square-item-1"],
      include_deleted_objects: true,
      include_related_objects: false,
    });
    expect(fetchSpy.mock.calls[2][0]).toBe(
      "https://project.supabase.co/rest/v1/items?square_object_id=eq.square-item-1",
    );
    expect(JSON.parse(String(fetchSpy.mock.calls[2][1]?.body))).toMatchObject({
      mgmt_no: "T0099",
      title: "Squareで更新",
      price: 4200,
      description: "Square側の説明",
      square_variation_id: "square-variation-1",
      square_version: 456,
      square_deleted_at: null,
    });
  });

  it("automatically archives a catalog item deleted in Square", async () => {
    const body = JSON.stringify({
      merchant_id: "merchant-1",
      type: "catalog.version.updated",
      event_id: "event-deleted-1",
      data: { object: { catalog_version: { updated_at: "2026-07-20T02:00:00Z" } } },
    });
    const signature = await squareWebhookSignature(body);
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(squareResponse([{
        square_object_id: "square-item-deleted",
        square_variation_id: "square-variation-deleted",
        mgmt_no: "T0200",
        title: "Square削除商品",
        price: 5200,
        inventory_count: 1,
        description: null,
        square_category_id: null,
        square_deleted_at: null,
      }]))
      .mockResolvedValueOnce(squareResponse({
        objects: [{
          type: "ITEM",
          id: "square-item-deleted",
          version: 789,
          is_deleted: true,
        }],
      }))
      .mockResolvedValueOnce(squareResponse([{ item_id: "item-deleted" }]))
      .mockResolvedValueOnce(squareResponse([{
        item_photo_id: "photo-deleted",
        item_id: "item-deleted",
        role: "main",
        storage_path: "items/item-deleted/photo-deleted.jpg",
        square_image_id: "square-image-deleted",
        width: null,
        height: null,
        sort: 0,
        pending_delete_at: null,
        deleted_at: null,
      }]))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(null, { status: 201 }))
      .mockResolvedValueOnce(new Response(null, { status: 201 }));
    const background = backgroundExecutionContext();

    const response = await app.request(
      "/api/webhooks/square",
      {
        method: "POST",
        headers: { "x-square-hmacsha256-signature": signature },
        body,
      },
      env,
      background.executionCtx,
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, accepted: true });
    await background.drain();
    expect(r2Delete).toHaveBeenCalledWith("items/item-deleted/photo-deleted.jpg");
    expect(JSON.parse(String(fetchSpy.mock.calls[5][1]?.body))).toMatchObject({
      square_version: 789,
      square_deleted_at: "2026-07-20T02:00:00Z",
      deleted_at: expect.any(String),
      updated_at: expect.any(String),
    });
  });

  it("automatically archives an item archived directly in Square via catalog.version.updated", async () => {
    const body = JSON.stringify({
      merchant_id: "merchant-1",
      type: "catalog.version.updated",
      event_id: "event-archived-1",
      data: { object: { catalog_version: { updated_at: "2026-07-20T03:00:00Z" } } },
    });
    const signature = await squareWebhookSignature(body);
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(squareResponse([{
        square_object_id: "square-item-archived",
        square_variation_id: "square-variation-archived",
        mgmt_no: "T0300",
        title: "Square直接アーカイブ商品",
        price: 6000,
        inventory_count: 1,
        description: null,
        square_category_id: null,
        square_deleted_at: null,
      }]))
      .mockResolvedValueOnce(squareResponse({
        objects: [{
          type: "ITEM",
          id: "square-item-archived",
          version: 999,
          item_data: {
            name: "Square直接アーカイブ商品 T0300",
            is_archived: true,
            variations: [{
              type: "ITEM_VARIATION",
              id: "square-variation-archived",
              item_variation_data: { sku: "T0300", price_money: { amount: 6000, currency: "JPY" } },
            }],
          },
        }],
      }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(null, { status: 201 }))
      .mockResolvedValueOnce(new Response(null, { status: 201 }));
    const background = backgroundExecutionContext();

    const response = await app.request(
      "/api/webhooks/square",
      {
        method: "POST",
        headers: { "x-square-hmacsha256-signature": signature },
        body,
      },
      env,
      background.executionCtx,
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, accepted: true });
    await background.drain();
    // Square側の直接アーカイブでは、システム側のアーカイブだけを行いR2画像は削除しない。
    expect(r2Delete).not.toHaveBeenCalled();
    expect(JSON.parse(String(fetchSpy.mock.calls[2][1]?.body))).toMatchObject({
      square_version: 999,
      square_deleted_at: null,
      deleted_at: expect.any(String),
    });
  });

  it("automatically archives only the sold-out variation from an inventory webhook", async () => {
    const body = JSON.stringify({
      merchant_id: "merchant-1",
      type: "inventory.count.updated",
      event_id: "event-inventory-1",
      data: {
        object: {
          inventory_counts: [
            {
              catalog_object_id: "square-variation-sold-out",
              catalog_object_type: "ITEM_VARIATION",
              location_id: "square-location-1",
              quantity: "0",
              state: "IN_STOCK",
            },
            {
              catalog_object_id: "variation-at-another-location",
              catalog_object_type: "ITEM_VARIATION",
              location_id: "another-location",
              quantity: "0",
              state: "IN_STOCK",
            },
          ],
        },
      },
    });
    const signature = await squareWebhookSignature(body);
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(squareResponse({
        counts: [{
          catalog_object_id: "square-variation-sold-out",
          location_id: "square-location-1",
          quantity: "0",
          state: "IN_STOCK",
        }],
      }))
      .mockResolvedValueOnce(squareResponse([{
        item_id: "item-sold-out",
        square_object_id: "square-item-sold-out",
        square_variation_id: "square-variation-sold-out",
      }]))
      .mockResolvedValueOnce(squareResponse({
        object: {
          type: "ITEM",
          id: "square-item-sold-out",
          version: 55,
          item_data: {
            name: "売切商品 T0001",
            variations: [{
              type: "ITEM_VARIATION",
              id: "square-variation-sold-out",
              item_variation_data: { sku: "T0001" },
            }],
          },
        },
      }))
      .mockResolvedValueOnce(squareResponse({ catalog_object: { id: "square-item-sold-out" } }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(null, { status: 201 }));

    const response = await app.request(
      "/api/webhooks/square",
      {
        method: "POST",
        headers: { "x-square-hmacsha256-signature": signature },
        body,
      },
      env,
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, syncedItems: 1, archived: 1 });
    expect(fetchSpy.mock.calls[0][0]).toBe(
      "https://connect.squareupsandbox.com/v2/inventory/counts/batch-retrieve",
    );
    expect(JSON.parse(String(fetchSpy.mock.calls[0][1]?.body))).toEqual({
      catalog_object_ids: ["square-variation-sold-out"],
      location_ids: ["square-location-1"],
      states: ["IN_STOCK"],
    });
    expect(String(fetchSpy.mock.calls[1][0])).toContain(
      "/rest/v1/items?square_variation_id=in.(square-variation-sold-out)",
    );
    expect(fetchSpy.mock.calls[2][0]).toBe(
      "https://connect.squareupsandbox.com/v2/catalog/object/square-item-sold-out?include_related_objects=true",
    );
    const upsertBody = JSON.parse(String(fetchSpy.mock.calls[3][1]?.body));
    expect(upsertBody.object).toMatchObject({
      id: "square-item-sold-out",
      version: 55,
      item_data: {
        name: "売切商品 T0001",
        is_archived: true,
        variations: [{ id: "square-variation-sold-out", item_variation_data: { sku: "T0001" } }],
      },
    });
    expect(fetchSpy.mock.calls[4][0]).toBe(
      "https://project.supabase.co/rest/v1/items?square_variation_id=eq.square-variation-sold-out&deleted_at=is.null",
    );
    expect(JSON.parse(String(fetchSpy.mock.calls[4][1]?.body))).toMatchObject({
      inventory_count: 0,
      deleted_at: expect.any(String),
      square_synced_at: expect.any(String),
      updated_at: expect.any(String),
    });
  });

  it("does not archive locally and returns a non-200 status when the Square archive fails", async () => {
    const body = JSON.stringify({
      merchant_id: "merchant-1",
      type: "inventory.count.updated",
      event_id: "event-inventory-square-fail",
      data: {
        object: {
          inventory_counts: [{
            catalog_object_id: "square-variation-fail",
            catalog_object_type: "ITEM_VARIATION",
            location_id: "square-location-1",
            quantity: "0",
            state: "IN_STOCK",
          }],
        },
      },
    });
    const signature = await squareWebhookSignature(body);
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(squareResponse({
        counts: [{
          catalog_object_id: "square-variation-fail",
          location_id: "square-location-1",
          quantity: "0",
          state: "IN_STOCK",
        }],
      }))
      .mockResolvedValueOnce(squareResponse([{
        item_id: "item-fail",
        square_object_id: "square-item-fail",
        square_variation_id: "square-variation-fail",
      }]))
      .mockResolvedValueOnce(squareResponse({
        errors: [{ code: "UNAUTHORIZED", detail: "invalid token" }],
      }, 401));

    const response = await app.request(
      "/api/webhooks/square",
      {
        method: "POST",
        headers: { "x-square-hmacsha256-signature": signature },
        body,
      },
      env,
    );

    expect(response.status).toBe(500);
    // Squareのアーカイブに失敗した場合はSupabaseへのPATCHを送らない（3回のSquare/Supabase呼び出しで終了する）。
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });

  it("treats an already-archived Square item as idempotent when retried", async () => {
    const body = JSON.stringify({
      merchant_id: "merchant-1",
      type: "inventory.count.updated",
      event_id: "event-inventory-retry",
      data: {
        object: {
          inventory_counts: [{
            catalog_object_id: "square-variation-retry",
            catalog_object_type: "ITEM_VARIATION",
            location_id: "square-location-1",
            quantity: "0",
            state: "IN_STOCK",
          }],
        },
      },
    });
    const signature = await squareWebhookSignature(body);
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(squareResponse({
        counts: [{
          catalog_object_id: "square-variation-retry",
          location_id: "square-location-1",
          quantity: "0",
          state: "IN_STOCK",
        }],
      }))
      .mockResolvedValueOnce(squareResponse([{
        item_id: "item-retry",
        square_object_id: "square-item-retry",
        square_variation_id: "square-variation-retry",
      }]))
      .mockResolvedValueOnce(squareResponse({
        object: {
          type: "ITEM",
          id: "square-item-retry",
          version: 9,
          item_data: { name: "再送商品 T0009", is_archived: true, variations: [] },
        },
      }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(null, { status: 201 }));

    const response = await app.request(
      "/api/webhooks/square",
      {
        method: "POST",
        headers: { "x-square-hmacsha256-signature": signature },
        body,
      },
      env,
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, syncedItems: 1, archived: 1 });
    // 既にis_archived: trueのため、Upsertを送らずSupabase更新へ進む（合計5回で完了する）。
    expect(fetchSpy).toHaveBeenCalledTimes(5);
  });

  it("updates inventory without restoring an already archived item", async () => {
    const body = JSON.stringify({
      merchant_id: "merchant-1",
      type: "inventory.count.updated",
      event_id: "event-inventory-restocked",
      data: {
        object: {
          inventory_counts: [{
            catalog_object_id: "square-variation-restocked",
            catalog_object_type: "ITEM_VARIATION",
            location_id: "square-location-1",
            quantity: "2",
            state: "IN_STOCK",
          }],
        },
      },
    });
    const signature = await squareWebhookSignature(body);
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(squareResponse({
        counts: [{
          catalog_object_id: "square-variation-restocked",
          location_id: "square-location-1",
          quantity: "2",
          state: "IN_STOCK",
        }],
      }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(null, { status: 201 }));

    const response = await app.request(
      "/api/webhooks/square",
      {
        method: "POST",
        headers: { "x-square-hmacsha256-signature": signature },
        body,
      },
      env,
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, syncedItems: 1, archived: 0 });
    expect(String(fetchSpy.mock.calls[1][0])).toContain("&deleted_at=is.null");
    expect(JSON.parse(String(fetchSpy.mock.calls[1][1]?.body))).not.toHaveProperty("deleted_at");
  });
});

describe("GET /api/square/categories", () => {
  it("follows pagination and resolves parent category names", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        squareResponse({
          objects: [
            { id: "cat-parent", category_data: { name: "Tシャツ" } },
            { id: "cat-child", category_data: { name: "アニメTシャツ", parent_category: { id: "cat-parent" } } },
          ],
          cursor: "page-2",
        }),
      )
      .mockResolvedValueOnce(
        squareResponse({
          objects: [{ id: "cat-other", category_data: { name: "バンドT" } }],
        }),
      );

    const response = await app.request("/api/square/categories", { method: "GET" }, env);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      categories: [
        { id: "cat-parent", name: "Tシャツ", parentId: null, parentName: null },
        { id: "cat-child", name: "アニメTシャツ", parentId: "cat-parent", parentName: "Tシャツ" },
        { id: "cat-other", name: "バンドT", parentId: null, parentName: null },
      ],
    });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(fetchSpy.mock.calls[0][0]).toBe(
      "https://connect.squareupsandbox.com/v2/catalog/list?types=CATEGORY",
    );
    expect(fetchSpy.mock.calls[1][0]).toBe(
      "https://connect.squareupsandbox.com/v2/catalog/list?types=CATEGORY&cursor=page-2",
    );
  });

  it("does not expose Square error details to the browser", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      squareResponse({ errors: [{ category: "AUTHENTICATION_ERROR", detail: "secret detail" }] }, 401),
    );

    const response = await app.request("/api/square/categories", { method: "GET" }, env);

    expect(response.status).toBe(502);
    expect(await response.text()).not.toContain("secret detail");
  });
});
