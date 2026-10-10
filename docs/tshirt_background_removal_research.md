# Tシャツ背景切り抜き機能の技術調査

調査日: 2026-08-04

対象ブランチ: `feat/tshirt-background-removal`（調査当時。現在は`main`へマージ済み）

> 2026-10-10追記: この資料は調査時点の記録。白抜き機能はクイック登録に加えて商品詳細の写真追加にも展開済みで、
> 商品詳細では「写真を選ぶ→プレビューで白抜き→「この写真を追加」でアップロード」の流れになっている。
> 現行の仕様はREADME.mdの「商品写真（Cloudflare R2）」を参照。

## 技術スパイクの実装状況

クイック登録画面に、アップロード前のローカル背景処理を実装した（後に商品詳細の写真追加へも展開）。

- 写真ごとに`u2netp`の「自動白抜き」と、MobileSAMの「なぞり指定」を実行できる。
- なぞり指定では商品がすべて入るよう大まかに一筆で囲む。囲み外に偏って多い複数の背景色を学習し、囲み内へ連続する同系色の背景を除外する。内外に多い生地色は背景候補から外し、商品候補を消しすぎる場合は囲み範囲へ戻す。MobileSAMは商品の境界を守る補助に使う。
- 初回はONNX Runtimeと必要なモデルを自動取得する。ユーザーによるインストール操作は不要。
- 推論はWeb Worker内で実行し、WebGPUを優先、WASMをフォールバックとする。
- 元画像へ戻す操作と、合計時間・推論時間・実行方式・出力寸法の表示を追加した。
- 白背景版を選んだまま下書き保存またはSquare登録すると、現在の検証版では白背景版が通常の写真としてアップロードされる。
- Phase 1ではSupabaseとR2のデータ構造を変更していないため、原画像と派生画像の両方をサーバー保存する処理は未実装。画面を離れるまでは元画像へ戻せる。

小さな検証画像（170×170px）の自動処理は、初回がWebGPUで合計4.3秒（推論3.5秒）、同じ画面での2回目が合計0.1秒だった。手動指定は公開サンプル画像（1800×1200px）で初回合計5.7秒（WebGPU推論4.7秒）だった。いずれも開発用ブラウザの参考値であり、実店舗の写真やiPhone実機の性能・品質を表す値ではない。

商品全体のTシャツ・パンツでは自動処理が機能した一方、タグ、襟、ポケットなどの部分アップでは、`u2netp`が生地全体ではなくロゴやパッチだけを前景と判断する例があった。このため、EC掲載に使う幅広い写真を扱う補完手段としてなぞり指定を追加した。

## 結論

実現可能。画像生成AIで商品を描き直すのではなく、**前景抽出（セグメンテーション／マッティング）で作ったマスクを使い、元画像のTシャツ部分を白背景へ合成する**。

継続的な画像変換費用を避けるため、最初に検証する候補は **ブラウザ内でONNXモデルを実行する方式** とする。写真を選択した後、アップロード前に端末内でTシャツのマスクと白背景版を作り、利用者が結果を確認してから既存のアップロード処理へ渡す。

実行基盤は `onnxruntime-web`、最初の軽量モデル候補はU-2-Netの小型版 `u2netp` とする。公式リポジトリではコードとモデルがApache License 2.0で公開され、`u2netp`の重みは4.7MBである。品質が足りない場合のみ、より大きなモデルと比較する。

ただし、一般的な「前景」を抽出する機能であり、床に置いた古着Tシャツで常に正確とは限らない。実店舗で撮影した写真を使った品質検証を通してから採用を決める。

## 守るべき仕様

- 原画像は上書き・削除せず、R2に必ず残す。
- 商品のプリント、色、傷、汚れ、ほつれを生成AIで補正・改変しない。
- 白背景版は原画像から作った「派生画像」として別に管理する。
- 初期リリースでは自動適用せず、「背景を白にする」を利用者が選ぶ。
- 処理後に原画像と白背景版を比較し、Squareへ使う画像を選べるようにする。
- 処理失敗時も原画像の登録を続行できるようにする。
- 採寸処理を追加する場合は、背景版ではなく原画像を入力にする。

