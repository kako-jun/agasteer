# データ永続化とストレージ

Agasteerのデータ永続化スキーマについて説明します。

## LocalStorage

### 用途

設定情報、グローバル状態、リポジトリ単位の同期状態の保存

### キー定義

`agasteer`（単一キーに全データをJSONで保存）

### データ構造

```json
{
  "settings": {
    "token": "ghp_xxxxxxxxxxxxxxxxxxxxxxxxxxxx",
    "repoName": "yamada/my-notes",
    "theme": "yomi",
    "toolName": "Agasteer",
    "locale": "ja",
    "hasCustomFont": false,
    "hasCustomBackgroundLeft": false,
    "hasCustomBackgroundRight": false,
    "backgroundOpacityLeft": 0.1,
    "backgroundOpacityRight": 0.1
  },
  "globalState": {
    "tourShown": false,
    "saveGuideShown": false,
    "pwaInstallDismissedAt": 1703000000000
  },
  "byRepo": {
    "yamada/my-notes": {
      "isDirty": false,
      "lastKnownCommitSha": "a1b2c3d4...",
      "lastPulledPushCount": 12,
      "pushInFlightAt": 1703000000000
    },
    "yamada/other-repo": {
      "isDirty": false,
      "lastKnownCommitSha": "f6e5d4c3..."
    }
  }
}
```

**注意**: コミット時のユーザー名とメールアドレスは固定値（`agasteer` / `agasteer@example.com`）を使用するため、設定に含まれません。

#### `settings`

リポに依存しないユーザー設定。GitHubトークン、接続先リポ名、テーマ、ロケール、カスタムフォント/背景のフラグ、自動Pushの間隔（`autoPushIntervalSec`）とリモート確認の間隔（`remoteCheckIntervalMin`。#346）など。

#### `globalState`

リポに依存しないUI状態。ツアー表示済みフラグ、保存ガイド表示済みフラグ、PWAインストールバナー却下時刻など。

#### `byRepo`

**リポジトリ単位の同期状態**（#131で導入）。キーは `"<owner>/<repo>"`。

| フィールド            | 型                  | 説明                                                                   |
| --------------------- | ------------------- | ---------------------------------------------------------------------- |
| `isDirty`             | boolean             | 未保存の変更があるか（起動時のダーティ復元用）                         |
| `lastKnownCommitSha`  | string \| null      | 最後にリモートと同期したHEAD commit SHA（stale検出用）                 |
| `pushInFlightAt`      | number \| undefined | Push API呼び出し中のタイムスタンプ（スリープ時のレスポンス消失検出用） |
| `lastPulledPushCount` | number \| undefined | 最後にPullしたときのpushCount（統計復元用）                            |

`pushInFlightAt` は飛行中でない場合は JSON から **欠損** する（`null` ではなく undefined のため）。サンプルでは飛行中の時刻を示している。

リポを切り替えると、`currentRepoKey`（`getSyncTarget(settings).key`。保存値が `owner/repo` でも URL でも GitHub では `owner/repo` を入力の大文字小文字のまま。認識できない値は生の値）から対応するスロットが読み書きされる。キーは `RepoKey`（ブランド型）で、`byRepo` の添え字・IndexedDB 名・キャッシュキーはこれだけを使う（#378・[gitlab-design.md](./gitlab-design.md) §1.9・§2.3）。別リポの同期状態は維持されるため、戻ってきたときに差分Pullを再利用できる。

`metadata.notes` / `metadata.leaves` は件数に比例して増えるため localStorage には保存せず、IndexedDB の `agasteer/metadata` に保存する。

- 起動時に同期先（`settings.repoName`）が未設定の場合、`getPersistedDirtyFlag()` は `false` を返す（dirty復元はスキップ）。ユーザーが設定画面からリポを指定した後に改めて per-repo slot が参照される。
- 起動直後にアプリは eager に `setCurrentRepo(getSyncTarget(settings).key)` を呼んで per-repo DB を開く。設定画面を開く前にノート/リーフ一覧を表示するためで、遅延オープンにするとホーム画面表示までブロックされるためこの方式を採用している。

### 保存タイミング

