## 未保存変更の確認機能

### 概要

GitHubにPushされていない変更がある状態で、データを失う可能性のある操作を行う際に確認ダイアログを表示します。

### ダーティフラグ管理

#### isDirtyストア

GitHubにPushされていない変更があるかどうかを追跡するストア。LocalStorageに永続化することで、PWA強制終了後も未保存状態を検出できます。

**LocalStorage永続化の目的:**

PWAがOSによってバックグラウンドで強制終了された場合、`beforeunload`イベントが発火しません。この場合、メモリ上の`isDirty`フラグは失われますが、LocalStorageに永続化することで、再起動後も未保存状態を検出できます。

#### ダーティが検出されるタイミング

スナップショット比較方式により、以下のタイミングで自動的に差分が検出されます：

1. **ノート更新時**: `updateNotes()`関数内で`updateHomeDirtyIds()`が自動実行
2. **リーフ更新時**: `updateLeaves()`関数内で`updateHomeDirtyIds()`が自動実行

これらの関数は現在の状態と`lastPushedNotes`/`lastPushedLeaves`を比較し、変更があれば`dirtyNoteIds`/`dirtyLeafIds`に追加します。

**対象操作:**

- ノート/リーフの作成、削除、名前変更
- リーフのコンテンツ編集
- ノート/リーフのバッジ変更（badgeIcon, badgeColor）

**注意:** 並び替え（`order`変更）は `dirtyNoteIds`/`dirtyLeafIds` には追加されないが、Push時は `notes.value`/`leaves.value` を全件送信するため、並び替え結果は確実にGitHubに反映される。ただし並び替え時は `handleDropNote`/`handleDropLeaf` 内で `isStructureDirty.value = true` が立つため、Pushボタンの赤丸は正しく表示される。

#### ダーティフラグがクリアされるタイミング

1. **Push成功時**: GitHubへの保存が完了
2. **Pull成功時**: GitHubと同期が完了

### 確認ダイアログの表示

#### 1. アプリ起動時（初回Pull）

アプリ起動時は「自動的にPullボタンを押す」のと同じです。handlePull内でダーティチェック、staleチェックが行われます。

**handlePull関数のパラメータ:**

- **isInitialStartup**: trueの場合、確認ダイアログのメッセージが起動時用に変わる
- **onCancel**: 確認ダイアログでキャンセルした時に呼ばれるコールバック

**起動時のキャンセル動作:**

- 操作ロックを解除
- IndexedDBからノート・リーフを読み込んでストアに設定
- URLから状態を復元
- これにより、PWA強制終了後でもローカルの変更を保持して継続編集が可能

#### 2. Pullボタンクリック時

Pullボタンと初回Pullは同じhandlePull関数を使用します。ダーティチェックとstaleチェックを行い、必要に応じて確認ダイアログを表示します。

**処理フロー:**

1. 交通整理: Pull/Push中またはアーカイブロード中は不可
2. ロック取得（isPulling = true）
3. Staleチェック（up_to_date かつ Pull完了済みかつ端末の内容が complete なら「変更なし」通知で早期リターン、#152・#332 B）
4. 未保存の変更がある場合は確認ダイアログ（実Pullが走るパスのみ）
5. Pull実行

**確認ダイアログ:**

- **ダイアログタイプ**: Modal.svelteベースの既存モーダル
- **メッセージ（通常・3択）**: 「未保存の変更があります。Pullすると上書きされます。」
  - 「Pullでローカルを上書き」（primary。比較できたときは重なった項目（と連動する項目）だけがリモートの内容になり、それ以外の手元の変更は残る。判定できないとダイアログが伝えたときは全部上書き。#360 T27、[push-pull.md](./push-pull.md#pull-で上書きは衝突した範囲だけをリモートに360-t27)）/ 「Pushでリモートを上書き」（secondary）/ 「キャンセル」（cancel）
  - ボタンは縦並びレイアウト
  - リモートに変更がある（stale）ときは、先に共通の基準からの3方向比較をする。重ならなければダイアログを出さずにマージして通知する。3択ダイアログを出すのは、重なる（競合の一覧を詳細欄に出す）か判定できない（理由を出す）ときだけ（#321、[push-pull.md](./push-pull.md#競合時の3方向マージ321)）
