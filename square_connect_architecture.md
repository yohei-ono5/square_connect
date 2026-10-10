# square_connect — アーキテクチャ & ロードマップ

中古アパレル商品の採寸・撮影から商品登録までを効率化し、Square Catalogへ商品と画像を登録する。
**まずWebアプリ（画像アップロード型）で最速リリースし、ネイティブアプリ化は後続フェーズ**とする。1店舗マルチデバイスで始め、同じ背骨のままマルチテナント SaaS へ拡張する。

| 項目 | 決定 |
|---|---|
| アプリ（先行） | **Webアプリ**（画像アップロード型、複数端末のブラウザから利用） |
| アプリ（後続） | React Native（ストア審査等の手間があるため後回し） |
| 必須項目 | **管理番号（SKU）・商品名・金額・在庫数の4つ**（在庫数は既定値1） |
| 任意項目 | 対象・カテゴリ・サイズ・コンディション・採寸・写真。未入力のままSquare登録を進め、後から追記・編集可 |
| UIテーマ | 導入店舗の赤・黒に合わせ、アクセントカラーを **RGB(234, 51, 37) / `#EA3325`** に統一。主要ボタン等は赤地＋白文字 |
| 言語 | **TypeScript**（フロント・サーバー共通） |
| DB | **Supabase**（Postgres / Auth）。画像本体はCloudflare R2 |
| サーバー実行環境 | **Cloudflare Workers** — Square連携（商品・在庫・Webhook）・R2画像操作・SKU重複チェック等のAPIロジックを実行（メルカリ連携はPhase 4）。Squareトークンを秘匿 |
| 連携 | Square Catalog API／Inventory API（商品・画像・在庫の登録／更新、商品のアーカイブ／削除、商品情報の手動再取得）と、Webhook（`catalog.version.updated`・`inventory.count.updated`）によるSquare→システムの逆方向同期。SKU重複はAPI側で保証されないためアプリ側で事前チェック |
| 形態 | 1店舗 → SaaS |

> ステータス：**Phase 0 完了 / Phase 1 主要機能を実装済み・本番運用中**（Supabase商品保存、R2写真保存、Square商品・画像・在庫連携、Webhook同期、Square公式アーカイブ連携、商品削除、写真の端末内白抜きまで実装済み。未着手の予定は06章末尾を参照）
> 最終更新：2026-10-10

---

## 01. 検証済み（動く根拠）

Web プロトタイプ＝「動く仕様書」。中核パイプラインはヘッドレス実測で確認済み。このロジックはネイティブ移植を待たず、まず本番Webアプリにそのまま活かす。

| 要素 | 結果 | 本番での実装 |
|---|---|---|
| **ArUco マーカー検知** | 4点・ID 正解・中心誤差 **0.5px** | Webアプリ（ブラウザ）でまず実装。将来ネイティブへ移植 |
| **遠近補正（4点ホモグラフィ）** | 傾き画像で実寸復元・誤差 **1e-14** | 同一式をWebアプリに実装（移植不要） |
| **Tシャツ自動点配置** | 身幅 51.0 / 肩 44.9 / 袖 17.1 / 着丈 67.4（実寸 51 / 46 / 18 / 64） | 色分割＋輪郭プロファイルをWebアプリに実装 |
| **UX / 画面フロー** | 採寸 → 情報 → 説明文 → CSV まで一巡 | Webアプリとして本番化。RN移植は後続フェーズ |

> 2026-10-10注記：上表はWebプロトタイプでの検証結果。現行のWebアプリは専用マット・マーカーを使わないため、ArUco検知と遠近補正（ホモグラフィ）は**未移植**で、`packages/measure`は背景差分による簡易検出のみを実装している（06.6末尾を参照）。

---

## 02. 技術スタック（決定事項）

- **APP（先行） — Webアプリ**
  画像アップロード型。スマホの標準カメラで撮影 → Webフォームからアップロード。複数スタッフ・複数端末はブラウザで共通。
- **APP（後続） — React Native**
  ネイティブ化はストア審査等の手間を踏まえて後回し。Webアプリの画面フロー・ロジックをそのまま移植する前提。
- **MEASURE — ブラウザ内の簡易採寸（マーカー無しの背景差分）**
  現行Webアプリは専用マット・ArUcoマーカーを使わず、背景差分でシルエットを検出して採寸点を比例配置する（絶対値は目安）。Webプロトで実証したArUco＋ホモグラフィによる実寸補正は、専用マットを導入する場合の将来課題。**写真・採寸は任意項目**：未アップロードでも商品登録を進められ、後から追加・再計測できる。
- **DB — Supabase（Postgres）／画像 — Cloudflare R2**
  商品・店舗・写真メタデータはSupabaseへ、画像ファイル本体は非公開R2バケットへ保存する。現運用は小規模店舗で工程を増やさない方針のためSupabase Authを使わず、Publishable keyで店舗・商品・写真メタデータを読み書きする。利用者や公開範囲が増える場合にログインと店舗単位RLSを再検討する。
- **SERVER — Cloudflare Workers（TypeScript）**
  Square連携、Webhook受信、R2画像操作、SKU重複チェックなどのAPIロジックを実行する層（メルカリ連携はPhase 4）。Squareトークンをここに秘匿し端末には置かない。SupabaseへはREST/クライアントSDK経由でアクセス。
- **SQUARE — Cloudflare Workers 経由**
  Catalog APIで商品を作成・更新し、R2の写真をCatalogImageとして商品へ添付する。Squareの商品名には商品名だけを登録し、管理番号はバリエーションのSKUへ登録する。現状の作成処理は`present_at_all_locations: true`で、登録直後からSquareの全ロケーションで利用できる。Square Dashboardの商品初期設定ではオンラインチャネルを外し、新規商品をPOSレジだけで利用する。EC掲載対象の商品は登録後にSquare Dashboardでチャネルを追加する。**SKU（管理番号）はSquare API側で一意性が保証されないため、作成前にWorkerが`SearchCatalogObjects`で重複チェックする。** 商品のアーカイブはSquare公式の`item_data.is_archived`、削除はCatalog APIの削除で行う（違いは06.7を参照）。