- 設定画面での入力時に即座に反映
- `lastKnownCommitSha` / `isDirty` / `pushInFlightAt` は対応する状態変更時に自動保存
- `lastKnownCommitSha` は、キャッシュ（notes / leaves / アーカイブ）の保存が成功した後にも、保存したタブのメモリの値を書く（#332 F）。複数タブで内容と基準が別のタブ由来になるのを防ぐ。詳細は [push-pull.md](./sync/push-pull.md) の「複数タブ」

### 信頼性とデバッグ（#208）

#### JSON parse 失敗時の corrupt 退避

`loadStorageData()` は `localStorage.getItem('agasteer')` の `JSON.parse` が失敗した場合、
**raw 値を `agasteer-corrupt-<timestamp>-<random>` という別キーに退避してから** デフォルト値で起動する。
退避に成功した場合は `agasteer` もデフォルト値で置き換えるので、同じ破損値の退避が読み込みのたびに増えることはない。
従来は `catch {}` で握りつぶしていたため「初回起動と区別がつかない silent fallback」が発生し、
ヒント再表示や token/repoName 消失のように見える現象の真因が追えなかった。

`<random>` は 4 文字の base36 ランダム suffix。同一ミリ秒に複数回 throw した場合の
キー衝突で前回 raw を失わないために付与する。

退避後は `console.error` でログを残し、開発者ツールから raw を取り出せる:

```js
// devtools コンソールで:
Object.keys(localStorage).filter((k) => k.startsWith('agasteer-corrupt-'))
```

退避自体が quota 等で失敗した場合は、読み込み時には `agasteer` を置き換えず、退避に失敗したことをログに残す。
ただし通常の保存は止めないため、次に何かが保存されると壊れた raw は上書きされる。自動 GC は入れていないため、
症状解析後に手動でキーを削除してよい。

#### token 暗号化中の race 解消

`saveSettings()` は token が新規入力されたとき暗号化を非同期で行うが、従来は `token: ''` を
先に保存してから暗号化結果を上書き保存する 2 段階方式だった。これにより、暗号化完了前に
タブ終了 / クラッシュ / 後続 save race が起きると **「repoName はあるが token だけ空」**
という中間状態が残ることがあった。

現在は **既存の暗号文を維持したまま暗号化を進め、完了後にまとめて commit する**:

- 新しい token が old token と同一なら何もしない
- 異なる場合、暗号化が完了するまで storage には old encrypted token が残る
- 完了後にまとめて save → token が空になる中間状態がなくなる

#### decryptToken 失敗時の診断ログ

`decryptToken()` は復号失敗時に従来通り `''` を返す（呼び出し側の互換性維持）が、
**「未設定（getItem が null や空文字）」と「復号失敗（暗号文があるが鍵 / WebCrypto エラー）」**
を区別できるよう、失敗時に
`console.warn('Token decrypt failed; treating as unset (re-input required)', { reason })`
を出す。次に同様の症状が起きたとき切り分けに使える。

**注意（セキュリティ）**: `reason` には WebCrypto/DOMException の `error.message` を入れているが、
ここに **暗号文・鍵・IV/Salt のバイト列・トークン本体は絶対に含めない**。将来の改修でも
`reason` フィールドは「失敗の種類」（例: 'OperationError', 'InvalidAccessError'）程度に
留め、機微情報を載せないこと。

---

## IndexedDB

### 用途

ノート・リーフと同期 metadata のキャッシュ、およびリポに依存しないユーザーアセット（フォント・背景画像）の保存。

### データベース構成（#131以降、リポ単位の名前空間化）

IndexedDBは**リポジトリ単位のDB**、**共有DB**、**metadata DB**の3系統に分かれる。

#### metadata DB

- **名前**: `agasteer/metadata`（バージョン1）
- **オブジェクトストア**: `byRepo`（キーは `owner/repo`、値は GitHub の home metadata と同形の `Metadata`）
- **用途**: 起動時の同期済み metadata 復元。変更時はリポごとの書き込みを直列化する
- **アクセサの分離**: DB 定義・読み書き（`openMetadataDb`/`readMetadata`/`writeMetadata`/`flushPersistedMetadata`/`getPersistedMetadata`/`setPersistedMetadata`）は `src/lib/data/metadata-storage.ts` に分離（storage.ts は per-repo/共有DBの定義のみ、#295）