- **メッセージ（起動時・2択）**: 「前回の編集内容がGitHubに保存されていません。Pullすると失われます。Pullしますか？」
  - 起動直後はまだPullしていないためPush不可。従来通りOK/キャンセルの2択

#### 3. ページ離脱時（ブラウザ標準ダイアログ）

タブを閉じる、リロード、外部サイトへの移動時に`beforeunload`イベントで確認ダイアログを表示。

- **ダイアログタイプ**: ブラウザ標準の確認ダイアログ
- **メッセージ**: ブラウザが自動生成（「変更が保存されていない可能性があります」など）

### 視覚的なフィードバック

#### 保存ボタンへのダーティマーク

未保存の変更がある場合、保存ボタンに赤い丸印（notification badge）を表示。

| 項目     | 値               |
| -------- | ---------------- |
| 表示位置 | 保存ボタンの右上 |
| サイズ   | 8x8px            |
| 色       | #ef4444（赤色）  |
| 形状     | 円形             |

### アプリ内ナビゲーションは制限されない

このアプリは編集時に自動的にIndexedDBに保存されるため、アプリ内のナビゲーション（ホーム、ノート、リーフ間の移動）ではデータが失われません。

**確認が不要な操作:**

- ホームへの移動
- ノート/リーフの選択
- ブラウザの戻る/進むボタン
- ノート/リーフの作成、削除、名前変更、並び替え

**確認が必要な操作:**

- **Pull実行**: GitHubのデータでIndexedDBを上書きするため
- **ページ離脱**: ブラウザのタブを閉じる、リロード、外部サイトへの移動

ダーティフラグは「GitHubにPushしていない」という意味であり、GitHubとの同期を失う操作のみ確認が必要です。

### 動作フロー

#### 通常フロー

1. **リーフを編集** → `updateLeaves()`で差分検出 → `dirtyLeafIds`に追加 → LocalStorageに永続化 → 保存ボタンに赤い丸印表示
2. **Pushボタンをクリック** → Push実行 → 成功時に `setLastPushedSnapshot()` → `clearAllChanges()` → LocalStorageから削除 → 赤い丸印消える
3. **Pull実行** → 各リーフ到着時に`addLeafToBaseline()` → 全完了後に`setLastPushedSnapshot()` → `refreshDirtyState()`（Pull中の編集があれば赤い丸印が残る）
4. **未保存の状態でPullボタンをクリック** → 確認ダイアログ表示
5. **未保存の状態でタブを閉じる** → ブラウザ標準の確認ダイアログ表示
6. **PWA戻るスワイプ** → 戻る操作をブロックし、トーストで警告表示（未保存時は「未保存の変更があります」、クリーン時は「もう一度戻るとアプリを終了します」）。`requestAnimationFrame` で次フレームに遅延させることで、Android Chrome PWAでの描画スキップを回避

#### PWA終了ガード

PWAスタンドアロンモードでは、OSの戻るスワイプでアプリが終了してしまう問題がある。これを防ぐため、履歴スタックにダミーエントリ（終了ガード）を追加する。

**仕組み:**

- `pushExitGuard()` で `{ pwa-exit-guard: true }` をstateに持つ履歴エントリを追加
- `atGuardEntry` フラグで「現在ガードエントリにいる」を追跡
- `popstate` で以下の2パターンを検出:
  1. 後方のエントリからガードに到達（`e.state` にガードキーあり）
  2. ガードにいて前に戻った（`atGuardEntry` フラグで検出）
- ガード検出時はガードを再追加して終了を防止
- トーストで警告（未保存時は `leaf.unsaved`、クリーン時は `pwa.exitWarning`）
- `requestAnimationFrame` で次フレームに遅延（Android Chrome PWAで `pushState` 直後のDOM更新が描画されない問題の回避）

**`atGuardEntry` フラグが必要な理由:**

`popstate` の `e.state` は遷移**先**のstateである。ガードが履歴の最後にある場合（ガード後にアプリ内ナビゲーションがない場合）、戻るスワイプの遷移先はガードの前のエントリであり、`e.state` にガードキーが含まれない。`atGuardEntry` フラグで補完することで、全パターンで正しく検出できる。