---

## 03. アーキテクチャ層

端末（ブラウザ）はWebアプリを開き、Supabase で全端末が同じ下書きを共有。Square 送信・SKU重複チェックは Cloudflare Workers が代理。

```
┌────────────┐   ┌──────────────┐   ┌──────────────────────┐   ┌────────────────┐
│ 端末(ブラウザ)│⇄  │ Cloudflare    │⇄ │  Supabase             │   │  Square         │
│ 複数スタッフ  │   │ Workers(TS)   │   │  DB   = 共有下書き      │   │  Catalog API    │
│ 複数端末     │   │ Square/R2連携  │   │  写真メタデータ          │   │  商品・画像登録    │
│ (将来RNへ移行)│   │ 画像配信・削除  │   │  Auth = テスト中は未使用 │   │  商品更新         │
│             │   │ SKU重複チェック│⇄  │  R2 = 画像本体          │→ │  画像削除         │
└────────────┘   └──────────────┘   └──────────────────────┘   └────────────────┘
```

---

## 04. データモデル（Supabase スキーマ・草案）

最初から `store_id` でスコープ ＝ 1店舗でも将来のマルチテナントでも同じ形。
**必須項目は「管理番号（SKU）」「商品名」「金額」「在庫数」の4つ**。在庫数は既定値1とする。対象・カテゴリ・サイズ・コンディション・採寸・写真はすべて任意で、登録後にいつでも追記・編集できる。

```sql
-- 企業・店舗（小規模運用を前提に1テーブルで管理）
stores       (store_id, company_id, company_name, store_name, created_at, updated_at)

-- 商品の下書き本体
items        (item_id, store_id→stores.store_id, status['draft'|'confirmed'|'pushed'],
              mgmt_no NOT NULL（スタッフの手入力、SKUとして利用。UNIQUE(store_id, mgmt_no)で店舗内の重複を禁止。
                          数字のみの想定だが先頭ゼロ（例：01041）を保持するため型は文字列のまま、
                          入力欄はtype="text"＋inputMode="numeric"とし、0〜9以外の入力を拒否する）,
              title NOT NULL（商品名。Squareの商品名にはtitleだけを登録し、mgmt_noはSKUとして別項目へ登録する）,
              price NOT NULL（円の整数。入力欄は0〜9のみ許可）,
              inventory_count NOT NULL DEFAULT 1（0〜999999の整数。Square店舗在庫へ反映）,
              gender['mens'|'womens'|'unisex'], category, square_category_id, size  -- NULL可（後から追記可）,
              condition NULL可（既定値NULL＝「後で設定」）,
              m_shoulder, m_chest, m_length, m_sleeve  -- トップス寸法、すべてNULL可,
              p_waist, p_rise, p_inseam, p_thigh, p_hem -- パンツ寸法、すべてNULL可,
              description, square_object_id, square_variation_id, square_version,
              square_synced_at, square_deleted_at, updated_at, deleted_at)

-- 写真（正面=main は採寸トリガーとして特別扱い。それ以外は撮る/撮らないが商品次第なので
-- 固定カテゴリを設けず sub として自由に何枚でも追加できる）— 0枚でも登録可、後から追加可
item_photos  (item_photo_id, item_id→items.item_id, role['main'|'sub'],
              storage_path, square_image_id, width, height, sort,
              pending_delete_at, deleted_at, created_at)

-- Square同期（Secret keyを持つWorkerだけが操作）
square_sync_state     (merchant_id, last_catalog_updated_at, updated_at)
square_webhook_events (square_event_id, event_type, received_at)

-- 現運用は stores / items / item_photos をanonロールへ公開。利用者や公開範囲が増える場合は認証・店舗スコープRLSを再検討
-- mgmt_no はスタッフの手入力（2026-07-16変更：自動採番から変更）。店舗内はDB制約とアプリ側で重複を防ぎ、
-- Square側の重複はWorkerがSearchCatalogObjectsで別途チェックする（二重の防御）
-- deleted_at はシステム側のアーカイブ日時（手動・売切・Square側でのアーカイブ／削除の検出のいずれでも設定）。アーカイブ後もSKUを保持する
-- square_deleted_at はSquare側で商品が削除されたとき（アプリからの削除、またはSquare側削除の検出）だけ設定する。square_archived_at のような列は設けない
-- square_sync_state は書き込みのみ、square_webhook_events はイベントIDの記録のみ（どちらも現在の同期処理では参照・重複判定に使っていない）
-- Square トークンは Cloudflare Workers の秘密（Secrets）として保持（端末に置かない）
-- gender / category / size / condition / 採寸 / 写真は未設定のままでも Square へ登録・公開してよい
-- category はSquareの商品分類へ反映する。size / condition は商品説明文へ反映し、gender は現時点ではSquareへ送信しない
-- 必須は mgmt_no（SKU）／ title（商品名）／ price（金額）／ inventory_count（在庫数）の4つ
```

---

## 05. マルチデバイス & SaaS への備え

複数スタッフ・複数端末は「共有バックエンドを今から」で解決。Webアプリの段階でもこれは変わらない。
SaaS 化で “変わる所” は薄い層に閉じ込め、コスト源は先送り。

**今から入れる（安い保険）**
- 共有 DB ＝ 全端末で同じ下書きを見る（同期・進捗・番号重複ゼロ）
- Square 接続を **1モジュールに隔離**（後で OAuth へ差し替え）
- 全データに **store_id** ／ 安定 ID・updated_at・論理削除
- Webアプリはレスポンシブで複数端末のブラウザから共通利用（将来RNへ移行してもSupabase/Cloudflare Workersはそのまま使える）