#### リポ単位DB（per-repo DB）

- **名前**: `agasteer/db/<sanitized>`（`<sanitized>` は `owner/repo` の `/` を `__` に置換したもの。例: `agasteer/db/kako-jun__notes`）
- **用途**: そのリポから取得したノート・リーフのキャッシュ
- **切り替え**: 同期先の保存キーが変わると旧DBを `close()` し、新しいキーから生成したDBを `open()` する（`rehydrateForRepo()`）。綴りだけ違う同じリポ（`.git`・末尾 `/`・`http`・ホストの大文字）への変更は切替にしない
- **オブジェクトストア**:
  - `notes`: ノートデータ（Home用）
  - `leaves`: リーフデータ（Home用）
  - `archiveNotes`: ノートデータ（Archive用）
  - `archiveLeaves`: リーフデータ（Archive用）
  - `mediaPending`: メディアのアップロード待ちキュー（#242）
  - `mediaCache`: 取得済みメディアのLRUキャッシュ（#242）
- **DBバージョン**: 2（#242 で `mediaPending`/`mediaCache` を追加。v1→v2 は store 追加のみの後方互換移行で、既存データは変更しない）
- **アクセサの分離**: メディア用 store のアクセサは `src/lib/data/media-storage.ts` に分離（storage.ts には store 定義のみ）。値に ArrayBuffer を含むため JSON ラウンドトリップ（`toPlain`）を通さず structured clone で保存する

#### オフラインリーフDB

- **名前**: `agasteer/offline`（版 1、ストア `offline`）
- **用途**: オフラインリーフ。リポに依存せず端末で 1 つ（#325。詳細は [special/offline.md](./special/offline.md)）
- 以前の版が per-repo DB に作った `offline` ストアは、期間限定の移行（2027-03-01 以降に削除）が内容を移す。新しく作る per-repo DB にはこのストアを作らない

#### 共有DB（shared DB）

- **名前**: `agasteer/shared`
- **用途**: リポに依存しないユーザーアセットと、バグレポート用診断ログを保存する
- **DBバージョン**: 2（#317 で `diagLog` を追加。v1→v2 は store 追加のみの後方互換移行）
- **オブジェクトストア**:
  - `fonts`: カスタムフォントデータ
  - `backgrounds`: カスタム背景画像データ
  - `diagLog`: バグレポート用診断ログ（#317。keyPath `id` の自動採番、300件・200KBまで古い順に切り捨て）。store 定義のみ `storage.ts`、アクセサは `src/lib/diagnostics/log-store.ts`。詳細は [bug-report.md](./bug-report.md)

#### 設計意図（#131）

- リポを切り替えても、前に開いたリポのキャッシュとSHAがそのまま残る
- 初めて開くリポはDBが空 → `lastKnownCommitSha=null` となり、自然に初回フルPullが走る
- 以前開いたリポはキャッシュとSHAが残っているため、差分Pullが効く
- アーカイブのキャッシュ（`archiveNotes` / `archiveLeaves`）もリポ切替では消さない（#332 C）。切替でリセットするのはメモリ上のアーカイブだけ。未 Push のアーカイブ移動はキャッシュにしか残らず、DB がリポごとなので別リポの内容は混ざらない

### データ構造

#### `notes` オブジェクトストア

| フィールド | 型      | 説明                                     |
| ---------- | ------- | ---------------------------------------- |
| id         | string  | UUID（主キー）                           |
| name       | string  | ノート名                                 |
| parentId   | string? | 親ノートのID（ルートノートの場合は省略） |
| order      | number  | 並び順                                   |

**例:**

```json
[
  {
    "id": "550e8400-e29b-41d4-a716-446655440000",
    "name": "仕事",
    "order": 0
  },
  {
    "id": "6ba7b810-9dad-11d1-80b4-00c04fd430c8",
    "name": "プロジェクトA",
    "parentId": "550e8400-e29b-41d4-a716-446655440000",
    "order": 0
  }
]
```

#### `leaves` オブジェクトストア