#### PWA強制終了フロー

```
PWA強制終了 (isDirty=true のままLocalStorageに残る)
    ↓
PWA再起動
    ↓
onMount: LocalStorageからisDirty=trueを検出
    ↓
確認ダイアログ表示（起動時のため2択）
    ├─ OK → 衝突した範囲だけリモートの内容にする（比較できないときはリモートの最新で全部上書き、ローカル変更は破棄。#360 T27）
    └─ キャンセル → IndexedDBから読み込み、操作可能に（Pushすればローカル変更を保存可能）
```

---

## リーフごとのダーティ追跡

### 概要

リーフ単位で未保存の変更を追跡し、UIに赤丸で表示します。これにより、ユーザーはどのリーフが未保存なのかを一目で把握できます。

### 設計思想

ダーティ判定は**スナップショット比較方式**を採用しています。最後にPush/Pullした状態と現在の状態を比較することで、変更を検出します。

**メリット:**

- 1文字打って1文字消しても、元に戻ればダーティが消える
- フラグの設定忘れ・クリア忘れがそもそも起きない
- ノートと同じ仕組みで一貫性がある

### ストア構成

| ストア           | 説明                                                                   |
| ---------------- | ---------------------------------------------------------------------- |
| dirtyLeafIds     | コンテンツ変更があったリーフIDのSet（スナップショット比較）            |
| dirtyNoteIds     | 構造変更があったノートIDのSet（スナップショット比較）                  |
| isStructureDirty | フォールバック用フラグ（並び替え時、PWA復元時など特殊ケース用）        |
| isDirty          | 全体のダーティ判定（dirtyLeafIds or dirtyNoteIds or isStructureDirty） |

### ヘルパー関数

| 関数名                | 説明                                                                     |
| --------------------- | ------------------------------------------------------------------------ |
| clearAllChanges       | 全変更をクリア（Push成功時、Pullキャンセル時に呼び出し）                 |
| isNoteDirty           | 特定ノート配下のリーフがダーティかどうか                                 |
| setLastPushedSnapshot | スナップショットを保存（ベースライン設定のみ、ダーティクリアは行わない） |
| addNotesToBaseline    | Pull中に到着したノートをベースラインに追加（ノートダーティ誤検出防止）   |
| addLeafToBaseline     | Pull中に到着したリーフをベースラインに追加（行ダーティ誤検出防止）       |
| refreshDirtyState     | ベースラインと現在の状態を比較してダーティフラグを再設定                 |

### UI表示

- **リーフカードの赤丸**: リーフタイトルの横に表示（`dirtyLeafIds.value.has(leaf.id)`）
- **ノートカードの赤丸**: 配下にダーティなリーフがある、または構造変更がある場合に表示

### ダーティ検出のタイミング

1. **ストア更新時**: `updateLeaves()`内で`updateHomeDirtyIds()`が自動実行
2. **差分検出**: 現在のリーフと`lastPushedLeaves`を比較し、コンテンツが異なるリーフを`dirtyLeafIds`に追加

### ダーティがクリアされるタイミング

1. **Push成功時**: `setLastPushedSnapshot()` → `clearAllChanges()`
2. **Pull成功時**: `setLastPushedSnapshot()` → `refreshDirtyState()`（Pull中の編集があれば残る）
3. **Pullキャンセル時**: `setLastPushedSnapshot()` → `clearAllChanges()`
4. **編集を元に戻した時**: スナップショットと同じ状態になれば自動的にクリア

**注意**: `setLastPushedSnapshot()`はベースラインの設定のみを行い、ダーティフラグのクリアは行わない。呼び出し元で適切な関数を呼ぶこと。

---

## スナップショットベースの差分検出

### 概要

ノートやリーフの構造的な変更（作成、削除、移動、名前変更など）を検出するために、最後にPush/Pullした状態のスナップショットと現在の状態を比較します。これにより、どのノートに変更があるかを自動的に特定し、UIに赤丸を表示できます。

### 設計思想

以前は構造変更のたびに手動で`addDirtyNoteId()`を呼び出していましたが、この方式には以下の問題がありました：