**SaaS フェーズまで作らない**
- 課金・サブスク
- 他店向け OAuth（code → token 交換）
- 店舗オンボーディング／管理コンソール

**ネイティブ化フェーズまで作らない**
- ライブカメラでのリアルタイム検知・撮影ガイド表示（マーカー検出状況・傾き・明るさ・ピントの即時表示）
- Swift/Kotlin・Vision/Core ML・ML Kit・LiteRTでのネイティブ最適化
- ストア審査対応・アプリ配布

---

## 06. フェーズ別ロードマップ（2026-07-16 改訂：Square連携前倒し＋Web先行）

**最優先事項**：Squareへの商品登録を早く実現し、店舗・ECで売れる状態を作ること。そのため
(1) Square連携（旧Phase 3）をPhase 1に前倒しし、
(2) 写真・採寸・コンディションはすべて任意項目にして登録のボトルネックにしない、
(3) ネイティブアプリ化（ストア審査等の手間がある）は後続フェーズに回し、まずWebアプリ（画像アップロード型）でリリースする。

| Phase | 状態 | 内容 |
|---|---|---|
| **0** | ✅ 済 | **パイプライン検証・Web プロト** — マーカー検知／遠近補正／自動配置を実測検証。UX 一巡を実装。 |
| **1** | ✅ 主要機能実装済み・本番運用中 | **Webアプリ化 ＋ Supabase ＋ R2 ＋ Square連携** — 商品・画像・在庫の登録／更新、Webhook同期、Square公式アーカイブ連携（手動・売切・Square側検出）、商品削除、写真の端末内白抜き、同期状態バッジの一覧表示まで実装済み。 |
| **2** | ○ 後 | **採寸・写真ワークフローの充実** — 自動採寸精度向上、追加写真ストリップ、タグOCR等をWebアプリ上で拡充。 |
| **3** | ○ 後 | **ネイティブアプリ化（React Native）** — ライブカメラ検知・リアルタイム撮影ガイド。ストア審査対応。Webアプリの画面フロー・ロジックを移植。 |
| **4** | ○ 後 | **マルチデバイス運用強化・他チャネル在庫連携** — 複数スタッフ・複数端末での競合制御、メルカリShops等の他チャネル在庫同期（調査メモはリポジトリ未収載）。 |
| **5** | ○ 後 | **SaaS 化** — Supabase Auth・店舗単位RLS・マルチテナント／課金／他店 OAuth・オンボーディング。 |

### Phase 1 の作業ブロック
1. **最小商品登録（最優先）**：必須入力を「管理番号（SKU、手入力）」「商品名」「金額」「在庫数」の4項目に絞り、在庫数は1を初期表示する。対象・カテゴリ・サイズ・写真・採寸・コンディションはすべて未入力でよい。
2. **Square 最小連携**：トークンを秘匿するCloudflare WorkerからSquare Catalog APIへ商品を作成する。作成前に`SearchCatalogObjects`でSKU重複チェックを行い、Square側の商品名には商品名だけを登録し、管理番号はバリエーションのSKUへ登録する。通信断で作成結果だけ失われた場合はSKUを再照会して作成済みIDを復旧する。
3. **写真アップロード＋白抜き＋採寸（同フェーズ内で追加）**：スマホの標準カメラで撮った写真をWebフォームから追加する。アップロード前に端末内（ブラウザ）で背景を白にする「自動白抜き」「なぞり指定」を試せる（クイック登録・商品詳細の両方）。採寸は手動入力が基本で、正面写真からの自動採寸はマーカー無しの背景差分による簡易検出（試験機能・トップスのみ・絶対値は目安）。ライブ撮影ガイド（リアルタイム表示）はこの段階では実装しない（Phase 3のネイティブ化で対応）。
4. **後追い編集**：対象・カテゴリ・サイズ・写真・採寸・コンディションは商品登録後いつでも追記・修正でき、更新時にSquare側の商品情報（タイトル・説明文・画像）も反映する。写真削除は画面内で削除予定にし、保存前は外部状態を変更しない。下書き保存で削除予定を保持し、Square更新時にSquare画像を削除してSupabaseを論理削除する。復元用のR2原本は保持する。

### 実装予定（未着手）
- アーカイブ写真のR2期限削除（30日後・Cloudflare Cron。詳細は06.6の「将来対応」）
- 同期エラー履歴の表示と定期照合
- Squareでのアーカイブ解除のシステムへの自動反映、およびシステム側からの復元
- アーカイブ理由に「Squareでアーカイブ」を追加（現在はSquare側の直接アーカイブも「手動」／在庫0なら「売切」と表示される）
- 詳細入力状況（写真・採寸・基本情報の充足）のトラッキングの作り直し（一旦廃止中）
- 整理候補：未使用コード（`searchChangedSquareItems`、`getLastCatalogUpdatedAt`、UIから呼ばれない`POST /api/items/sync-active-from-square`）と、書き込みのみのテーブル（`square_sync_state`、`square_webhook_events`）

---

## 06.5 Square Catalog / Inventory API マッピング（最小登録の4項目）

必須4項目 → Square Catalog APIとInventory APIへの対応。商品は`POST /v2/catalog/object`、
在庫数は`POST /v2/inventory/changes/batch-create`を使用する。

| アプリ側 | Squareフィールド | 備考 |
|---|---|---|
| 商品名 | `CatalogItem.item_data.name` | 商品名だけを登録（最大512文字） |
| 管理番号（SKU） | `CatalogItemVariation.item_variation_data.sku` | バリエーション側のフィールド |
| 金額 | `CatalogItemVariation.item_variation_data.price_money`（`amount`+`currency`） | `pricing_type: FIXED_PRICING`とセット |
| 在庫数 | Inventory API `PHYSICAL_COUNT.quantity` | バリエーションの`track_inventory: true`を設定し、対象店舗の`IN_STOCK`へ反映。既定値1 |