| フィールド | 型      | 説明                                                         |
| ---------- | ------- | ------------------------------------------------------------ |
| id         | string  | UUID（主キー）                                               |
| title      | string  | リーフタイトル                                               |
| noteId     | string  | 所属ノートのID                                               |
| content    | string  | Markdownコンテンツ                                           |
| updatedAt  | number  | 最終更新タイムスタンプ（Unix time）                          |
| order      | number  | 並び順                                                       |
| blobSha    | string? | Git blob SHA（Pull時にTree APIから取得。差分Pull判定に使用） |

**例:**

```json
[
  {
    "id": "7c9e6679-7425-40de-944b-e07fc1f90ae7",
    "title": "会議メモ",
    "noteId": "6ba7b810-9dad-11d1-80b4-00c04fd430c8",
    "content": "# 会議メモ\n\n## 議題\n- ...",
    "updatedAt": 1703000000000,
    "order": 0,
    "blobSha": "a1b2c3d4e5f6..."
  }
]
```

#### `mediaPending` オブジェクトストア（#242）

メディア添付のアップロード待ちキュー。添付時にまず enqueue し、`uploadMedia` はここで即返す（#247）。実アップロードはオンラインなら背景で直列実行し、失敗/オフライン時は `online` イベントで古い順にリトライする（`retryPendingUploads()`）。enqueue 時点で URL・実体が IndexedDB に永続化されるため、挿入した記法は（アップロード完了前にアプリを閉じても・リーフを切り替えても）孤児化しない。

メディア同期層からの IndexedDB 操作（enqueue・dequeue・キャッシュ読み書き・リトライの getAll）はすべて `raceWithTimeout`（`media/timeouts.ts`、10 秒）で有限化している（#261）。IndexedDB のハング（Safari プライベートモード・storage pressure・別タブの versionchange ブロック等）は request が settle しないまま止まるため、無期限 await のままだと背景アップロードチェーンの恒久停止（#252 と同型の head-of-line blocking）や `retryPendingUploads` の in-flight ガードの立ちっぱなし（pending キューが永遠にドレインできない）に化ける。タイムアウトしても元の IDB 操作はキャンセルされず裏で継続するが、ローカル操作なので直列化（409 回避）は壊れず、遅延完了しても冪等（delete の遅延実行は内容アドレス dedup が回収、put の遅延実行は同キー上書き）。なお File の実体を読めない場合（Flatpak 等サンドボックスのドラッグ/貼り付けで `file.arrayBuffer()` が NotFoundError になる等）は IndexedDB と無関係なので `storage_failed` ではなく `file_unreadable` を返し、「ファイル選択ボタンから追加してください」と案内する（#354）。`storage_failed` は IDB 書き込み失敗・タイムアウトのみを指す。このため `storage_failed` は「何も永続化されなかった」ことを保証しない: enqueue のタイムアウト後に書き込みが遅延成立すると、URL 未挿入のアイテムがリトライでアップロードされうる（データ喪失ではなく軽微なストレージリーク。メディアライブラリに「未参照」として現れ削除できる。同じファイルを添付し直せば内容アドレスにより同一 URL に収束し、そのまま参照済みになる）。

| フィールド | 型          | 説明                                                            |
| ---------- | ----------- | --------------------------------------------------------------- |
| filename   | string      | 確定ファイル名 `{YYYYMMDD}-{hash8}-{sanitized}.{ext}`（主キー） |
| url        | string      | 確定 raw URL（内容 SHA-256 から即時確定）                       |
| data       | ArrayBuffer | ファイル内容                                                    |
| size       | number      | バイト数                                                        |
| mimeType   | string      | MIMEタイプ（`File.type` 由来。空文字のこともある）              |
| enqueuedAt | number      | enqueue 時刻（リトライ順序用）                                  |

#### `mediaCache` オブジェクトストア（#242）

認証付きで取得したメディアの LRU キャッシュ。総量上限 200MB、1件 20MB 超はキャッシュせずオンデマンド取得。解決順は pending → cache → 認証 fetch（`resolveMedia()`）。

| フィールド     | 型          | 説明                           |
| -------------- | ----------- | ------------------------------ |
| url            | string      | raw URL（主キー）              |
| data           | ArrayBuffer | ファイル内容                   |
| size           | number      | バイト数                       |
| lastAccessedAt | number      | 最終アクセス時刻（LRU 判定用） |