- **抜け漏れのリスク**: 21箇所以上に分散した呼び出しで、新機能追加時に漏れる可能性
- **保守性の低下**: 変更箇所が多く、コードレビューが困難
- **一貫性の欠如**: 場所によって呼び出し忘れがあると、UIの表示が不正確に

スナップショットベースの差分検出により、これらの問題を解決しました：

- **一元化**: 差分検出ロジックは`stores/dirty-tracking.ts`に集約（#300でstores.svelte.tsから分割）
- **自動化**: ストア更新時（`updateNotes`、`updateLeaves`等）に自動実行
- **確実性**: 手動呼び出し不要のため、抜け漏れなし

### スナップショット変数

stores/dirty-tracking.tsにモジュールレベルの変数として、Home用とArchive用それぞれのノート・リーフの最終Push/Pull状態を保持します。

### 差分検出のタイミング

差分検出は以下の関数内で自動的に実行されます：

| 関数名              | トリガー              |
| ------------------- | --------------------- |
| updateNotes         | Homeのノート更新時    |
| updateLeaves        | Homeのリーフ更新時    |
| updateArchiveNotes  | Archiveのノート更新時 |
| updateArchiveLeaves | Archiveのリーフ更新時 |

### 検出される変更の種類

#### ノートの変更

| 変更タイプ | 検出方法                           | ダーティになるノート |
| ---------- | ---------------------------------- | -------------------- |
| 追加       | 現在にあり、スナップショットにない | 親ノート             |
| 削除       | スナップショットにあり、現在にない | 親ノート             |
| 名前変更   | `name`の比較                       | 親ノート             |
| バッジ変更 | `badgeIcon`/`badgeColor`の比較     | 親ノート             |
| 移動       | `parentId`の比較                   | 元の親 + 新しい親    |

#### リーフの変更

| 変更タイプ     | 検出方法                           | ダーティになるノート | ダーティになるリーフ |
| -------------- | ---------------------------------- | -------------------- | -------------------- |
| 追加           | 現在にあり、スナップショットにない | 親ノート             | リーフ自体           |
| 削除           | スナップショットにあり、現在にない | 親ノート             | -                    |
| タイトル変更   | `title`の比較                      | 親ノート             | リーフ自体           |
| 移動           | `noteId`の比較                     | 元の親 + 新しい親    | リーフ自体           |
| コンテンツ変更 | `content`の比較                    | -                    | リーフ自体           |
| バッジ変更     | `badgeIcon`/`badgeColor`の比較     | -                    | リーフ自体           |

### スナップショット更新のタイミング

スナップショットは以下のタイミングで更新されます：

1. **Push成功時**: 現在の状態が「最新の同期済み状態」になる → `clearAllChanges()`
2. **Pull成功時（Home）**: GitHubから取得した状態が「最新の同期済み状態」になる → `refreshDirtyState()`
3. **Pull成功時（Archive）**: アーカイブデータが「最新の同期済み状態」になる（Home側のダーティに影響しない）
4. **Pull中（逐次）**: ノート構造到着時に`addNotesToBaseline()`、各リーフ到着時に`addLeafToBaseline()`でベースラインに追加（ダーティ誤検出防止）

### UIへの反映

ノートカードの赤丸表示は以下の2条件のいずれかで表示されます：

- 配下のリーフに変更がある（`dirtyLeafIds.value.has(leafId)`）
- 構造的な変更がある（`dirtyNoteIds.value.has(noteId)`）

リーフカードの赤丸表示：

- リーフに変更がある（`dirtyLeafIds.value.has(leafId)`）

### パフォーマンス考慮

- **検出タイミング**: ストア更新時のみ（定期的なポーリングではない）
- **スコープ**: Home/Archiveそれぞれで独立して検出し、結果を統合
- **ディープコピー**: スナップショット保存時にJSON.parse/stringifyで参照を切る

---

## オフラインリーフと同期レイヤの分離

### 原則

オフラインリーフ（`isOfflineLeaf(id)` で判定されるリーフ）は **GitHub 同期対象外**。ダーティ追跡・スナップショット比較・stale検出のすべての同期レイヤから完全に分離されている。