商品は必ず1つ以上のバリエーションが必要 → ITEM（親）＋ITEM_VARIATION（子）を毎回セットで作成する。新規作成時は`#`始まりの一時IDを使い、レスポンスの`id_mappings`で本物のIDを取得して`items.square_object_id`に保存する。

**販売範囲**：現実装は`present_at_all_locations: true`で作成し、Squareの全ロケーションで利用可能にする。ECサイトへの掲載可否はロケーション設定とは別で、Square Dashboardの商品初期設定に従う。

**店舗・販売チャネル（2026-07-31調査）**：SquareロケーションはCatalogObjectの
`present_at_all_locations`、`present_at_location_ids`、`absent_at_location_ids`で制御できる。
一方、Square Onlineなどを表すCatalogItemの`channels`は読み取り専用であり、Channels APIも
取得専用のBeta APIである。このため、公式APIだけで「POSのみ／ECのみ／両方」を完全に切り替える
ことはできない。Square Dashboardの商品初期設定ではECチャネルを未選択にして、新規商品を
POSレジだけで利用する。EC掲載が必要な商品だけ、登録後にSquare Dashboardの商品詳細または
一括編集でECチャネルを追加する。初期設定の変更は既存商品には適用されない。
詳細は`docs/square_location_channel_research.md`を参照。

**SKU重複チェック（Square API側で一意性が保証されないため実装）**：Cloudflare Workerが`UpsertCatalogObject`を呼ぶ前に、`SearchCatalogObjects`を`object_types: ["ITEM_VARIATION"]`・`query.exact_query: {attribute_name: "sku", attribute_value: <mgmt_no>}`で呼び、既存SKUがヒットしたら登録を中断してスタッフにエラー表示する。

**JPY（円）**：ゼロ小数通貨のため`price_money.amount`はそのまま円の整数値（例：3000円→`amount: 3000`）でよい（確認済み）。

**実装前にサンドボックスで要検証**：
- 更新の競合制御（1アカウントにつき同時1件のみ処理、競合はHTTP 429。バッチ登録はリトライ制御が必要）
- 必要OAuthスコープ：`ITEMS_READ` / `ITEMS_WRITE`

---

## 06.6 画面フロー（2026-07-16 改訂：登録優先型）

必須4項目のみで即Square登録できる方針に合わせ、画面フローを「撮影→採寸→情報→Square」の一直線から、**「最小登録→即Square」を最初のゴールにし、写真・採寸・詳細情報は一覧からいつでも後追いできるループ構造**に変更する。旧フロー（撮影ガイド・リアルタイム判定含む）は[square_connect_plan.md](./docs/square_connect_plan.md)8〜9章・21章を参照（ネイティブ化フェーズ＝Phase 3で復活）。

```text
[商品一覧（ホーム）]
   │ ＋新規登録
   ▼
[クイック登録] 商品番号（SKU、手入力）・商品名・金額・在庫数（既定値1）を入力
   │ 任意で大カテゴリ→中カテゴリを選択（大カテゴリのみ／未設定も可）
   │ 「下書き保存」（Supabaseへ保存）／「Squareに登録」（SKU重複チェック→Square作成→保存）
   │   └─ Square失敗時：一時商品・一時写真を破棄し、入力内容を保ったまま画面に留まる
   │   └─ 写真なし：画像同期を行わない／写真あり：同期失敗時だけ警告する
   ▼
[商品一覧へ遷移]（連続して次の商品を登録できる）
   │
   │ ← 一覧からもいつでも・何度でも商品をタップして再訪可能
   ▼
[商品詳細編集]
   ├─ 写真アップロード（R2へ保存。正面はSquareのプライマリ画像、追加写真は通常画像として添付）
   │     ├─ 写真追加：選択→プレビュー（任意で自動白抜き／なぞり指定／元画像）→「この写真を追加」でR2とSupabaseへ保存し、Square更新時にSquareへ同期
   │     └─ 写真削除：削除予定→下書き保存→Square更新でSquare削除・DB論理削除（R2原本保持）
   │     └─ 採寸タブの「自動検出」（試験機能・トップスのみ。マーカー無しの背景差分による簡易検出）→ 候補を確認して反映・修正
   ├─ 基本情報（対象・カテゴリ・サイズ）— 任意
   ├─ コンディション選択（未設定のままでも可）
   └─ 説明文プレビュー（テンプレ自動生成。入力済み項目のみ反映、未設定項目は行ごと省略）
   │ 「下書き保存」＝Supabaseだけを更新
   │ 「Squareに登録／Squareを更新」＝Supabase保存後にSquareへ反映
   │ 「Squareの最新情報を取得」＝Square IDを直接指定して商品名・SKU・価格・説明文を取り込む
   ▼
選択した操作に応じてSupabaseのみ、またはSupabase＋Squareを更新
   │
   ▼
（任意タイミングで）[Squareに登録] ボタン → 商品と保存済み写真をSquareへ登録
```

### 想定画面（改訂）

1. ログインなし（現在の小規模店舗運用。URLを知っている利用者がアクセス可能。運用規模が変わる場合にスタッフ認証を再検討）
2. **商品一覧（ホーム）** — **2026-07-16再改訂：状態バッジ・フィルタ・統計はすべてSquare登録状況（Square登録済み／Square未登録）に統一**。詳細（写真・採寸・基本情報）が埋まっているかどうかのトラッキングは一旦廃止し、作り直す予定。＋新規登録ボタン。あわせて商品管理システム的な要素として、**統計サマリー**（総数／Square登録済み／Square未登録の3件）、**検索・絞り込み**（商品名・カテゴリ・SKUでのテキスト検索＋Square登録状況でのフィルタ）、**並べ替え**（**2026-07-16改訂：登録日時を実際には保持していなかった「登録が新しい/古い順」は廃止**。商品番号順（昇順・降順）・価格が安い/高い順・商品名のあいうえお順に変更）を備える。各行のSKU表記は「SKU」というラベルを付けず番号のみ表示する。