### 保存タイミング

- ノート/リーフの作成・削除・編集時（**デバウンス方式**: 最後の操作から1秒後に保存）
- オフラインリーフの変更時（デバウンスせず毎回保存。詳細は [special/offline.md](./special/offline.md)）
- 背景化・ページ離脱時（#325。下記）
- ドラッグ&ドロップによる並び替え時
- Push実行前（保留中の保存を即座に実行）

#### 自動保存のデバウンス機構

ユーザー操作（キー入力、クリック、タッチ、スクロール、マウス移動）を検知し、最後の操作から1秒間無操作が続いた場合にIndexedDBへ保存します。

**動作フロー:**

1. `updateLeaves()` / `updateNotes()` 呼び出し → Svelteストア即座更新 + 保存フラグON
2. ユーザー操作検知 → タイマーリセット（1秒にリスタート）
3. 1秒間無操作 → IndexedDBへ一括保存
4. Push実行時 → 保留中の保存を強制フラッシュ

**保存に失敗したとき（#332 E）:** 保留フラグを戻し、次の操作・背景化・離脱・Pull 開始・Push 実行のいずれかで再試行する（タイマーは張らないので、失敗し続けても 1 秒ごとには繰り返さない）。ストアを置き換えたとき（Pull がストアを空にした後と失敗した後はノート/リーフ、リポ切替はアーカイブを含む全部）は、保留を取り下げ、置き換え前に始めた保存の失敗も再試行しない。空や部分的なストアでキャッシュを全置換しないため。

**限界（#332 E）:** 保存の失敗は再試行の間、コンソールにしか出ない（利用者への通知は未対応）。保存先が書けない状況（容量不足など）では、Pull 開始時に直前の編集を保存できず、Pull が失敗したときの復元（バックアップ）にその編集が入らない。Pull 自体を止めると、Pull の保存も失敗する状況で行き詰まるので、止めない。

#### 背景化・ページ離脱時の保存（#325）

`visibilitychange`（hidden）・`pagehide`・`beforeunload` で、`setupLeaveSave()` が次を実行する。

1. `flushAllEditors()` で、IME 変換中のためストアに届いていない入力を反映する
2. 未完了のオフラインリーフの書き込みを書き直す
3. ノート/リーフの保留中の保存を実行する

ノート/リーフの保存はストアの内容で全置換するため、ストアが空・部分的な間は 3 を行わない（保留は残る）。対象は、Pull の取得中、リポ切替（rehydrate）中、第1優先の取得前（`isFirstPriorityFetched=false`。Pull 失敗でストアを空にした後を含む）。Pull のロック中でも、競合の解決中（`isResolvingConflict()`。起動時の比較・確認を含む）はキャッシュを消す前でストアが揃っているので、保存する（#321）。この制限は背景化・離脱時の保存にだけ適用し、デバウンスの保存には適用しない。

保存は非同期のため、直後にプロセスが強制終了された場合の完了は保証できない。取りこぼす時間を縮めるための対策。

#### `fonts` オブジェクトストア

| フィールド | 型          | 説明                                       |
| ---------- | ----------- | ------------------------------------------ |
| name       | string      | フォント名（常に'custom'）                 |
| data       | ArrayBuffer | フォントファイルのバイナリデータ           |
| type       | string      | MIMEタイプ（例: 'font/ttf', 'font/woff2'） |

**仕様:**

- **同時保存数**: 1つのみ（固定キー `'custom'` で上書き保存）
- **保存タイミング**: フォント選択時
- **削除タイミング**: 「デフォルトに戻す」ボタン押下時
- **設定フラグ**: `Settings.hasCustomFont` (boolean) をLocalStorageに保存
  - フォント適用時に `true` を設定
  - フォント削除時に `false` を設定
  - アプリ起動時、`true`の場合はIndexedDBからフォントを読み込んで適用

#### `backgrounds` オブジェクトストア

| フィールド | 型          | 説明                                          |
| ---------- | ----------- | --------------------------------------------- |
| name       | string      | 固定キー: 'custom-left' または 'custom-right' |
| data       | ArrayBuffer | 画像ファイルのバイナリデータ                  |
| type       | string      | MIMEタイプ（例: 'image/jpeg', 'image/png'）   |