### 分離のポイント

| レイヤ                 | オフラインリーフの扱い                                                                  |
| ---------------------- | --------------------------------------------------------------------------------------- |
| 状態ストア             | 専用ストア `offlineLeafStore`（`leaves.value` には含めない）                            |
| 編集エントリポイント   | `updateLeafContent` 先頭で `isOfflineLeaf` 判定し `updateOfflineContent` に早期リターン |
| 自動保存               | `writeOfflineLeaf` で変更のたびに IndexedDB へ保存（`leaves` は触らない）               |
| ダーティ追跡           | `dirtyLeafIds`・`lastPushedLeaves` の対象外（`leaves.value` に含まれないため自動的に）  |
| Push対象               | `isLeafSaveable` のフィルタで除外（`leaves.value` に含まれないため実質的に到達しない）  |
| 行単位ダーティマーカー | エディタに拡張を付けない（[行単位ダーティマーカー](../ui/dirty-line-marker.md)）        |
| ガラス効果             | `!isOfflineLeaf(currentLeaf)` 条件で、Pull/Push 中でもオフラインリーフは編集可能        |

### 設計意図

オフラインリーフは GitHub に依存しないローカル専用のメモ。ネットワーク未接続・未設定の状態でも使えるようにするため、同期関連の一切の状態（dirty、stale、lastPushed\*）に影響を与えない。

### アンチパターン

以下は **絶対に行ってはいけない**:

- `leaves.value` にオフラインリーフを混ぜる（Push対象に混入する）
- オフラインリーフ編集時に `dirtyLeafIds` へ追加する（赤丸表示が誤って出る）
- オフラインリーフの状態を `lastPushedLeaves` に含める（リポ切替時のリセット対象が増え管理が複雑化）
- `updateLeafContent` の早期リターンを外す（同期レイヤへの漏れが発生）

将来のリファクタで同期関連の処理を統一したいと思ったとき、オフラインリーフを含めないこと。

---

## 自動Push機能

### 概要

ダーティな状態で無操作が設定した間隔（既定42秒）続くと自動的にGitHubにPushします。これにより、PWA強制終了時のデータ損失リスクを軽減します。

### 設定値

| 設定・定数                                                                | 値                    | 説明                                   |
| ------------------------------------------------------------------------- | --------------------- | -------------------------------------- |
| `Settings.autoPushIntervalSec`                                            | 15〜600秒（既定42秒） | 最後の操作から自動Pushまでの無操作時間 |
| `AUTO_PUSH_INTERVAL_{MIN,MAX,DEFAULT}_SEC`（`src/lib/sync/constants.ts`） | 15 / 600 / 42         | 範囲と既定値の正本                     |
| `AUTO_PUSH_INTERVAL_STEP_SEC`（同上）                                     | 1                     | 設定画面の「−」「+」1回の増減幅        |

間隔は端末ごとの設定（#346。GitHubには同期しない）。1秒ごとの判定のたびに `autoPushIntervalMs(settings.value)`（`src/lib/sync/intervals.ts`）で読むので、保存した次の判定から再起動なしで反映される。短くしたときは経過時間がすでに新しい間隔を超えていれば次の判定で発火し、長くしたときは進捗バーが新しい間隔に対する割合に戻る。補正は `normalizeAutoPushIntervalSec(value, fallback)` に一本化している。

- 数値は整数に四捨五入し、範囲外（負・0・極端に大きい値）は最も近い許容値にする
- 文字列は NFKC で全角を半角にし、前後の空白を除いたうえで、数字だけ（整数または小数。先頭の `-` だけ許す）に限る。空・文字・「20秒」・`+5`・`1e1`・`0x20`・`.5`・`5.` などは不正な値（`-5` のような先頭の負符号は読み、範囲外の数値として下限に補正する）
- 不正な値の行き先は場面で分ける。**入力欄の確定時は直前の保存値に戻す**（打ち間違えで既定値に戻らないように。`fallback` に直前の保存値を渡す）。**保存値そのものが壊れていた場合（読み込み時 `loadSettings`・判定時）は既定値**
- IME 変換中の Enter（`isComposing` / `keyCode` 229）では確定しない
- 入力欄（`IntervalField.svelte`、`type=text` / `inputmode=numeric` のまま）の左右に、常に表示する「−」「+」ボタンがある（#348）。基準は入力欄の下書き（不正なら直前の保存値）で、`normalize(基準 ± 増減幅, 直前の保存値)` の結果を直ちに保存する（値が変わったときだけ。連打で同じ値を二重に保存しない）。最小・最大ではその側のボタンを `disabled` にし、フォーカスは反対側のボタンへ移す。長押しの連続増減はない