**Square反映状態の判定**：`square_object_id`、`updated_at`、`square_synced_at`、`square_deleted_at`と、`item_photos.square_image_id`、`pending_delete_at`から、`Square未登録`、`Square未反映`、`Square反映済み`、`Square側で削除済み`の4状態を算出する。登録済み商品を下書き保存した場合、未反映写真または削除予定写真がある場合は`Square未反映`とし、Square更新または最新情報取得の成功後に`Square反映済み`へ戻す。この表示は永久的な一致保証ではなく、状態バッジの下に`Square最終確認日時`を併記する。Squareの商品変更・削除は`catalog.version.updated`（Square側での直接アーカイブも同Webhookと手動取得で検出してシステム側をアーカイブする）、在庫変更・売切は`inventory.count.updated` WebhookでSupabaseへ反映し、ブラウザへフォーカスが戻った際に一覧を自動再読込する。登録済みの商品詳細を開いた際と詳細画面へ戻った際は、30秒間の連続取得抑止を設けたうえで対象IDの最新値をSquareから自動取得し、手動取得ボタンも提供する。商品一覧の全件更新ボタンと定期照合は設けず、Webhookを取りこぼした場合は既存の手動アーカイブで対応する。
3. **クイック登録** — 商品番号（SKU）・商品名・金額・在庫数の4つを必須入力とし、在庫数は1を初期表示する。カテゴリと写真は任意とする（SKUはスタッフの手入力、金額と在庫数は0〜9のみ入力可）。カテゴリはSquareの親子階層に合わせた「大カテゴリ→中カテゴリ」の2段階選択とし、大カテゴリだけ、または未設定でも登録できる。中カテゴリは選択した大カテゴリの配下だけを表示する。表示順は現在月から判定する季節との相性（春=3〜5月、夏=6〜8月、秋=9〜11月、冬=12〜2月）→商品一覧での利用回数→カテゴリ名の日本語順とし、大カテゴリは配下の評価を集約する。季節外（例：夏のダウン）は下位へ送る。選択したカテゴリ名とIDをSupabaseへ保存する。Square登録時、大カテゴリのみなら`CatalogItem.categories`と`reporting_category`の両方へ大カテゴリIDを設定し、中カテゴリを選んだ場合は`categories`へ中カテゴリID、`reporting_category`へ大カテゴリIDを設定する。在庫追跡を有効にし、Inventory APIで対象店舗の`IN_STOCK`を設定する。「下書き保存」を押した場合だけSupabaseの下書きとして一覧へ残す。「Squareに登録」では処理用の商品・写真を一時保存するが、Square登録が失敗した場合は完全破棄し、入力値と選択画像を保持したまま画面に留まる。成功時だけSquare IDをSupabaseへ保存し、商品一覧へ遷移する。写真なしでは画像同期を行わず、写真ありで同期に失敗した場合だけ警告する。Square作成後に応答だけ失われた場合はSKU再照会でIDを復旧し、重複登録を防ぐ。入力金額はSquareのJPY固定価格へそのまま送り、アプリでは税計算や税ID設定を行わない。
4. **商品詳細編集**（タブ構成、いつでも中断・再開可。**2026-07-16改訂：タブ順を基本情報→写真→採寸→説明文に変更、商品一覧から開いた際のデフォルトタブも基本情報に統一**）
   - 4a. 基本情報：Square連携項目（商品番号（SKU）・商品名・カテゴリ・価格）とアプリ管理項目（対象・表記サイズ・コンディション）を画面上で分ける。他の商品と重複するSKUに変更した場合は警告を表示する。カテゴリはSquareの`ListCatalog`（`types=CATEGORY`）で取得した既存カテゴリを、新規登録と同じ「大カテゴリ→中カテゴリ」の2段階で選択する（自由入力フォールバックなし）。選択IDを下書きへ保持し、Square登録・更新時は中カテゴリを`categories`、大カテゴリを`reporting_category`へ反映する。表記サイズとコンディションはSquareの商品説明文へ反映し、対象は現時点ではSquareへ送信しない
   - 4b. 写真管理：非公開R2へのアップロード（選択後のプレビューで端末内の白抜き〔自動／なぞり指定〕を試せ、「この写真を追加」で確定）、正面／追加写真の管理、Square CatalogImageへの添付・段階削除同期。写真単体の削除操作は保存前に取り消せ、Square更新時にだけ反映する。Squareから写真だけを削除した場合はR2原本を保持する。正面写真はSquareのプライマリ画像とする
   - 4c. 採寸：「トップス／パンツ」を切り替える。トップスは着丈・身幅・肩幅・袖丈、パンツはウエスト・股上・股下・もも周り・裾周りを手動入力できる。両方を同時使用せず、入力済みの反対側へ切り替える際は確認後に旧寸法を削除する。写真からの自動計測はトップスの試験機能として残し、候補を明示的に反映した後で手動修正する
   - 4d. 説明文プレビュー：自動生成テンプレートの確認・編集。商品名・SKUは表示のたびに現在値から組み立てるため、4aでの変更が即座に反映される