**仕様:**

- **同時保存数**: 左右それぞれ1つ（固定キー `'custom-left'`, `'custom-right'` で上書き保存）
- **保存タイミング**: 背景画像選択時
- **削除タイミング**: 「クリア」ボタン押下時
- **設定フラグ**: LocalStorageに以下を保存
  - `Settings.hasCustomBackgroundLeft` (boolean) - 左ペインの背景画像適用状態
  - `Settings.hasCustomBackgroundRight` (boolean) - 右ペインの背景画像適用状態
  - `Settings.backgroundOpacityLeft` (number, デフォルト: 0.1) - 左ペインの透明度
  - `Settings.backgroundOpacityRight` (number, デフォルト: 0.1) - 右ペインの透明度
  - アプリ起動時、フラグが`true`の場合はIndexedDBから画像を読み込んで適用

---

## GitHub（リモートリポジトリ）

### 保存対象

- 全ノート（Home + Archive）
- 全リーフのMarkdownファイル
- メタデータファイル（`metadata.json`）

### ファイルパス構造

```
.agasteer/
  ├── notes/                     ← Homeワールド
  │   ├── metadata.json          ← メタデータファイル
  │   ├── .gitkeep
  │   ├── ノート名1/
  │   │   ├── .gitkeep
  │   │   ├── サブノート名/
  │   │   │   ├── .gitkeep
  │   │   │   └── リーフタイトル.md
  │   │   └── リーフタイトル.md
  │   └── ノート名2/
  │       ├── .gitkeep
  │       └── リーフタイトル.md
  └── archive/                   ← Archiveワールド
      ├── metadata.json          ← アーカイブ用メタデータ
      ├── .gitkeep
      ├── アーカイブノート/
      │   ├── .gitkeep
      │   └── リーフタイトル.md
      └── standalone.md          ← リーフ単体のアーカイブ
```

**例:**

```
.agasteer/
  ├── notes/
  │   ├── metadata.json
  │   ├── .gitkeep
  │   ├── 仕事/
  │   │   ├── .gitkeep
  │   │   ├── プロジェクトA/
  │   │   │   ├── .gitkeep
  │   │   │   └── 会議メモ.md
  │   │   └── TODO.md
  │   └── プライベート/
  │       ├── .gitkeep
  │       └── 買い物リスト.md
  └── archive/
      ├── metadata.json
      ├── .gitkeep
      └── 旧プロジェクト/
          ├── .gitkeep
          └── 古いメモ.md
```

### metadata.json の構造

ノート・リーフのメタ情報（ID、並び順、更新日時）と統計情報を保存します。

```json
{
  "version": 1,
  "pushCount": 42,
  "notes": {
    "仕事": {
      "id": "550e8400-e29b-41d4-a716-446655440000",
      "order": 0
    },
    "仕事/プロジェクトA": {
      "id": "6ba7b810-9dad-11d1-80b4-00c04fd430c8",
      "order": 0
    }
  },
  "leaves": {
    "仕事/プロジェクトA/会議メモ.md": {
      "id": "7c9e6679-7425-40de-944b-e07fc1f90ae7",
      "updatedAt": 1703000000000,
      "order": 0
    }
  }
}
```

#### フィールド説明

| フィールド  | 型     | 説明                                              |
| ----------- | ------ | ------------------------------------------------- |
| `version`   | number | メタデータのバージョン（現在は常に1）             |
| `pushCount` | number | GitHub Pushの累積回数（統計情報）                 |
| `notes`     | object | ノートのメタ情報（パス → {id, order}）            |
| `leaves`    | object | リーフのメタ情報（パス → {id, updatedAt, order}） |

#### pushCount フィールド

- **用途**: アプリの使用状況を可視化する統計情報
- **更新タイミング**: 毎回Pushする際に自動的にインクリメント
- **表示場所**: ホーム画面の右下に表示
- **初期値**: 0（存在しない場合はフォールバック）

**動作:**