切る選択肢はない。リモート確認の間隔とは独立。

進捗計算と発火判定は1秒ごとの interval で行う（`auto-save.svelte.ts`）。

### 最短 15 秒のときの Push の重なりと通信量（#346）

- **UI ロックを持つ Push が同時に 2 本走ることはない**: 自動 Push は `isPushing` / `isPushingBackground` の間は発火しない。このロックは Push 本体の `PUSH_TIMEOUT_MS`（30秒）まで続く。タイマーは発火時に先にリセットされる（`resetAutoPushTimer`）ので、次の発火は早くてもその 15 秒後。
- **タイムアウト直後**: 30 秒のタイムアウトで UI ロックが外れると、最短 15 秒設定では次の自動 Push がほぼ直後に発火しうる（既定42秒より約12秒早い）。このとき前回の Push（orphan）が裏でまだ続いている可能性があるが（着地の手順に入ったあとのタイムアウトだけ。入る前なら #433 で打ち切られ、続きを書かない）、既存の保護で破綻しない。`src/lib/actions/git.test.ts` の「孤立した前回 Push が残ったまま次の自動 Push が来る」で縛っている。
  - orphan がリモートに届いていた場合: 次の Push の preflight の stale 判定で `pushInFlightAt` が期限内なので `tryRescueStalePush` が SHA だけ揃えて救済し、確認ダイアログなしで進む
  - orphan が届いていない場合: 通常どおり進む
  - 遅れて届いた orphan の結果は、`pushInFlightAt` のスロットが別の値なら盲目的に SHA を追従せず、実リモート HEAD を確認して orphan のコミットと確認できたときだけ揃える（SHA の逆流を防ぐ）
- **通信量の見積もり**: 自動 Push 1 回は REST 約 11 回（preflight の stale 確認 2、Push 本体 8（repo・ref・commit・tree 取得・metadata の blob・tree 作成・commit 作成・ref 更新）、成功後の pushCount 取得 1。アーカイブ読込済みなら metadata の blob が +1）。最悪ケースは、15 秒の無操作と 1 回の編集を繰り返し続ける使い方で、Push の所要時間を含めても 1 分あたり最大 4 回。4 回/分 × 約 11 回 × 60 分 = 約 2,640 回/時（アーカイブ読込済みで約 2,880 回/時）に、リモート確認（最短 1 分で 120 回/時）を足しても約 3,000 回/時で、5,000 回/時の制限内。打鍵が続いている間は無操作にならないので Push は発火しない。

### 動作条件

自動Pushが実行される条件:

1. ブラウザタブがアクティブ（`visibilityState === 'visible'`）
2. GitHub設定済み
3. Push/Pull処理中でない（background push 含む）、かつアーカイブロード中でない
4. ダーティな変更がある（`isDirty === true`）
5. 最後のユーザー操作から設定した間隔（既定42秒）無操作
6. 初回Pull完了済み

### stale判定は preflight に一本化（#235）

auto-push 自身は stale check を行わない。`pushToGitHub({ unattended: true })` を呼び、stale 判定・push-in-flight 救済・衝突ダイアログ（手動Pushと同じモーダル）はすべて `pushToGitHub()` の preflight 側が担う。`check_failed`（オフライン等）のときは無人発火のため Push を強行せず静かに中止する。

以前は auto-push 側でも自前 stale check + ダイアログを出しており、「Pushで上書き」を選んでも preflight が同じ stale を再検知して同一ダイアログが2連続で表示されていた（GitHub Refs API の二重呼び出しでもあった）。