5. **アーカイブ** — 通常一覧直下の2分割タブからアーカイブ一覧へ移動する。検索・カテゴリ絞り込み・並べ替えに対応し、理由（売切／Squareで削除済み／手動）と日時を表示する。手動アーカイブはSquare登録済みの商品をSquare公式のアーカイブ（`is_archived`）にしたうえでシステム側をアーカイブし、R2画像は削除せず、SKUも使用済みのまま保持する。Squareの在庫・カタログWebhookで在庫0（Squareもアーカイブする）・削除済み・Square側での直接アーカイブのいずれかを検出した商品は自動アーカイブする。理由表示は「売切／Squareで削除済み／手動」の3種で、Square側で直接アーカイブした商品は「手動」（在庫0なら「売切」）に分類される。Webhookを取りこぼした場合は一覧の「選択」から手動アーカイブする。
6. **商品削除** — 商品詳細で確認ダイアログを経由する。Square登録済みならSquare商品削除成功後に商品をアーカイブし、未登録ならシステム内だけでアーカイブする。Square上ですでに存在しない商品は削除済みとして扱う。システム上の削除とSquare削除WebhookではR2写真も削除し、売切・手動アーカイブでは写真を保持する。Square削除失敗時はローカル状態を変更しない。
7. **将来対応：アーカイブ写真の期限削除** — 売切・手動アーカイブから30日経過した商品のR2写真をCloudflare Cronで1日1回削除する。商品レコードは履歴として保持し、写真削除完了日時を商品へ記録して再実行を安全にする。R2 Lifecycleは画像のアップロード日時基準となるため使用しない。現時点では未実装。
8. 設定・マット登録（後続）

### 旧フローとの主な違い
- 撮影ガイド画面（マーカー検出・傾き・明るさのリアルタイム表示）はPhase 1では実装しない。Web版は「撮影済みの写真をアップロード→アップロード後にまとめて検出・採寸」という非同期の形になる。
- 情報入力とSquare登録が最初の1ステップに凝縮され、写真・採寸・コンディション・対象等は「後で追記できるサブフロー」に切り出された。
- 一覧画面に状態バッジを追加し、「登録は速いが詳細が空のまま」という状態を可視化・追跡できるようにした（写真・採寸が入力されないまま放置されるリスクへの対策）。**2026-07-16改訂：このバッジ・フィルタ・統計は一旦Square登録状況（登録済み／未登録）のみを表す形に統一し、詳細入力状況のトラッキングは作り直すまで一旦外した。**

### 商品詳細編集画面（画面4）のUI設計

モバイル幅を基準にしたモックアップを作成済み（本セッションのArtifact）。構成は以下の通り。

画面全体のアクセントカラーは店舗テーマに合わせた`#EA3325`とし、主要ボタン、リンク、
チェックボックス、選択中タブへ共通適用する。ライト・ダーク表示とも文字色は白とする。

- **ヘッダー**：戻る導線／商品名・SKU・価格（**2026-07-16改訂：「SKU」ラベルは付けず番号のみ表示**）／状態バッジ（Square未登録／Square未反映／Square反映済み／Square側で削除済み）とSquare最終確認日時／登録済み商品の「Squareの最新情報を取得」
- **タブ（4つ、単一画面内で切り替え。2026-07-16改訂：並び順を基本情報→写真→採寸→説明文に変更。商品一覧から遷移した際の初期表示タブも基本情報に統一）**
  - **基本情報**：画面内を「Square連携項目」と「アプリ管理項目」に分ける。Square連携項目は商品番号（SKU）・商品名・カテゴリ・価格。他の商品と重複するSKUに変更すると赤字で警告表示する。カテゴリはSquareの`ListCatalog` APIから取得した既存カテゴリを「大カテゴリ→中カテゴリ」の2段階で選択し、自由入力は行わない。取得結果はセッション中1回だけWorker経由でフェッチしキャッシュする。アプリ管理項目は対象（メンズ／レディース／ユニセックスのセレクト）、表記サイズ、コンディション。表記サイズはXXS〜XXXL・FREEのプルダウンと「その他」の自由入力を用意し、既存の任意表記も保持する。コンディションの先頭には「未設定（後で設定）」を用意する。表記サイズとコンディションはSquareの専用フィールドではなく商品説明文へ反映し、対象はSquareへ送信しない。
  - **写真**：正面写真（採寸トリガーとして単独スロット、1枚のみ）と、追加写真（固定カテゴリなしのギャラリー、0〜何枚でも自由）の2セクション。背面・タグ・襟元・ダメージのような固定ロールは設けない（撮る/撮らないが商品次第なため）。0枚でも保存可能な旨を明記。
  - **採寸**：「トップス／パンツ」の2分割切替を置く。トップスは着丈・身幅・肩幅・袖丈、パンツはウエスト・股上・股下・もも周り・裾周りを入力する。各項目は空欄を許可し、0〜300cmを0.1cm単位で入力する。反対側に値がある切替は確認後に旧寸法を削除し、説明文には片方だけを載せる。正面写真があるトップスだけ試験機能の自動計測を実行でき、結果は候補として表示する。利用者が反映ボタンを押すまで入力済み数値を上書きしない。
  - **説明文**：テンプレートから自動生成した説明文プレビュー。商品名・SKUは常に現在値から組み立てるため、基本情報タブでの変更が即座に反映される。未設定項目は行ごと省略される旨を明記。コンディションは「■コンディション：{選択中のランク}」に続けてS〜D全ランクの説明文を常に列挙する（ECサイトで説明文だけを見た人にもランクの意味が伝わるようにするため）。
- **フッター（常設）**：「下書き保存」（プライマリ・左／Supabaseだけを更新）／未登録時は「Squareに登録」、登録済み時は「Squareを更新」（セカンダリ・右／Supabase保存後にSquareへ反映）。処理内容がボタン名だけで判別できるようにする。

### 実装方針：`docs/mvp_prototype.html` の扱い

`docs/mvp_prototype.html`は単一HTMLファイル＋バニラJSの「動く仕様書」（画面遷移は`.screen`のshow/hideとlocalStorage、マーカー検出は自前のARライブラリ実装、バックエンド無し・単一端末前提）。新しい画面構成（商品一覧⇄クイック登録⇄商品詳細編集、Supabase・Cloudflare Workers連携、複数端末共有）とは前提が大きく異なるため、**このファイルをそのまま本番アプリへ改修していく方針ではない**。

