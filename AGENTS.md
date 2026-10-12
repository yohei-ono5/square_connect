# AGENTS.md

This file provides guidance to coding agents (Codex, Cursor, Claude Code, and similar) when working with code in this repository. It is the single source of truth; CLAUDE.md only points here.

## What this is

A staff-facing web app for an apparel resale shop (Rosso&Nero) that streamlines photographing, measuring, and
registering secondhand clothing items, then pushes them to Square (POS/catalog) as the system of record for
inventory and sales. Full business-rule detail (much more than belongs here) lives in [README.md](README.md);
treat README.md as the source of truth for exact UI copy, field-by-field behavior, and error codes — this file
is oriented at *how the system is built* and *the traps a change can fall into*, not a restatement of every rule.
[square_connect_architecture.md](square_connect_architecture.md) holds the design rationale, data model, Square API
mapping, the archive/delete state table (§06.7), the roadmap, and the list of not-yet-implemented items (end of §06);
it was brought up to date on 2026-10-10. README.md stays the source of truth for exact behavior, and the code wins
if either doc drifts — update the docs in the same change when you alter documented behavior.

## Commands

```bash
pnpm install                 # from repo root; pnpm workspace (see pnpm-workspace.yaml)

pnpm dev:web                 # apps/web via Vite, http://localhost:5173
pnpm dev:worker              # apps/worker via `wrangler dev`, http://localhost:8787

pnpm build                   # pnpm -r build   (currently only apps/web has a build script)
pnpm typecheck               # pnpm -r typecheck (tsc --noEmit in every package)
pnpm test                    # pnpm -r test    (vitest run in worker, web, and packages/measure)
```

Run a single package's checks with `--filter`, and a single test file/case with vitest's own flags:

```bash
pnpm --filter @square-connect/worker test              # apps/worker/src/index.test.ts (one big Hono test file)
pnpm --filter @square-connect/web test -- -t "archives" # name-filter within web's test files
pnpm --filter @square-connect/web typecheck
```

Package names: `@square-connect/web`, `@square-connect/worker`, `@square-connect/shared`, `@square-connect/measure`.

Local env files (gitignored, copy from the committed `.example`s): `apps/web/.env` (Vite also reads `.env.local`;
the existing one only sets an unused `VITE_UI_PREVIEW_MODE`) and `apps/worker/.dev.vars`.
Without real Supabase/Square credentials in these, the web app cannot load any data (no mock/offline mode exists),
so UI changes in this environment are normally verified by typecheck + `apps/worker/src/index.test.ts` (which
mocks `fetch`) rather than by driving a browser — say so explicitly rather than claiming a change was seen working.

One-time setup for a fresh Cloudflare account: `cd apps/worker && npx wrangler r2 bucket create square-connect-images`,
then apply `supabase/migrations/*.sql` in numeric order, then set Worker secrets/vars (the required names are
listed in README.md under 「Square双方向同期」 → 利用前に; secrets via `wrangler secret put`/dashboard only).

## Monorepo layout

```
apps/web      Vite + React 19 + react-router (HashRouter) SPA — talks to Supabase directly for plain CRUD,
              and to apps/worker for anything that touches Square or R2.
apps/worker   Cloudflare Worker (Hono). Holds every secret (Square token, Supabase secret key, webhook
              signing key) and the R2 binding. This is the only thing allowed to call Square or write R2.
packages/shared   zod schemas + shared TS types (Item, etc.) used by both apps.
packages/measure  Auto-measurement math ported from docs/mvp_prototype.html.
supabase/migrations  Numbered, hand-written SQL migrations — apply in order, no migration tool/ORM.
```

`apps/web/src`: `pages/` (route components: `ItemListPage`, `ArchivedItemListPage`, `QuickRegisterPage`,
`ItemDetailPage`), `store/ItemsContext.tsx` (the one React context; all pages read/write items through it),
`lib/itemRepository.ts` (all Supabase queries and most Worker `fetch`es live here, but not all: register-to-square
in `QuickRegisterPage`/`ItemDetailPage`, `PATCH /api/items/:id/square` in `ItemDetailPage`, and
`/api/square/categories` in `ItemsContext` are still inline — grep `WORKER_BASE_URL` instead of assuming),
`lib/appError.ts` (typed error → Japanese message + stable `ERR-*` code),
`lib/backgroundRemoval*.ts` (+ `.worker.ts` Web Workers) for the client-side ONNX background-removal feature.

## The two-sided trust boundary

This is the architectural fact that most changes need to respect: **the browser holds a Supabase Publishable
key and can read/write `stores`/`items`/`item_photos` directly** (no auth — see README's "現在のアクセス方式"),
but **it never sees a Square token, a Supabase secret key, or an R2 credential**. Anything that must call Square
or R2 has to be a new/existing route in `apps/worker/src/index.ts`, which the frontend calls via
`WORKER_BASE_URL` (`apps/web/src/lib/config.ts`). `square_sync_state` and `square_webhook_events` are not
exposed to `anon` at all (see `supabase/migrations/0001_init.sql`) — only the Worker (Supabase secret key)
touches them. When adding a feature that "just needs to update Square," the instinct should be a new Worker
endpoint, not a direct Supabase write from the page — this is exactly the mistake the archive feature had to be
migrated away from (manual archive used to write `deleted_at` straight from the browser; it now goes through
`POST /api/items/:id/archive` so the Square token stays server-side).

## Square Catalog quirk: Upsert replaces the whole object

`apps/worker/src/square.ts` talks to Square's Catalog API at a pinned `Square-Version` (`SQUARE_API_VERSION`
constant). `UpsertCatalogObject` is *not* a partial patch — sending an object with a real `id` + `version`
replaces the entire item. Every function that mutates a catalog item (`updateItemInSquare`, `archiveSquareItem`,
`registerItemInSquare`) therefore follows the same retrieve → shallow-merge the one field being changed → upsert
pattern, and preserves the returned `version` for optimistic concurrency. Follow this pattern for any new
Square-mutating function; don't hand-build a partial object.