1. Push前に既存の `metadata.json` から `pushCount` を取得
2. `pushCount + 1` を新しい `metadata.json` に保存
3. Push成功後にcommit SHAを `lastKnownCommitSha` ストアに保存（stale検出用）
4. Push成功後にリモートから最新の `pushCount` を取得して `lastPulledPushCount` ストアを更新（統計表示用）
5. Pull時も `pushCount` を取得して `lastPulledPushCount` に保存、commit SHAを `lastKnownCommitSha` に保存
6. ホーム画面で `lastPulledPushCount` として表示

### 同期タイミング

- **Push:** 保存ボタン押下時、自動Push（ダーティ状態で設定した間隔の無操作。既定42秒）
- **Pull:** 初回起動時、Pullボタン押下時、自動Pull（stale検出かつローカルがクリーンな場合）

**重要:** 設定情報（LocalStorage）はGitHubには同期されません。

### メディアリポジトリ（#242）

メディア添付は notes リポとは**別のプライベートリポ** `{owner}/{repoName}-media` に保存する（`src/lib/api/media.ts`。本体は `src/lib/api/media/` の `config.ts`・`upload.ts`・`fetch-cache.ts` に分け、`media.ts` は入口として再公開する。#417。同期先への通信は `src/lib/api/remote/` の `MediaRemote` 経由。#383）。Push/Pull フローとは独立したサブシステム。GitLab は同じ namespace の private プロジェクト `{project}-media` に保存する（下の「GitLab」。#383 PR 11b）。

- **lazy 作成**: 初回アップロード時に `ensureMediaRepo()` が存在確認し、404 なら `POST /user/repos`（`private: true`, `auto_init: true`）で作成
- **ファイル名**: `{YYYYMMDD}-{hash8}-{sanitized名}.{ext}`（リポルート直下）。hash8 は内容 SHA-256 の先頭8桁で、同名＝同内容として dedup する
- **raw URL**: `https://raw.githubusercontent.com/{owner}/{repoName}-media/main/{filename}` を確定識別子として本文に埋め込む
- **取得**: raw URL への直接 fetch は private リポでは通らないため、URL をパースして Contents API（`Accept: application/vnd.github.raw`）を認証付きで叩く（`fetchMedia()`/`resolveMedia()`）
- **raw URL パースの厳格化**: `parseRawMediaUrl()` は repo の `-media` サフィックス必須・branch `main` 固定・path はルート直下の安全文字 1 セグメントのみを受ける（本機能が生成する URL の構造的不変条件。パストラバーサル・任意リポへの認証付き fetch を構造的に封じる）
- **検証**: 形式ホワイトリスト（png/jpg/jpeg/gif/webp/svg/mp4/webm/mp3/m4a/ogg/wav/zip）と 100MB 上限をこの層で強制
- **GitLab**（#383 PR 11b。詳細は `gitlab-design.md` §4.12）: lazy 作成は `POST /projects`（ノートのプロジェクトの `namespace.id`・`visibility: private`・`initialize_with_readme: true`。失敗したら `GET /projects/:id` で存在を確かめ直す）。アップロード・削除は Commits API の `create`・`delete` 1 件。本文に埋め込む URL は `https://gitlab.com/{ns…}/{project}-media/-/raw/main/{filename}` で、取得は `files/:file/raw?ref=<既定ブランチ>` に読み替える。URL のホストで同期先を決め、その同期先のトークン（GitHub は `token`、GitLab は `gitlabToken`）があるときだけ取りに行く。履歴は畳まない（削除したメディアも容量に残る。設定のメディアの項目に一言と容量の目安）。一覧の大きさは GitLab の tree が返さないので表示しない

---

## テーマシステム

### CSS変数ベースのテーマ

`:root`要素の`data-theme`属性で切り替え。各テーマはCSS変数（`--bg-primary`, `--bg-secondary`, `--text-primary`, `--text-secondary`, `--accent-color`, `--border-color`）を定義します。

### テーマの適用

`applyTheme()`関数で`:root`要素に`data-theme`属性を設定。テーマ変更時はエディタも再初期化してスタイルを反映します。

### エディタテーマ

CodeMirrorの`EditorView.theme()`でエディタ専用のテーマを定義。背景色、カーソル色、選択範囲色、ガター色などをアプリテーマに合わせて設定します。