- 新しいWebアプリは別のTypeScriptプロジェクトとして立ち上げる（画面/ルーティング/状態管理/Supabaseクライアント/Cloudflare Workers呼び出しを持つ構成）。
- `mvp_prototype.html`からは**検証済みのアルゴリズム部分だけを移植**する：マーカー辞書・検出（`AR.Dictionary`/`AR.Detector`）、ホモグラフィ（`solveHomography`/`applyH`）、自動ランドマーク配置・採寸計算（`autoLandmarks`/`placeLandmarks`/`computeMeas`）。これらをTypeScriptモジュールとして切り出し、新アプリの「採寸」タブから呼び出す（実際に移植済みなのは下記のマーカー無しの簡易検出のみで、マーカー検出・ホモグラフィは未移植）。
- `mvp_prototype.html`自体は仕様確認用の参照物として残し、削除・改修はしない。

**2026-07-16実装：マーカー無しの簡易検出（`packages/measure`）**
現行のWeb先行フローには専用マット・ArUcoマーカーが無いため、`mvp_prototype.html`のマーカー検出・ホモグラフィ補正はそのままでは使えない。代わりに`packages/measure`には**背景差分によるシルエット検出**を実装した：
- 画像の外周を背景色サンプルとして扱い、そこから色距離が離れた画素を前景（服）とみなして外接矩形（bounds）を求める（`computeForegroundBounds`）
- `DEFAULT_MEASURE_POINTS`（7点）が前提とする基準領域（`REFERENCE_BOUNDS`）から、検出した実際の矩形へ各点を比例配置し直す（`placeLandmarksFromBounds`）
- 検出できなかった場合（無地でない背景・服が縁まではみ出す等）は`DEFAULT_MEASURE_POINTS`にフォールバックし、UI側は「検出できませんでした・中央に仮配置」と正直に表示する
- あくまで目安の位置合わせであり、実寸への換算はマーカーによる縮尺基準が無いため比例計算のまま（絶対値の精度は保証しない）。マーカー＋ホモグラフィによる正確な実寸補正は、専用マットを導入する場合の将来課題として残す。

---

## 06.7 アーカイブ・削除の状態遷移（2026-10実装）

「アーカイブ」は一覧から隠すだけでSquareの商品とR2写真を残す操作、「削除」はSquareの商品を消してR2写真も消す操作として、厳密に区別する。

| 操作 | システム（`items`） | Square | R2画像 |
|---|---|---|---|
| 手動アーカイブ（一覧の「選択」） | `deleted_at`を設定→アーカイブ一覧へ | `is_archived: true`（登録済みのみ。Square成功後にシステム側を更新） | 保持 |
| 売切（`inventory.count.updated`で在庫0） | 同上 | 同上 | 保持 |
| Square側で直接アーカイブ（`catalog.version.updated`／商品詳細の手動取得で検出） | `deleted_at`のみ設定（`square_deleted_at`は触らない） | アーカイブ済み | 保持 |
| 商品削除（商品詳細の「商品を削除」） | `deleted_at`＋`square_deleted_at`を設定→アーカイブ一覧へ | 商品を削除 | 削除 |
| Square側で直接削除（同Webhook／手動取得で検出） | 同上 | 削除済み | 削除 |

- Squareのアーカイブは「`RetrieveCatalogObject`で最新の商品全体を取得→`item_data.is_archived`だけを変更→`UpsertCatalogObject`」（`idempotency_key`付き）。Upsertはオブジェクト全体の置換のため、バリエーション・カテゴリ・画像などの既存属性を維持する。既に`is_archived: true`ならUpsertを送らず成功として扱う。
- Squareへの反映に失敗した場合はシステム側をアーカイブしない。手動アーカイブはエラー（502）を返し、在庫Webhookは非200を返してSquareの再送に委ねる（再送されても安全な冪等処理）。
- 手動アーカイブ時にSquare側で商品が既に存在しない（404）場合は、Squareで削除済みの商品として既存の削除処理（`square_deleted_at`記録・R2写真削除）に倒す。
- Square未登録の商品はSquareへ通信せず、`deleted_at`だけを更新する。
- 一覧からの一括アーカイブは3件ずつ順番に処理し、一部が失敗しても成功分は反映済みとして、失敗分だけ選択を残して再試行できる。在庫Webhookも3件ずつ処理する。
- DB列の追加はなく、`deleted_at`をシステム側のアーカイブ日時として流用する。アーカイブ解除・復元は未対応。

---

## 07. コスト感（Supabase）

| 段階 | プラン | 月額の目安 |
|---|---|---|
| 1店舗・検証 | Free（非稼働で自動停止・容量小） | **$0**（本番運用には停止が難点） |
| 1店舗・本番 | Pro（停止なし・DB 8GB・Storage 100GB・帯域 250GB） | **$25** 定額 |
| SaaS・拡大 | Pro＋従量（読取り課金なしで予測可能） | 利用に応じ加算（緩やか） |

定額で予測しやすく、Postgres ゆえ一覧表示が増えても読取り課金が膨らまない。将来の載せ替えコストもゼロ。

---

## 08. プロジェクト構成（2026-07-16 決定：pnpmモノレポ）

社内スタッフ向けツールでSEO等の必要がないため、**Next.jsではなくVite＋React＋TypeScriptのSPA**をフロントに採用（ビルド・実行がシンプルでMVP速度優先の方針に合う）。フロント／サーバー／共有コードをpnpm workspacesの1モノレポにまとめ、型を共有する。