## Archive vs. delete: three related but distinct state machines

This is the area most likely to be gotten wrong by inference from field names alone, so read this before
touching it:

- **`items.deleted_at`** — the system-side archive timestamp. Set by manual archive, sold-out auto-archive, or
  detecting Square-side archive/deletion. An archived item never has its Square catalog object or R2 photos
  removed (unless it was a *delete*, see below).
- **`items.square_deleted_at`** — set only when the Square catalog object itself was deleted (via the app's
  "商品を削除" or by detecting deletion from Square directly). This is the only path that also deletes R2 photos
  (`deleteStoredItemPhotos` in `apps/worker/src/index.ts`) and calls `deleteCatalogItem`.
- **Square's own `item_data.is_archived`** — Square's official archive flag, set via `archiveSquareItem()`
  (retrieve-then-upsert, idempotent no-op if already `true`). Manual archive and sold-out auto-archive push this
  to Square *before* touching Supabase; if the Square call fails, Supabase is left untouched (and for the
  inventory webhook, a non-200 is returned so Square retries — the whole flow is written to be safe to replay).
  There is deliberately **no** `square_archived_at` column and **no** unarchive/restore path in either direction.

Concretely: archive ⇒ hide from the list, keep everything on Square/R2. Delete ⇒ remove from Square, delete R2
photos, still shows in the archive list. Don't let "archive" code call `deleteCatalogItem` or R2 delete, and
don't let "delete" code skip them.

## Webhooks

`POST /api/webhooks/square` (apps/worker/src/index.ts) handles two event types:
- `catalog.version.updated` — verifies signature, returns `200` *immediately*, and continues the actual sync in
  `c.executionCtx.waitUntil(...)` (Square has a short timeout and will spam retries otherwise). The handler
  never scans Square's full catalog; it batch-retrieves only the Square object IDs the system already tracks
  (`listActiveSquareItems`) and diffs them (`hasSquareSnapshotChanged`).
- `inventory.count.updated` — synchronous (must return non-200 on real failure so Square retries), batches
  Supabase/Square calls in chunks of 3 to avoid connection storms, and only archives an item on Square once its
  Square-side archive Upsert succeeds.

Both webhook types and the frontend's manual bulk-archive path share the "batch small groups, tolerate partial
failure, stay idempotent on retry" shape — keep new bulk operations consistent with it rather than firing
unbounded `Promise.all`.

## Testing conventions

`apps/worker/src/index.test.ts` is one large file that exercises the Hono app end-to-end per route by
`vi.spyOn(globalThis, "fetch")` and queuing `mockResolvedValueOnce(...)` responses in the exact order the code
under test will issue requests (Square calls first, then Supabase REST calls). When adding a Worker endpoint,
look at a neighboring `describe` block for the response-sequencing idiom before writing a new test — asserting
on `fetchSpy.mock.calls[N]` (URL, method, body) is the norm, not just the final response. `apps/web` has no
component/page tests; its tests are pure-function unit tests under `src/lib/*.test.ts`.

## Deployment

Cloudflare Workers Git integration auto-deploys on push to `main` (no GitHub Actions in this repo). `wrangler.toml`
has `keep_vars = true` so redeploys don't clobber dashboard-managed runtime vars/secrets — never move Square/
Supabase secrets into `wrangler.toml` or `.env`/`.dev.vars.example`; they're set via `wrangler secret put` or the
dashboard only. The static SPA (`apps/web/dist`, built by Vite) is served by the same Worker via `[assets]`.
`index.html` is served `Cache-Control: public, max-age=0, must-revalidate` — a plain reload after a deploy is
enough to pick up new code; if something looks stale, the far more common cause is a browser tab that's been
open since before the deploy (a SPA doesn't hot-swap already-loaded JS), not a caching bug.

## Known code leftovers (not bugs — don't build on them)

- `searchChangedSquareItems` and `getLastCatalogUpdatedAt` are never called; `square_sync_state` is written but never
  read; `square_webhook_events` is insert-only (no event-ID dedupe — replay safety comes from the operations
  themselves being idempotent).
- `POST /api/items/sync-active-from-square` + `refreshActiveItemsFromSquare` exist but no UI calls them (the list
  intentionally has no refresh-all button).
- `getArchiveReason()` (`lib/archivePresentation.ts`) only knows 売切 / Squareで削除済み / 手動アーカイブ, so an item
  archived directly in Square shows as 手動アーカイブ (or 売切 if its stock is 0).
- Not implemented (documented as planned): 30-day R2 cleanup for archived items, sync-error history / periodic
  reconciliation, unarchive/restore, Mercari/other-channel sync. See the end of §06 in the architecture doc.