リモートに新しい変更がある場合（stale）の選択肢は手動Pushと同じ: Pull first / Push上書き / キャンセル。キャンセル時は `isStale = true` が維持されPullボタンに赤丸が残る。

### Pullボタンの赤丸

stale状態の場合、Pullボタンに赤い丸印を表示してユーザーに通知します。

### 関連ストア

| ストア       | 説明                               |
| ------------ | ---------------------------------- |
| isStale      | リモートに新しい変更があるかどうか |
| lastPushTime | 最後にPush成功した時刻             |

### 動作フロー

1. 編集開始 → `updateLeaves()`で差分検出 → `dirtyLeafIds`に追加 → `isDirty = true`
2. 1秒ごとの発火判定で、最後の操作から設定した間隔（既定42秒）の無操作を検出 → `shouldAutoPush = true`
3. 実行条件（アクティブ・GitHub設定・非同期中でない・初回Pull完了）を確認
4. タイマーをリセットしてから `pushToGitHub({ unattended: true })` を呼ぶ（#235）
   - staleでない → Push実行 → `lastPushTime`更新 → snapshot ベースラインで dirty 再計算（#206、後述）
   - stale → preflight で push-in-flight 救済を試行 → 不成立なら確認ダイアログ → Pull first / Push上書き / キャンセル
   - キャンセル → `isStale = true`を維持し、Pullボタンの赤丸を残す。次の試行は設定した間隔後
   - check_failed → 静かに中止。次の試行は設定した間隔後

   この確認ダイアログは auto-push / 手動Push / pull-dirty / 起動時 dirty 共通で
   `showConflictDialog`（`src/lib/actions/conflict-dialog.ts`）経由で表示する
   （#235 以降、auto-push では preflight 側から呼ばれる）。
   起動時 dirty は `disablePush: true` を渡して push first を抑制した 2 択になる
   （#201）。詳細は [`stale-detection.md`](./stale-detection.md) を参照。

### Pull後のstale解除

Pull成功時に`clearAllChanges()`と`isStale.set(false)`を実行してstale状態を解除します。

### #206: Push 成功後のベースライン更新は snapshot ベース

2 段階 Push 導入後、Push 成功時のベースライン更新は **Push 開始時に固定した snapshot に対して** 行う。

```ts
// Phase 1 終端で snapshot を deep copy（JSON deep clone。理由は git.ts のコメント参照）
snapshot = { notes: ..., leaves: ..., metadata: ..., archive*: ... }

// Phase 2 成功時
if (result.message !== 'github.noChanges') {
  setLastPushedSnapshot(snapshot.notes, snapshot.leaves, ...)
  refreshDirtyState()   // ★ clearAllChanges() ではない
}
```

- `setLastPushedSnapshot(notes.value, leaves.value, ...)`（live state）を渡すと、Push 中の追記まで「Push 済み」としてベースラインに吸収され、dirty が消える（データ損失リスク）
- `refreshDirtyState()` は固定 snapshot との差分を再計算するので、Push 中の追記は dirty として残り、Push 開始前から残っていた変更だけが clean になる
- `clearAllChanges()` を使うと Push 中の追記まで一律 clean にしてしまうため使わない

`github.noChanges`（固定 snapshot がリモートと同じ内容）でも、同じく固定 snapshot でベースラインを揃えて `refreshDirtyState()` を呼ぶ（#400。`pushCount` の取得と `lastPushTime` の更新は行わない）。タイムアウトで応答を見送った Push（orphan）が実は成功していた場合、救済は SHA だけを揃えるのでベースラインは古いまま残り、次の Push が noChanges で終わっても dirty が残っていた。これを解く。渡すのは live state ではなく固定 snapshot なので、noChanges の await 中に加えた編集は dirty として残る。

詳細は [`push-pull.md`](./push-pull.md#206-2-段階-push-preflight--background) を参照。

### 設計思想

- **無操作待ち（既定42秒、15秒〜10分）**: 操作の切れ目で自動保存し、データ損失の窓を短くする
- **バックグラウンド非実行**: バッテリー消費を抑制
- **staleチェック**: preflight 側の共通チェックで他デバイスとの競合を防止（#235）
- **ユーザー透過**: 自動で保存されるため意識不要