```
square_connect/
├── apps/
│   ├── web/                 # Vite + React + TypeScript（SPA）
│   │   └── Supabaseクライアントで直接DB読み書き（テスト中はanon公開）
│   │       Worker Static AssetsとしてAPIと一体デプロイ
│   └── worker/               # Cloudflare Workers + Hono
│       └── Square連携（メルカリ連携は将来）、SKU重複チェックなど「秘密を扱う」処理のみ担当
│           Squareトークン等はWorkerのSecretsに保持
├── packages/
│   ├── shared/                # 共有型・zodスキーマ（Item, MeasurementResult, Square連携用の型など）
│   └── measure/               # 採寸ロジック（マーカー無しの背景差分によるシルエット検出・採寸点の比例配置。
│   │                             ArUco検出・ホモグラフィは未移植）。computeForegroundBounds / placeLandmarksFromBounds / calculateMeasurements
│   │                             apps/web の「採寸」タブから呼び出す（ブラウザ内で完結）
├── supabase/
│   └── migrations/            # 初期スキーマ＋Square画像ID・カテゴリID・写真削除状態、テスト運用向け公開RLS
├── docs/                       # アプリの実行には不要な資料（要件・プロトタイプ）
│   ├── mvp_prototype.html      # 動く仕様書。参照用として残す（改修しない）
│   ├── square_connect_plan.md   # 元要件
│   └── image02.gif
├── square_connect_architecture.md  # 現行の設計方針（生きたドキュメントのためルート直下に残す）
├── pnpm-workspace.yaml
└── package.json
```

**役割分担の原則**：
- `apps/web`：画面（商品一覧／クイック登録／商品詳細編集）とSupabaseへの通常のCRUD（テスト中はPublishable keyで公開アクセス）
- `apps/worker`：Squareトークンなど**秘密を扱う処理**とR2画像操作を担当（Catalog API呼び出し、画像添付・削除、SKU重複チェック、将来のメルカリ連携）。`apps/web`からはこのWorkerを介してのみSquareとR2へ書き込む
- `packages/measure`：ブラウザで完結する採寸ロジック。サーバーに画像を送らず処理する非機能要件（元要件19章）にも合致

**テスト**：`apps/web`・`packages/measure`はVitest。`apps/worker`も通常のVitestで、`fetch`をモックしたHonoアプリ（`app.request`）に対するルート単位のテストを`apps/worker/src/index.test.ts`に集約している（`@cloudflare/vitest-pool-workers`はdevDependenciesにあるが現在は使っていない）。`apps/web`にコンポーネント／ページのテストはなく、`src/lib`の純粋関数のテストのみ。

**APIの設定・秘密情報はすべて`apps/worker`側に閉じる**：
- Squareのアクセストークン（将来メルカリ連携を追加する場合はそのトークンも）は**Cloudflare Workers Secrets**として登録（`wrangler secret put SQUARE_ACCESS_TOKEN`）。リポジトリのコードには書かず、実行時に環境変数として注入される。
- Supabaseの管理権限には新しいSecret key（`sb_secret_...`）を使用し、`SUPABASE_SECRET_KEY`としてCloudflare Workers Secretsへ登録する。Legacy API Keysの`service_role`は使用せず、Data APIには`apikey`ヘッダーだけで送信する。
- Catalog API呼び出し・SKU重複チェックなどのロジックも`apps/worker`のTypeScriptコードに実装する。
- `apps/web`はSquare APIを直接叩かず、`apps/worker`の次のAPIを利用する：`POST /api/items/:id/register-to-square`、`PATCH /api/items/:id/square`、`POST /api/items/:id/sync-from-square`、`POST /api/items/:id/archive`、`DELETE /api/items/:id/square`（Square商品の削除＋アーカイブ）、`POST /api/items/:id/photos`、`DELETE /api/items/:id/photos/:photoId`、`POST /api/items/:id/photos/sync-to-square`、`GET /api/square/categories`、`GET /media/*`（R2画像の配信）。このほか`POST /api/webhooks/square`はSquareからの受信用、`POST /api/items/sync-active-from-square`（管理中商品の一括照会）は現在UIから呼ばれていない。SquareトークンとR2バインディングはWorker内に閉じる。
- Sandbox/本番の切り替えなど非秘密の設定は`apps/worker/wrangler.toml`の環境変数（`[vars]`・環境ごとの`[env.xxx]`）で管理する。

---

## 09. デプロイ・運用

- GitHubの`main`へpushするとCloudflareのGit連携（Workers Builds）が自動でビルド・デプロイする（GitHub Actionsは使用していない）。Web（`apps/web/dist`）は同じWorkerの静的アセットとして配信する。
- 実行時変数・シークレット（Square・Supabase secret key等）はCloudflareのダッシュボード／`wrangler secret put`で管理し、`wrangler.toml`の`keep_vars = true`により再デプロイしても保持される。フロントのBuild variables（`VITE_SUPABASE_URL`等）はビルド時専用で、Workerの実行時には使えない。
- `index.html`は`Cache-Control: public, max-age=0, must-revalidate`で配信されるため、デプロイ後は通常の再読み込みで最新版になる。開きっぱなしのタブは古いJavaScriptのままなので、画面が古いときはまず再読み込みを案内する。
- GitHub organizationを移管した場合の再接続手順など、運用上の詳細はREADME.mdの「デプロイ」を参照。

---

## 補足メモ

- **App Store 手数料**：物理商品の売買は手数料なし。デジタル課金（アプリ月額）は 15〜30%＋IAP。**Webアプリ配布なら手数料ゼロ**（先行フェーズの利点の一つ）。
- **マーカー**：印刷用シート（辞書 `DICT_ARUCO_ORIGINAL`、ID 0-3、TL/TR/BR/BL）。中心〜中心距離をアプリ設定に cm 登録（0.1cm＝1mm 刻みの小数対応）。マーカーは回転自由・裏返し（鏡像）のみ不可。
- 元要件：[square_connect_plan.md](./docs/square_connect_plan.md)（0章に2026-07-16の方針変更まとめあり）
- 動くプロトタイプ：`docs/mvp_prototype.html`