## 第一候補: ブラウザ内ONNX推論

### 採用理由

- 画像変換APIの利用回数に応じた費用が発生しない。
- 切り抜き処理が完了するまで、選択した写真を端末外へ送らない。
- 既存のReact画面へ組み込み、加工済みの`Blob`を現在の写真アップロード処理へ渡せる。
- ONNX Runtime WebはWebGPU、WebAssembly（WASM）など複数の実行方式を選べる。
- Safari 26ではiOSを含めWebGPUが提供されている。WebGPUを使えない端末はWASMへフォールバックできる。
- モデルを一度取得した後はブラウザキャッシュを利用できる。

### 注意点

- 初回だけONNX Runtime本体とモデルのダウンロードが必要になる。
- 現在の本番ビルドでは、圧縮転送時の推論ランタイムと約4.4MBのONNXモデルを合わせ、初回通信量は約10MB前後を見込む。
- WebGPUの有無、iPhoneの世代、空きメモリによって処理時間が変わる。
- `u2netp`は軽い一方、細いほつれ、床と近い色、強い影などの精度が不足する可能性がある。
- 重いモデルへ単純に切り替えると、初回ダウンロードやメモリ使用量が大きくなる。BiRefNetの通常モデルは約445MB、小型版でも約200MBの例があり、スマートフォン向けの第一候補にはしない。
- WASMのマルチスレッド化には追加のブラウザヘッダー設定が関係する。Googleログインへの影響を避けるため、最初はWebGPU優先・シングルスレッドWASMフォールバックで検証する。

### 想定する処理

1. ブラウザで写真を選択する。この時点ではアップロードしない。
2. `createImageBitmap`等で画像の向きと寸法を読み取り、モデル入力用に320〜512px程度へ縮小する。
3. Web Worker内のONNX Runtime Webでマスクを生成する。WebGPUを優先し、利用できなければWASMを使う。
4. マスクを元画像の寸法へ拡大し、Canvasで元画像の画素だけを白背景へ合成する。
5. Square対応のJPEGまたはPNGの`Blob`を作り、原画像と切り替えてプレビューする。
6. 利用者が確定した後、原画像と白背景版を既存のWorkerへアップロードする。
7. Square登録・更新時は、選択された版を送信する。

UI操作が固まらないよう、モデル推論はWeb Workerへ分離する。最初の技術検証では、iPhoneの対象機種で処理時間、ピークメモリ、Safari再読み込みの有無、縦横やEXIF回転、出力JPEGの容量を確認する。

## 第二候補: Cloudflare Images

端末内処理の品質または速度が実運用に届かなかった場合のフォールバック候補とする。

- `segment=foreground` で被写体以外を透明化でき、既存のWorker/R2と統合しやすい。
- ブラウザ端末の性能差を受けない。
- Cloudflare Imagesの無料枠はR2など外部ストレージの画像変換を月5,000種類まで含む。
- Images bindingを使って「非公開R2 → 変換 → R2保存」を完結させる構成は、Cloudflare公式チュートリアル上ではImages Paid subscriptionが前提となっている。
- ローカル処理が失敗した写真だけCloudflareへ送る、という併用も可能。ただし初期実装では構成を増やさず、端末内処理だけを検証する。

## 比較候補

| 方法 | 長所 | 短所・判断 |
| --- | --- | --- |
| ブラウザ + ONNX Runtime Web + `u2netp` | 小型で商用利用可能。API従量課金がなく、アップロード前に処理できる | Tシャツ写真での精度とスマホ実機性能を要検証 |
| Cloudflare Images `segment=foreground` | 既存のWorker/R2と統合しやすい。端末性能に依存しない。別ベンダーを増やさない | 本番のbinding構成は有料契約を見込む。ローカル方式が不十分な場合の候補 |
| `@imgly/background-removal` | ブラウザだけで短期間に比較検証できる | AGPLライセンス。非公開の商用システムへそのまま採用する場合は商用ライセンスの確認が必要 |
| remove.bg / Cloudinary / BRIA API | 導入が容易で、品質比較の基準にしやすい | 画像を外部事業者へ送る。従量課金、API依存、データ取扱確認が必要 |
| MobileSAM + なぞり指定 + 背景色解析 | 正確に輪郭をなぞらなくても、自動抽出が失敗する部分アップを補いやすい。複数色や影を含む背景も端末内で処理できる | 量子化モデル約20MBを追加取得する。商品と背景が酷似する写真は元画像利用または将来のブラシ補正が必要 |

BRIA RMBG-2.0の公開ウェイトは非商用条件で、商用利用には別契約が必要である。品質比較には使えても、公開ウェイトをそのまま本番へ自己ホストする案は採用しない。

## 推奨UI

写真選択後に、次の流れを追加する。

1. 原画像を表示する。
2. 商品全体では「自動白抜き」、部分アップでは「なぞり指定」を選択する。
3. 商品がすべて入るよう、少し外側を大まかに一筆でなぞる。指を離した位置と開始位置は自動で閉じ、囲み外の背景色を手掛かりに内側の背景も除外する。
4. 暗く表示された囲みの外側が白くなることを確認する。
5. 「背景を処理中…」を表示する。
6. 処理後に結果を確認し、結果が悪ければ元画像へ戻すかなぞり直す。

処理は必須にしない。通信エラーや切り抜きミスで商品登録全体が止まらないことを優先する。

## データ構成案

派生版や将来の再処理を扱いやすくするため、`item_photos`へ列を増やすより、画像バリエーション用テーブルを追加する方が安全である。

```sql
create table item_photo_variants (
  item_photo_variant_id uuid primary key default gen_random_uuid(),
  item_photo_id uuid not null references item_photos (item_photo_id) on delete cascade,
  kind text not null check (kind in ('white_background')),
  storage_path text,
  status text not null check (status in ('processing', 'completed', 'failed')),
  processor text,
  processor_version text,
  error_code text,
  created_at timestamptz not null default now(),
  completed_at timestamptz
);

alter table item_photos
  add column selected_variant_id uuid
  references item_photo_variants (item_photo_variant_id) on delete set null;
```

- `item_photos.storage_path`: 原画像。意味を変えず、必ず保持する。
- `item_photo_variants.storage_path`: 白背景版のR2キー。処理中・失敗時はNULLを許容し、完了時だけ必須とする。
- `selected_variant_id is null`: 原画像を画面表示・Square同期に使う。
- `selected_variant_id is not null`: 選択された白背景版を使う。
- マスク自体は初期段階では保存しない。手動修正を導入する場合に追加検討する。
- 派生版を作り直しても、Squareへ反映済みの画像を暗黙に差し替えない。「Squareを更新」を押した時だけ同期する既存ルールを維持する。

## 検証計画

まずコードを本実装する前に、実店舗の写真30〜50枚を用意し、ブラウザ内の`u2netp`と、品質基準としてCloudflare Imagesまたは外部API 1社を比較する。

含める写真:

- 白、黒、床と近い色のTシャツ
- 柄、プリント、刺繍、色落ち、穴、ほつれがある商品
- 袖や裾が折れている、強いしわや影がある写真
- 木目、タイル、カーペットなど異なる床
- ハンガー、タグ、採寸道具、別の商品が一部写り込んだ写真
- 画像端に商品が接している写真

評価項目:

- 袖、襟、裾を欠損せず残せるか
- 床や別の物体が残らないか
- 境界に白・黒の縁や不自然なぼけが出ないか
- プリント、色、傷、汚れが変わらないか
- iPhone等からのアップロードを含む処理時間
- エラー率と、原画像へ戻す操作の分かりやすさ
- 1商品あたりの変換回数と月間コスト

合格基準は、商品情報を誤認させる変化がなく、通常写真の大半を修正なしで利用できることとする。自動抽出が難しい写真は、無理に全自動化せず、元画像利用またはなぞり指定で補う。

## 実装を進める場合の段階

### Phase 1: 技術スパイク

- [x] ONNX Runtime Webと`u2netp`を使ったアップロード前の処理UIを追加する。
- [x] 一筆の境界とMobileSAMを組み合わせたなぞり指定処理を追加する。
- [x] 囲み外の複数の背景色を学習し、内側へ連続する同系色の背景を除外する。
- [x] 部分アップで囲み外に商品が含まれても生地色を背景として学習しにくい判定と、全面白抜きを防ぐ安全策を追加する。
- [x] 背景へつながる境界数ピクセルに限定し、背景色と商品色が混ざったフリンジを除去する。
- [x] 背景色の探索をなぞり線から内側5〜15ピクセルに制限し、商品内部のデザイン領域を変更しない。
- [x] なぞり指定の出力解像度を元写真と同じにし、JPEG品質98%を基本として再圧縮劣化を抑える。
- [x] WebGPU／WASMと処理時間を表示する。
- [x] R2やSupabaseの本番データ構造を変更せず、ローカル処理を動作確認する。
- [ ] 実画像を使って品質、モデル取得時間、処理時間、メモリを測る。
- [ ] 対象となるiPhone実機でWebGPU／WASMの動作を確認する。
- [ ] 囲み指定だけで境界を補えない写真の割合を測り、残す／消すブラシの必要性を判断する。

### Phase 2: 保存とプレビュー

- 原画像と白背景版をR2へ別保存する。
- マイグレーションを追加する。
- 原画像／白背景版の比較・選択UIを実装する。
- 処理失敗時の再試行と原画像フォールバックを実装する。

### Phase 3: Square連携

- 選択された画像版をSquareへ送るようにする。
- 選択変更をSquare未反映として扱う。
- 「Squareを更新」が押された時だけSquare画像を差し替える。
- 既存の写真削除、論理削除、同期状態のテストを拡張する。

## 参照資料

- [Cloudflare Images: Features（`segment=foreground`）](https://developers.cloudflare.com/images/optimization/features/)
- [Cloudflare Images: Workers binding](https://developers.cloudflare.com/images/optimization/binding/)
- [Cloudflare Images: Pricing](https://developers.cloudflare.com/images/pricing/)
- [Cloudflare Images: R2へ変換結果を保存するチュートリアル](https://developers.cloudflare.com/images/tutorials/optimize-user-uploaded-image/)
- [ONNX Runtime Web](https://onnxruntime.ai/docs/tutorials/web/)
- [ONNX Runtime Web: WebGPU](https://onnxruntime.ai/docs/tutorials/web/ep-webgpu.html)
- [U-2-Net公式リポジトリ](https://github.com/xuebinqin/U-2-Net)
- [MobileSAM公式リポジトリ](https://github.com/ChaoningZhang/MobileSAM)
- [AnyLabeling用MobileSAM ONNXモデル](https://huggingface.co/vietanhdev/segment-anything-onnx-models)
- [Safari 26のWebGPU対応](https://webkit.org/blog/17333/webkit-features-in-safari-26-0/)
- [IMG.LY background-removal-js](https://github.com/imgly/background-removal-js)
- [BRIA RMBG-2.0 model card](https://huggingface.co/briaai/RMBG-2.0)
- [remove.bg API](https://www.remove.bg/a/api-docs)
- [Cloudinary background removal](https://cloudinary.com/documentation/background_removal)
- [Square CreateCatalogImage](https://developer.squareup.com/reference/square/catalog-api/CreateCatalogImage)
