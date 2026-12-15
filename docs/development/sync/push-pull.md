# Push/Pull処理

## 設計思想

### 1つの統合関数による排他制御

Push/Pull処理は、それぞれ**1つの統合関数**に集約されています：

- **Push**: `pushToGitHub()` - すべてのPush操作がこの関数を通る
- **Pull**: `pullFromGitHub()` - すべてのPull操作がこの関数を通る

この設計により、以下を実現しています：

1. **自動的な排他制御**: 各関数の冒頭で即座にロック（`isPushing.value` / `isPulling.value`）を取得し、finally句で必ず解放
2. **データ損失の防止**: 非同期処理の最中に他の操作が割り込むことを根本的に防止
3. **コードの可読性**: 分散していたロジックが1箇所に集約され、動作を理解しやすい

### Promise版ダイアログによるロック保持

確認ダイアログ表示中もロックを保持するため、Promise版のダイアログ関数を使用：

- `confirmAsync(message)` - 確認ダイアログ（true/false を返す）
- `choiceAsync(message, options)` - 選択肢ダイアログ（選択値/null を返す）
- `promptAsync(message, placeholder)` - 入力ダイアログ（string/null を返す）

push/pull の衝突警告は、上記プリミティブを直接呼ばず、共通ヘルパー
`showConflictDialog({ kind, ... })`（`src/lib/actions/conflict-dialog.ts`）を経由する。
`kind` は `'stale-push' | 'pull-dirty' | 'startup-dirty' | 'push-hang'` の4種で、
ヘルパー内部で `fetchRemotePushCount` を呼びローカル/リモートの SHA + pushCount を
本文末尾に常時付与する（#200 / #201 / #202）。#321 以降、4経路とも `resolveConflict()`
（`src/lib/actions/conflict-resolve.ts`。3方向比較 → 自動マージ）を通る。ダイアログは競合・判定不能のときだけ呼ばれる。

従来のコールバック版（`showConfirm`）では、ダイアログ表示中にロックを解放する必要がありましたが、Promise版では`await`で待機することでロックを保持したまま処理を継続できます。

---

## Push処理

### pushToGitHub() - 統合関数

すべてのPush操作（ボタンクリック、Ctrl+S、自動Push、Vim `:w`）は、この1つの関数を通ります。

**処理ステップ:**

1. 交通整理: Pull/Push中またはアーカイブロード中は不可
2. 即座にロック取得（非同期処理の前に取得することが重要）
3. **メディア添付の挿入フェーズ着地を待つ**（`waitForPendingMediaInserts()`、上限つき。#254）
4. **全エディタの IME composition を強制 flush** + `tick()` で reactive 更新を 1 サイクル待つ（#186）
5. 保留中の自動保存をフラッシュ
   5b. **アーカイブを使っている端末（キャッシュが空でない）は、アーカイブのキャッシュをメモリに読み込む**（通信しない。`loadArchiveCacheIntoMemory()`。#332 D）。
   読まずに送ると、リモートのアーカイブを残したまま home だけが変わり、未 Push のアーカイブ移動が消える。別リポのキャッシュを読みかねない状態
   （リポ切替の保留中。[アーカイブの読み方](#アーカイブの読み方332-d)）なら、何も送らずに中止する
6. Staleチェック（共通関数で時刻も更新）。`check_failed`（リモートの状態が取れない）のときは、手動・自動とも中止（自動は #235、手動は #360 T37。手動はエラーを出す）
7. Stale編集の場合はまず push-in-flight 救済（`tryRescueStalePush()`）を試し、成立すればダイアログなしで続行。不成立なら確認（ロックを保持したまま await）（#235）
8. Push飛行中フラグを設定（`pushInFlightAt`。設定した stamp を控えておく）
9. **Push実行を `Promise.race` で 30 秒タイムアウト付きで待つ**（`PUSH_TIMEOUT_MS`、#204）
10. Push飛行中フラグをクリア。タイムアウト時は、**着地の手順（tree・コミット・ref 更新）に入る前なら通信を打ち切ってフラグも外し**（#433）、入っていたら**意図的に残し**、`observeOrphanPush()` で遅延結果を観測する（#235）
11. 結果処理（成功時はダーティクリア、リモートからpushCount取得）
12. ロック解放（finallyで必ず実行）

**ステップ 9（30 秒タイムアウト）の意義（#204）:**

スマホで Push 中にスリープすると、`fetch` の Promise が pending のまま戻らず、`finally` まで到達できないため `isPushing` が永遠に `true`、ガラス効果と `inert` が UI に残り続ける。`Promise.race` で 30 秒経ったら `PushTimeoutError` を投げて `isPushing` を解除し、warning トースト（`toast.pushTimeout`、E-5101）を出す。`pushInFlightAt` は残し、race に負けた `executePush` の Promise には `observeOrphanPush()` で continuation を接続する（#235）。遅延成功なら settle した瞬間に `lastKnownCommitSha` を追従させてトースト（`toast.pushLateSuccess`）で通知し、遅延失敗 / reject は warn ログに落とす（unhandledrejection 解消）。`pushInFlightAt` の遅延クリアは「自分が設定した stamp と一致する場合のみ」の guarded clear で、後続 Push が設定した救済マーカーは壊さない。ページリロードで観測が消えた場合は、従来どおり次回 stale check の push-in-flight 救済（`tryRescueStalePush`）が保険になる（詳細は `stale-detection.md`）。

**着地の手順の前のタイムアウトは打ち切る（#433）:** 以前は `AbortController` を通さず、タイムアウトした Push はどの段階でも orphan として生かしていた。すると段階 4（tree・`metadata.json` の読み取り）で詰まった Push が、再 Push のあとで遅れて返って続きを書き込み、新しい Push と並走する（先に着地すると新しい Push が 422 → 再実行でトーストが消えて出し直す）。さらに `pushInFlightAt` を残すので、1 時間以内に別の端末が Push すると、その先端を「自分の Push の着地」と誤認して比較を飛ばし、別端末の変更を上書きしていた。いまは `executePush` に `signal` を渡し、段階 5・4 の読み取りにだけ付ける（`pushAllWithTreeAPI` の `pushExtras`。GitHub・GitLab とも）。着地の手順（`commitTree`）に入る直前に `onLandingStart` が呼ばれ、それより前のタイムアウトなら `abort()` してフラグを外す（リモートは何も変わっていない。打ち切りの確認と `commitTree` の開始は同じ同期区間なので、打ち切ったのに書き込みが始まる窓は無い）。入ったあとのタイムアウトは従来どおり orphan（送った書き込みを途中で捨てると、着地したかどうかが分からなくなるため打ち切らない）。診断 `push-timeout` に段階（`stage`）と `aborted` を残す。不変条件の一覧は [push-invariants.md](./push-invariants.md)。Promise.race の loser タイマーは `clearTimeout` で確実に片付ける。

**`PushToGitHubOptions`（#235）:**

`pushToGitHub(options?: PushToGitHubOptions)` の `unattended` は「誰も操作していない Push」（auto-push と、その中で自動マージ後にやり直す Push）を表す。`true` のとき次の3つを行う。手動 Push（既定 `false`）はどれも行わない。

1. ステップ 6 の stale check が `check_failed`（ネットワーク断・認証エラー等で判定不能）なら Push を中止する。これは手動 Push も同じ（#360 T37。送信は手元の全体でリモートを置き換えるので、判定できないまま送らない）。違いは通知だけで、手動はエラーのトーストを出して人に再操作させ、無人発火は黙って中止し、オフライン中に 42 秒ごとのエラートースト連発になるのを防ぐ（#235）
2. 聞かずに送ってはいけない状態なら、ロックを取る前に中止する（[自動 Push を止める状態](#欠けうる内容と自動-push-の停止)。#321）
3. 同じ反映失敗の通知を繰り返さない（#321）

内部で使う `autoMergeCount` は、自動の反映を試した回数を再 Push に引き継ぐ。

**ステップ 3（メディア挿入フェーズ待ち）の意義（#254）:**

メディア添付（`attachMediaFiles`）は「画像最適化 → ハッシュ確定 → enqueue → 記法挿入」の順で進み、挿入はローカル処理の完了後に走る。モバイルでは最適化に数百 ms〜数秒かかるため、添付直後に Push すると snapshot が挿入前の内容を固定して「変更なし」で no-op になり、アップロード済みメディアへの参照テキストだけがリポに保存されない窓ができていた（次回 Pull で参照が消えるとメディアが孤児化）。

`src/lib/api/media/insert-phase.ts` が挿入フェーズ（ネットワーク待ちを含まないローカル区間のみ）を in-flight 追跡し、Push / Pull / リポ切替（`rehydrateForRepo`）の preflight が `waitForPendingMediaInserts()` で着地を待つ。待ちには上限（`MEDIA_INSERT_WAIT_TIMEOUT_MS` = 10 秒、`sync/constants.ts`）があり、超過時は warn を出して従来挙動（挿入前の内容で続行）に落ちる — 同期を永久に塞がないための保険。さらに、開始から `MEDIA_INSERT_PHASE_STALE_MS`（60 秒）を超えてなお未完了のフェーズはタイムアウト時に追跡から隔離し、settle しないフェーズ 1 つで以後の全同期が毎回 10 秒待たされ続ける事態を防ぐ（正当に遅いだけのバッチは閾値内なら保護が継続する）。

既知の限界: 合計処理が 10 秒を超える巨大バッチの最中に Push した場合は従来挙動に落ちるため、#254 の窓が残る（リトライ Push で回収可能）。挿入待ちは IME flush より**前**に置く — 挿入が composition 中に着地したケースを後段の flush が store へ反映する順序のため。

**ステップ 4（IME flush）の意義（#186）:**

Android (Gboard 等) の IME 確定前に push が押されると、`MarkdownEditor.svelte` の `pendingCompositionChange` フラグが立ったまま `onChange` が呼ばれず、`leaves.value` が IME 確定前の古い content のまま push されてしまう問題があった。

`src/lib/stores/editor-registry.ts` で各エディタが pane ごとに自身の `flushPendingCompositionChange` をレジストリに登録し、`pushToGitHub` がロック取得後に `flushAllEditors()` で一括 flush を促す。`tick()` で Svelte の reactive 更新を 1 サイクル待ってから push 本処理に入ることで、最新の content が `leaves.value` に反映される。

**重要**: `flushAllEditors()` と `tick()` は **ロック取得の後** に置く必要がある。canSync 通過からロック取得までの間に await を挟むと、その隙に別の push/pull が canSync を通過する競合窓ができる（過去の `flushPendingSaves` がロック前にあった頃のリグレッションと同類）。

**ステップ 4.5（focus 復帰）の意義（#222）:**

preflight 中は `isPushing=true` により PaneView 側へ `inert` が付き、現在の editor focus が一時的に外れることがある。とくに `Ctrl+S` や Vim `:w` 直後は「Push 自体は成功したのに、クリックし直すまで入力できない」体験になりやすい。

そこで preflight 通過後、`isPushingBackground=true` / `isPushing=false` へ切り替えた直後に `tick()` を 1 回待ち、**DOM 上で実際に active な editor pane を優先して `focusEditor()` を返す**。`focusedPane` はフォールバックとしてのみ使う。これにより、マウスクリックで移った側の editor でも background push 中にそのまま入力を継続できる。

**同一リーフの左右エディタ同期（#223）:**

`src/lib/stores/editor-registry.ts` は IME flush だけでなく、同一リーフを複数ペインで編集中の editor 同期レジストリも持つ。各 `MarkdownEditor` は mount 時に `{ leafId, pane, applyExternalContent }` を登録し、`updateLeafContent()` 成功後に `syncLeafEditors(leafId, content, sourcePane)` を呼ぶことで、**反対側の CodeMirror doc へ直接内容を反映**する。

- store 側の `applyLeafFieldUpdate()` は pane state の plain data をそろえる
- editor registry 側の `syncLeafEditors()` は **すでに開いている別インスタンスの CodeMirror doc** をそろえる

この二段で、「左右とも edit のとき片方だけ古い doc が残る」経路を塞いでいる。

同期先 editor が IME composition 中の場合は、外部 content を即座に上書きせず `pendingExternalContent` として保留し、**変換確定後に適用**する。これにより、未確定文字列を別ペイン同期が潰す競合を避ける。

### Push処理フロー

```mermaid
flowchart TD
    Start[Push開始] --> Check1{canSync?}
    Check1 -->|No: Pull中/Archive中| End1[スキップ]
    Check1 -->|Yes| Lock[isPushing = true]
    Lock --> MediaWait[メディア挿入フェーズ待ち<br/>上限つき #254]
    MediaWait --> FlushIME[全エディタのIME composition flush<br/>+ tick]
    FlushIME --> Flush[保留中の保存をフラッシュ]
    Flush --> Stale[Staleチェック]
    Stale --> CheckFail{check_failed?}
    CheckFail -->|Yes: 手動はエラー表示・自動は黙って中止 #235 #360| Unlock
    CheckFail -->|No| Check2{Stale?}
    Check2 -->|Yes| Rescue{push-in-flight<br/>救済成立? #235}
    Check2 -->|No| Push
    Rescue -->|Yes: 誤検出→続行| Push
    Rescue -->|No| Analyze[3方向比較 #321<br/>base・ローカル・リモート]
    Analyze -->|マージ可能| MergeApply[聞かずに反映して通知→再Push]
    Analyze -->|競合・判定不能| Confirm[3択ダイアログ<br/>ロック保持]
    Confirm -->|Pull first| PullFirst[Pull実行→再Push]
    Confirm -->|Push上書き| Push[Push実行]
    Confirm -->|Cancel| Unlock
    Push --> Success{成功?}
    Success -->|Yes: 実Push| Clear[SHA更新<br/>ダーティクリア<br/>pushCount取得]
    Success -->|Yes: noChanges| ShaOnly[SHA更新<br/>snapshotでベースライン更新<br/>dirty再計算]
    Success -->|No| Notify[エラー通知]
    Clear --> Unlock[isPushing = false]
    ShaOnly --> Unlock
    Notify --> Unlock
    Unlock --> End2[完了]
```

**成功時の分岐:**

- 実際にPushした場合: `lastKnownCommitSha`更新 + スナップショット更新 + ダーティクリア + `lastPushTime`更新 + `pushCount`取得
- `github.noChanges`の場合: `lastKnownCommitSha`を更新し、**固定snapshotでベースラインを揃えて`refreshDirtyState()`**を呼ぶ（#400）。`pushCount`取得・`lastPushTime`更新は行わない

noChangesで`lastKnownCommitSha`を更新するのは、SHAがリモートHEADの外的事実であり、更新を怠るとドリフトして次回staleチェックで誤検出につながるため。noChangesは「固定snapshotがリモートと同じ内容」という意味なので、ベースラインも揃える。これを怠ると、タイムアウトで応答を見送ったPush（orphan）が実は成功していた場合に、リモートと同じ内容なのにdirtyが残る。ベースラインに渡すのはlive stateではなく固定snapshotなので、`executePush`をawaitしている間にユーザーが加えた編集は吸収されず、dirtyのまま残る（#206と同じ原則）。

### 排他制御のポイント

1. **ロック取得は最初**: `canSync`チェック直後、すべての非同期処理の前にロックを取得
2. **finally句で解放**: 成功・失敗・エラー・キャンセルに関わらず、必ずロックを解放
3. **ダイアログ中もロック保持**: `await confirmAsync()` / `await choiceAsync()`でロックを保持したまま待機

### データ損失が起きる可能性があった箇所（修正済み）

**修正前の問題:**

ロック取得が遅く、`flushPendingSaves()`の間にPullが開始される可能性がありました。

**修正後:**

即座にロック取得し、try-finallyで確実に解放します。

### Push処理の原子性と失敗時の安全性

Tree 作成が 422 の場合は、同じ内容で1回だけ再試行してから失敗を判定します。書き込み内容の元になる読み取りに失敗した場合は、新しい tree・commit を作らず ref も更新せずに中止します（空リポジトリの `.gitkeep` 初期化コミットだけは先に入ります）（詳細は [github-api.md](./github-api.md#push中の読み取り失敗)、#326）。

**PullとPushの構造的な違い:**

| 処理 | 構造                 | API呼び出し数                                 | 部分的失敗                     |
| ---- | -------------------- | --------------------------------------------- | ------------------------------ |
| Pull | 並列処理             | リーフ数だけ（100個なら100回）                | あり得る（一部成功、一部失敗） |
| Push | 単一トランザクション | 固定3回（Tree→Commit→Ref。Treeが422なら+1回） | なし（全成功か全失敗）         |

GitLab は 1 分 100 回の枠があるため、Pull・競合比較のスナップショットで取る本文が 30 件を超えると、`archive.zip` を 1 回読んでまとめて取ります（blob SHA が tree と一致したものだけ使い、残りは 1 件ずつ）。Pull の本文の 1 件ずつの取得で 429 を受けたら、1 回だけ 60 秒待って取り直します。競合比較のスナップショットは待たず、すぐ利用上限（`rateLimited`）にします（比較には 20 秒の時間上限があり、60 秒待つと必ず打ち切りに負けて時間切れに変わるため）。GitHub の取り方（リーフ数だけ・並列 10・待ちなし）は変わりません（#382。設計書 gitlab-design.md §1.6・§4.10）。

**Push処理の3段階:**

1. **Tree作成**: 親コミットの tree を `base_tree` にして、変更分（変更・追加と、消すパスの `sha: null`）を1つのJSONで送信（#426。できる tree は全ファイルを明示した場合と同じ。詳細は [github-api.md](./github-api.md) の「`base_tree` ＋差分で tree を作る」）
2. **Commit作成**: 上記Treeを指すCommitオブジェクトを作成
3. **Ref更新**: ブランチのHEADを新Commitに向ける

**各段階での失敗時の挙動:**

```typescript
// どの段階で失敗しても success: false を返す
if (!newTreeRes.ok) {
  return { success: false, message: 'github.treeCreateFailed' }
}
if (!newCommitRes.ok) {
  return { success: false, message: 'github.commitCreateFailed' }
}
if (!updateRefRes.ok) {
  return { success: false, message: 'github.branchUpdateFailed' }
}
```

**ダーティフラグの扱い:**

```typescript
// pane-actions-factory.svelte.ts: 成功時のみダーティクリア
if (result.variant === 'success') {
  setLastPushedSnapshot(...)
  clearAllChanges()  // ← 成功時のみ
  lastPushTime.set(Date.now())
}
```

失敗時はダーティフラグが維持されるため、ユーザーが再度Pushボタンを押すと全データが再送信されます（冪等性あり）。

**Orphan Commitの扱い:**

Commit作成は成功したがRef更新で失敗した場合、Commitオブジェクトは作られますがブランチから到達不可能（orphan）になります。

- 次回Push時に別の新しいCommitを作成（重複するが無害）
- GitHubのGC（garbage collection）で自動削除される
- 実害がないため、特別な処理は不要

**結論:**

Push処理は単一のトランザクション的処理であり、「一部だけ送信成功」という状態は起きません。Pullのような並列処理特有の問題（一部失敗での全体失敗処理）は存在せず、現在の実装で十分安全です。

---

## Pull処理

### pullFromGitHub() - 統合関数

**起動時の例外（#158）**: アプリ起動時は原則として、リモート HEAD SHA と `lastKnownCommitSha` を `initApp` 内で比較し、一致し、かつローカルキャッシュが clean（未Push変更なし）で `metadata` / `pushCount` も復元できるなら `pullFromGitHub` を呼ばずに IndexedDB + per-repo localStorage から直接復元する（アプリのバンドルハッシュが変わっただけのリロードで全リーフ再取得を避けるため）。一致しない / SHA が `null`（初回接続）/ stale-check 失敗 / dirty cache / Pull で全件がそろった記録が無いキャッシュ（#332 B）/ メタ情報欠落、またはユーザー操作由来の Pull はこの関数を通る。詳細は [`data-model.md` の「状態の初期化フロー」](../data-model.md) を参照。

通常ルートで `pullFromGitHub` を通るケース: Pull ボタン、設定画面閉じる、定期 stale-pull、起動時の SHA 不一致/失敗時フォールバック。

**処理ステップ:**

1. 交通整理: Pull/Push中またはアーカイブロード中は不可
2. 即座にロック取得
3. **メディア添付の挿入フェーズ着地を待ち、IME composition を flush**（Push 側と同じ #254 / #186 対策。挿入が store に反映される前に下のダーティチェックが clean を誤認して上書き Pull すると、挿入テキスト＝メディア参照が消える）
4. Staleチェック（リモートが `up_to_date` かつ Pull完了済みなら早期リターン。実Pullが走らないパスで誤った「上書き警告」を出さないため、#152）
   - **#158**: 呼び出し元で既に stale check 済みなら `precomputedStale` 引数で結果を渡せる。GitHub Refs API の二重呼び出しを避ける
5. ダーティチェック（ロックを保持したまま確認ダイアログ。実Pullが走る可能性がある場合のみ）
6. Pull実行（第一優先で編集可能に、残りはバックグラウンド）。**アーカイブを使っている端末（メモリにロード済み、またはキャッシュが空でない）は、
   アーカイブも Home と同じコミットの tree から読み直す**（`PullOptions.archive`。#332 D）。使っていない端末は読まない（取得量は従来と同じ）。
   アーカイブ部分の失敗（metadata.json・本文）は Pull の失敗
7. 結果処理（成功時はpushCount更新、ダーティクリア）
8. ロック解放（finallyで必ず実行）

### Pull処理フロー

```mermaid
flowchart TD
    Start[Pull開始] --> Check1{canSync?}
    Check1 -->|No: Pull/Push/Archive中| End1[スキップ]
    Check1 -->|Yes| Lock[isPulling = true]
    Lock --> MediaWait[メディア挿入フェーズ待ち<br/>+ IME flush #254]
    MediaWait --> Stale[Staleチェック]
    Stale --> Check3{変更あり?}
    Check3 -->|No & Pull完了済| Msg[変更なし通知]
    Check3 -->|No & 初回| Check2
    Check3 -->|Yes| Check2{ダーティ?}
    Check2 -->|Yes| Analyze[3方向比較 #321<br/>stale / check_failed 時のみ]
    Analyze -->|競合・判定不能| Confirm[確認ダイアログ<br/>ロック保持]
    Check2 -->|No| Pull[Pull実行]
    Analyze -->|マージ可能| MergeApply[聞かずに反映して通知<br/>Pull完了・ローカル変更はdirty]
    MergeApply --> Unlock
    Confirm -->|OK/Pull overwrite| Pull
    Confirm -->|Push first| PushFirst[Push→再帰Pull]
    Confirm -->|Cancel: 初回| Cancel1[IndexedDB読み込み]
    Confirm -->|Cancel: 通常| Unlock
    Msg --> Unlock
    Pull --> Priority[第一優先完了]
    Priority --> Edit[編集可能に<br/>isFirstPriorityFetched]
    Edit --> Rest[残りのリーフ取得]
    Rest --> Merge[編集内容をマージ]
    Merge --> Clear[ダーティクリア]
    Clear --> Unlock[isPulling = false]
    Cancel1 --> Unlock
    PushFirst --> Unlock
    Unlock --> End2[完了]
```

### 第一優先Pull - 段階的ローディング

Pull処理は、ユーザーが早く編集を開始できるよう、優先度ベースで段階的に実行されます：

1. **構造取得**: ノート構造とリーフスケルトンを取得
2. **第一優先リーフ取得**: URLで指定されたリーフを最優先で取得
3. **閲覧・編集可能に**: `isFirstPriorityFetched = true`, `isLoadingUI = false`（全体のガラス効果解除）
4. **残りのリーフ取得**: バックグラウンドで10並列取得（`CONTENT_FETCH_CONCURRENCY = 10`）
5. **全操作可能に**: `isPullCompleted = true`（フッタのボタン有効化）

**UI制御の段階:**

- **第1段階完了まで**: 全体がガラス効果（`isLoadingUI = true`）で完全に操作不可
- **第1段階完了後**: ガラス効果解除、リーフの閲覧・編集が可能、ただしフッタのボタン（作成・削除・移動など）は無効化（`!isPullCompleted`）
- **第2段階完了後**: すべての操作が可能

これにより、残りのリーフ取得中にユーザーが同名リーフを作成したり、まだ取得していないノートを削除するなどの矛盾を防ぎます。

**ガラス効果中の操作ブロック（`PaneView.svelte`）:**

ガラス効果は視覚的なオーバーレイだけでなく、背面要素を HTML の `inert` 属性で完全に操作不可にします。対象は `<main class="main-pane">` 配下（ノート一覧・エディタ・プレビュー等）で、ヘッダ（Breadcrumbs）とフッタは対象外のため引き続き操作可能です。これにより：

- エディタのキー入力・フォーカス遷移を遮断
- Priority リーフのリンクからのジャンプを遮断
- クリック・タップ・スクリーンリーダー操作を一律遮断

ガラス効果の表示条件は `(isLoadingUI || isPushing) && !isOfflineLeaf(currentLeaf)` で、オフラインリーフを開いている間はオーバーレイも `inert` も適用されず通常通り編集できます（GitHub 同期と無関係なため）。

**PullOptionsコールバック:**

- `onStructure`: ノートとメタデータをストアに設定し、URLから優先情報を返す
- `onLeaf`: 各リーフをストアに追加
- `onPriorityComplete`: 閲覧・編集許可、ガラス効果解除、URL復元

### Pull中の編集保護

Pull処理中（第一優先完了後）にユーザーが編集を行った場合、その編集内容を保護します：

- ダーティなリーフを識別してMapに保持
- Pull結果とマージ時、ダーティなリーフは編集内容とダーティ状態を維持
- Pull完了後、ダーティな変更がない場合のみクリア

---

## 競合時の3方向マージ（#321）

競合の**全経路**（Push の stale `stale-push`・Pull の dirty `pull-dirty`・起動時の未 Push 確認 `startup-dirty`・
Push ハング復旧 `push-hang`）で、共通の入口 `resolveConflict()`（`conflict-resolve.ts`）が同じ手順を通す:
**共通の基準（base）**・ローカル・リモートを比較し、両方の変更を安全に取り込めるときは**聞かずに反映**し、
リモートから取り込むものがあればトースト（`modal.mergeDone`）で知らせる。ダイアログは出さない。
手元の削除・リモートの削除も、競合（片側の削除と他方の編集など）が無ければ他の変更と同じに扱う。普段の Push は削除を聞かずに送るので、
他の端末の変更があるときだけ確認することはしない。
競合・判定不能のときは、ダイアログで従来の選択肢（理由または競合内容つき）から選んでもらう。
経路ごとの特例は持たず、続き（再 Push / Pull 完了 / やり直し）だけを呼び出し側が結果で決める。
手動 Push と auto-push は同じ preflight を通るので、どちらでも同じ比較が走る。

トーストは Pull トーストの表示枠に出す。Push の枠は、反映直後に始まる再 Push の進捗トーストがすぐ上書きするため。

| 経路            | 解決中のロック                                                              | ダイアログの選択肢（競合・判定不能のとき）        | 自動マージ後                                                             |
| --------------- | --------------------------------------------------------------------------- | ------------------------------------------------- | ------------------------------------------------------------------------ |
| `stale-push`    | `isPushing`（Push preflight のロック）                                      | Pull first / Push 上書き / キャンセル             | Push をやり直す（無人の自動 Push かどうかは引き継ぐ）                    |
| `push-hang`     | `isPushing`（解決の間だけ立て、finally で落とす。他の同期中なら何もしない） | 同上                                              | ロックを解放してから Push をやり直す（状態を確認できなければ中止）       |
| `pull-dirty`    | `isPulling`（Pull のロック）                                                | Pull 上書き / Push first / キャンセル             | Pull 完了（ローカル変更は dirty のまま）                                 |
| `startup-dirty` | `isPulling`（起動時 Pull のロック）                                         | Pull 上書き / キャンセル（Push first は出さない） | Pull 完了（Push はしない。ローカル変更は dirty のまま。Pull 経路と同じ） |

`pull-dirty` と `startup-dirty` の「Pull 上書き」は、衝突した範囲だけをリモートにする（[「Pull で上書き」](#pull-で上書きは衝突した範囲だけをリモートに360-t27)）。

**`pull-dirty` で「Push」を選んだあとの Push は、入口の `stale-push` を聞き直さない（#399）。** 「Push」は手元を優先して送るという選択なので、
同じ競合をもう一度聞くのは二重の確認になる。`pullFromGitHub` は `pushToGitHub({ confirmedPushRemoteSha })`（そのときのリモート HEAD）を渡し、
Push 本体は `resolveConflict` の `presetPushForRemoteSha` に引き継ぐ。決まりは次のとおり。

- 比較 → 自動マージは従来どおり先に試す（マージできれば、聞かずに反映して Push をやり直す）
- 渡す SHA は、pull-dirty のダイアログで**実際に見せた**リモート HEAD。比較のやり直しで変わった後の最新値を `resolveConflict` の出力 `shownRemoteSha` で受け取る（元の判定の SHA ではない。見せていない内容を黙って上書きしないため）
- 自動マージできず、判定の最後の stale のリモート HEAD が渡された SHA と同じなら、ダイアログを出さず `push`（手元を優先して送る）
- リモートがその後さらに進んでいた（SHA が違う）ときは、新しい競合なので従来どおり 3 択を出す
- 「Push」を出せない状態（一度も同期していない stale・判定不能）では効かず、従来どおり聞く
- 他の経路（手動 Push・自動 Push・`stale-push` ダイアログ自身の「Push」）は変えない（印を渡さない）

どの経路も、続きの Push / Pull を呼ぶ前に自分のロックを解放する（それぞれが自分でロックを取るため、二重ロック・相互待ちにならない）。
解決中（比較・ダイアログ・マージ反映の間）は `isResolvingConflict()`（`conflict-resolve.ts`）が true になり、push-hang はロックを取ってから
解放するまでを app-state 側のフラグでも覆う。visibility 復帰時のハング検出と push-hang の入口は、解決中なら何もしない
（解決中の経路が立てているロックを「ハング」と誤認して外から落とす・ダイアログを再入させて先の Promise を宙に浮かせる、を防ぐ）。
マージ後の画面復元は、開いていたノート/リーフの差し替えと、それが消えたときの URL 復元を `applyConflictMerge` が全経路で行い、
Pull 経路は起動時（先読み込みで URL 復元を省いた）だけ追加で復元する。

### 聞かずにマージしてはいけない内容

聞かずにマージすると、手元の欠けは確認なしでリモートの削除になる。途中で終わった Pull の内容には、基準より新しい時点の本文も混ざり、
それは「手元の編集」に見えるので、削除が無くてもリモートを黙って巻き戻せる。次の場合はマージせず、従来の選択肢のダイアログにする
（起動時は従来どおり Push を出さない）。

| 理由                  | 状態                                                                                                                              | 無人の自動 Push  |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------- | ---------------- |
| `localIncomplete`     | 読み込みの途中、または Pull が完了していない内容（欠けうる）                                                                      | 止める           |
| `completenessUnknown` | Pull で全件がそろった記録が無い（`pulledOnce` が無い）。リモートの内容を取り込む Pull が成功するまで                              | 止める（#332 D） |
| `localEmpty`          | 手元のノートかリーフが丸ごと空で、base にはある（IndexedDB の読み出し失敗は空配列になる。本当に全部消した場合もダイアログになる） | 止めない         |

- アーカイブへの移動（`move.ts`）は、移動先のアーカイブのキャッシュを保存し終えてから home のキャッシュを保存する。
  逆順だと、間でアプリが終了すると移動先がどこにも残らない
- 未 Push のアーカイブ移動の後に再起動しても、マージの比較はアーカイブのキャッシュをメモリに読んでから行う（#332 D）ので、移動が home の削除に見えない
  （以前はキャッシュを覗いて `archiveNotLoaded` で止めていた特例。不要になり削除した）
- ロード済みのアーカイブは、base と一致することを確かめる安全網（`archiveOutOfDate`）で、一部だけ読めた状態も比較しない

#### そろっているかの状態

状態は独立した2つの真偽値で持つ。リポごとの永続の記録（localStorage の `byRepo`）も同じ名前で、無ければ `false`。

| 値            | 意味                               | 立てる                                                             | 下ろす                                              |
| ------------- | ---------------------------------- | ------------------------------------------------------------------ | --------------------------------------------------- |
| `pulledOnce`  | Pull で全件がそろったことがある    | Pull の成功と Push の成功（#332 B）                                | 下ろさない                                          |
| `cacheBroken` | 欠けうる（別の時点の本文の混在も） | Pull がキャッシュを消す直前、自動マージの書き始め、保存の失敗 など | Pull か Push の後などに、全件がそろった・保存できた |

判定は**このタブのメモリの状態**（`stores/local-completeness.ts`）で行う。`cacheBroken` なら `incomplete`、そうでなく `pulledOnce` で
なければ `unknown`、他は `complete`。永続の記録は、IndexedDB のキャッシュをメモリに読み込むとき（起動時の読み込み・リポ切替の
rehydrate）の初期値にだけ使う。記録は全タブで共有するので、他のタブの Pull の成功でこのタブの欠けた内容が完全扱いにならないように
するため。起動時は、metadata が無いのにリーフがある場合もこのタブの `cacheBroken` を立てる。何も読み込んでいない間は `unknown`。

| 出来事                                                            | このタブ（メモリ）                                                                              | 永続の記録                                                       |
| ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| キャッシュの保存の失敗（自動保存・離脱時の保存・移動など）        | 変えない（メモリは完全）                                                                        | `cacheBroken` を立てる                                           |
| 自動マージが書き始める直前                                        | 変えない（`complete` の場合だけ通る）                                                           | `cacheBroken` を立てる（保存し直せたら下ろす）                   |
| Pull がキャッシュを消す直前                                       | `cacheBroken` を立てる                                                                          | `cacheBroken` を立てる                                           |
| Pull の成功                                                       | `pulledOnce` を立て、`cacheBroken` を下ろす                                                     | `pulledOnce` を立てる。全件を保存できたら `cacheBroken` を下ろす |
| `pullIncomplete`・取得中の例外・終了                              | `cacheBroken` のまま                                                                            | `cacheBroken` のまま                                             |
| 非初回の Pull の失敗で、バックアップをメモリと IndexedDB に戻せた | Pull 前の `cacheBroken`（下の注）に戻す                                                         | 同じ値にする。`pulledOnce` は変えない                            |
| 起動時の Pull の失敗（IndexedDB にだけ書き戻す。メモリは部分的）  | `cacheBroken` のまま                                                                            | `cacheBroken` のまま                                             |
| Push の成功（リモートと手元が揃う）                               | `cacheBroken` を下ろす。変更なしでなく、Push 中の編集も無ければ `pulledOnce` も立てる（#332 B） | `cacheBroken` が立っていれば、今の内容を保存し直せたときに下ろす |

- 書き戻しの「Pull 前の `cacheBroken`」は、Pull 前の永続の記録かこのタブの状態の**どちらかが立っていれば立てる**。保存の失敗は永続の
  記録にだけ、metadata の無い起動はこのタブにだけ残るため、片方の値で上書きすると解けてしまう
- `pulledOnce` は Pull の成功と、Push の成功（変更なし・Push 中の編集ありを除く。#332 B）で立つ。Push が成功すれば、リモートは端末の内容そのものになる
- ノート・リーフとアーカイブの保存はすべて `storage.ts` の4つの関数（`saveNotes` / `saveLeaves` / `saveArchiveNotes` / `saveArchiveLeaves`）を通り、
  失敗したら保存先の DB のリポに記録する。中身が古いまま最後の同期コミットだけが進むと、再起動後に保存できなかった追加分が手元の削除に見える。
  アーカイブも同じで、アーカイブへの移動でアーカイブ側の保存に失敗しても home は自動保存されるので、移動が削除に見える。
  次の起動では記録が残っているので、欠けうる扱いになる。移動の操作は、アーカイブ側の保存に失敗してもログに出して後処理を続ける
- 下ろすのは、Pull の成功で全件（読み込み済みならアーカイブも）を保存できたとき、Push の成功の後に全件（読み込み済みならアーカイブも）を保存し直せたとき、
  自動マージの反映を保存し直せたときと、上の表の書き戻し。個々の保存が成功しただけでは下ろさない
- 記録の保存先は localStorage。IndexedDB の容量とは別の枠だが、localStorage も満杯などで書けない場合がある。一度下ろした記録（`false`）を
  `true` にする書き込みは値が短くなるので、満杯でも通る。`cacheBroken` のキーがまだ無いキャッシュ（この記録を始めてから Pull をしていない）に
  足す書き込みは長くなるので失敗しうる（その場合も `pulledOnce` が無いので自動マージはしないが、再起動後の無人の自動 Push は止まらない）。
  localStorage 自体が書けない環境では、どの記録も残せない
- 保存に失敗しただけの Pull は、メモリは完全なので、そのタブでは何も止めない。次の起動では記録が残っているので、欠けうる扱いになる
- `cacheBroken` か、`pulledOnce` の記録の無い clean なキャッシュは、起動時の「同期済みなら full pull を省く」経路（`shouldUseStartupCache`）を
  使わず、Pull し直して解く（#332 B。記録を始める前からのキャッシュは欠けていないと言えない）。更新直後は、各端末が各リポで 1 回だけ全件を
  Pull し直す。stale 判定が失敗する起動（オフライン）は、元から `up_to_date` でなく full pull の経路で、Pull も失敗するので、従来どおり
  IndexedDB のキャッシュで開く（`pulledOnce` は変わらず、オンライン復帰の再試行で解ける）
- `pulledOnce` が立つのは、**リモートの内容を取り込む Pull** が成功したとき（clean なときにリモートの変更が見つかった自動 Pull、競合の
  ダイアログで選んだ Pull など）。端末の内容が `complete` で、リモートに変更が無い Pull は「変更なし」を知らせて早期終了し、何も取り込まない
  （`complete` でないときは早期終了せず取り直す。#332 B。取り直さないと、手動 Push の確認で「Pull を先に」を選んでも内容が変わらない）。
  ダイアログで Push（上書き）を選んで成功すれば、リモートは端末の内容そのものになるので `pulledOnce` も立つ（Push の成功の項）
- 無人の自動 Push を止めるのは `incomplete` だけ。止めたときは一度だけトースト（`toast.autoPushPaused`）で知らせ、診断ログ
  `auto-push-paused` に残す。**手動の Push か Pull の成功で再開する**
- Pull と Push の結果を記録するリポは、操作を始めた時点のもの（同期中のリポ切替は保留になり、その間は設定のリポ名とストア・現在の DB が食い違う）

#### 手動 Push の確認（#332 B）

`complete` でない（`incomplete` と `unknown`）端末の手動 Push は、stale 判定の結果にかかわらず、stale のときと同じ `resolveConflict()`
（`kind: 'stale-push'`）を通し、自動マージできないので既存の選択のダイアログ（Pull でリモートを取得 / Push でリモートを上書き / キャンセル）を出す。
新しいダイアログは無い。`complete` ならこれまでどおり聞かずに送る。本文は、stale のときは `modal.staleEdit`、stale でないときは
`modal.pushLocalMaybeIncomplete`（端末の内容がそろっているか確認できない）。先頭の理由は `localIncomplete` / `completenessUnknown`。`check_failed` は確認を出さずに中止する（#360 T37）。

| 完全性 / stale 判定      | `up_to_date`                       | `stale`                               | `check_failed`               |
| ------------------------ | ---------------------------------- | ------------------------------------- | ---------------------------- |
| `complete`               | 聞かずに送る                       | 確認（従来どおり。自動マージあり）    | 中止（エラー表示。#360 T37） |
| `incomplete` / `unknown` | 確認（`pushLocalMaybeIncomplete`） | 確認 1 回（従来の文言、二重にしない） | 中止（エラー表示。#360 T37） |

- `stale` のうち `localCommitSha` が null（一度も同期していない。#360 T38）は、確認の選択肢から「Push で上書き」を外す（Pull / キャンセル、本文は `modal.neverSynced`）。`complete` なら先に空を基準にした自動マージを試す
- 確認の選択: Pull でリモートを取得 → Pull の完了後に Push をやり直す（成功すれば `complete` になり聞かれない）。Pull が失敗・キャンセルなら
  やり直した Push がまた確認を出す。Push で上書き → そのまま送る。キャンセル（モーダル外クリックも）→ 何も変わらない
- 自動マージは `incomplete` / `unknown` を許さない（`localIncomplete` / `completenessUnknown`）ので、この経路でマージ反映にはならない
- stale の救済（`tryRescueStalePush`）で stale を打ち消した後も、`complete` でなければ確認する
- 無人の自動 Push は、`incomplete` も `unknown` も止める（`unknown` は #332 D から。旧版のアーカイブのキャッシュが古いままリモートを巻き戻すため）。止めたときの通知は一度だけで、文言は `incomplete`（`toast.autoPushPaused`）と `unknown`（`toast.autoPushPausedUnknown`: 更新後まだ Pull で最新の内容を取り込めていない）で分ける。`check_failed` は中止する。解除は Pull の成功か手動 Push の成功（手動 Push は記録なしの確認を通る）で、clean な `unknown` は起動時の full Pull で解ける。止まったままになる端末は無い（手動 Push という出口が常にある）
- `complete` でなければ Pull は「変更なし」で早期終了しない（上記）
- Push の成功（手動・無人の自動とも）の後は、リモートが端末の内容そのものなので `pulledOnce`（永続の記録も）を立てて `complete` にする。次の手動 Push は聞かない。
  安全面の根拠は、成功した Push の後、リモートは端末の固定 snapshot そのものになること。実装では `markLocalPulled()` を、Pull 専用でなく「完全な状態への遷移」として使う。
  立てないのは、失敗した Push・変更なしで終わった Push（`github.noChanges`）・Push 中に端末の内容が変わった Push（固定 snapshot との差が残り dirty）
- 編集（未 Push の変更）がある端末で「Pull でリモートを取得」を選ぶと、`pullFromGitHub` が `pull-dirty` の確認（Pull でローカルを上書き / Push / キャンセル）を
  続けて出す（編集を黙って失わないため飛ばさない）。この確認の「Pull でローカルを上書き」は、比較できたときは衝突した範囲だけを上書きし、衝突していない編集は残る（#360 T27）。そのキャンセルでも Pull 後の Push のやり直しは走るので、
  `complete` でなければ手動 Push の確認がもう一度出る（最大 3 回）。編集を残したいときは「Pushでリモートを上書き」を選ぶ。1 回目の確認の本文
  （`modal.pushLocalMaybeIncomplete`）がこの流れを伝える。`check_failed` は Push の入口で中止する（#360 T37）ので、ここには来ない。自動マージの反映前に判定をやり直して `check_failed` になったときだけ、stale-push のダイアログから Push を外し（Pull かキャンセルのみ）、本文に `modal.pushNeedsNetwork`（Pull もネットワークが要る）を添える

| 編集 | 「Pull でリモートを取得」を選ぶと                                                                                                                                                                                              |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 無い | Pull（取り直し）→ 成功で `complete` → Push をやり直す（聞かない）                                                                                                                                                              |
| ある | `pull-dirty` の確認 → 「Pull でローカルを上書き」で、衝突した範囲だけリモートにして（比較できなければ全部上書きの Pull）Push をやり直す / 「Push」で上書き / キャンセルなら Pull せず、Push のやり直しで手動 Push の確認に戻る |

### 比較後の変化と、自動の試行の上限

- 反映の直前に変化が見つかった（`changed`）場合は、ロックを持ったまま `resolveConflict()` の中で stale 判定 → 比較 → 反映をやり直す
- Push 経路は反映後に Push をやり直すので、その preflight がまた競合を見つけることもある。`resolveConflict()` は反映を試すたびに回数（`attempts`）を
  増やし、呼び出し元はその値を `autoMergeCount` として再 Push に引き継ぐ（やり直しで使った分も含む）
- 両方を合わせた反映の試行は `MERGE_MAX_AUTO_ATTEMPTS`（3回、`sync/constants.ts`）まで。超えてなおマージ可能なら、
  理由 `keepsChanging` つきのダイアログに戻る（Pull / Push / キャンセル）。キャンセルすれば何も失わず、次の同期でもう一度試す。
- 反映の失敗（`mergeFailed`）はやり直さずに終える。無人の自動 Push は 42 秒ごとに再試行されるので、
  同じ失敗（同じリモート SHA と理由）が続く間は通知を出し直さない。手動の操作では毎回知らせる。反映の成功、ダイアログの表示、
  通常の Pull / Push の成功で忘れる
- `pane-actions-factory` の `pushToGitHub()` は `initApp` の deps と `appActions` に渡る入口なので、オプションをそのまま `actions` に渡す
  （#321 までは引数を捨てていて、自動 Push の無人指定が実アプリで効いていなかった）

- **起動時**: `initApp` は dirty なキャッシュ（前回の未 Push の変更）があると、先にそれをストアへ読み込んでから起動時 Pull を始める
  （従来はキャンセル時に読み込んでいた。キャンセル時はすでに読み込み済みなので、そのまま操作可能）。これで起動時も他の経路と同じく
  ストアのローカルを比べられる
  - 先読み込みでは URL からの画面復元（`restoreStateFromUrl`）をしない。アーカイブの URL だと復元がアーカイブを読み込み、比較より前に
    アーカイブがロード済みになるため。復元は解決後に行う: キャンセルは `onCancel`、マージは Pull 成功と同じく反映後（await しない）、
    Pull 上書きは Pull 自身（第1優先の取得完了時）。先読み込みに失敗したときは、従来どおりキャンセル時に読み込む
  - 挙動の変化: 先読み込みでストアが dirty になるため、起動時の確認で「Pull でローカルを上書き」を選ぶと、Pull の blob キャッシュ
    （`isDirty` のときは使わない）が効かず全リーフを取り直す。大きいリポでは従来より遅くなる
- **リモートが進んでいない（`up_to_date`）とき**（起動時の未 Push 確認など）も比較を通す。base とリモートはどちらも
  `lastKnownCommitSha` のコミットになり、ローカルの変更だけが取り込まれる（反映でベースラインがそのコミットに揃う）。
  `lastKnownCommitSha` が無い（一度も同期していない）なら `baseUnavailable`
- **一度も同期していない（stale・`localCommitSha: null`）とき**（#360 T38）: 手元が `complete`（null のまま complete になるのは空のリポの Pull 成功だけ）なら、
  基準を「空」（ノート・リーフなし、既定の metadata、アーカイブも空）として比べる。基準のコミットは読まず、リモートだけ読む（`plan.baseSha` は null）。
  `complete` でなければ `baseUnavailable`。自動マージできないときのダイアログは、どの経路でも Pull / キャンセルの 2 択（`resolveConflict` が Push を外す）

### base の取り方

- base は **`lastKnownCommitSha` のコミットそのもの**（最後に Pull / Push で同期した時点）。リモートは stale 判定で得た
  **リモート HEAD の SHA**。どちらも `src/lib/api/github/snapshot.ts` の `fetchCommitSnapshot()` で
  commit → tree → metadata.json → 本文 blob を **SHA 指定**で読む（通常の Pull も #332 A 以降は ref で得たコミットに固定して読む。ここは基準コミットを呼び出し側が指定する）
- メモリ上のベースライン（`lastPushedNotes/Leaves`）は使わない。再起動・リポ切替の後は dirty なキャッシュから作られることがあり、base として信用できないため
- 本文はローカルの本文から git blob SHA を計算して取得キャッシュに入れておき、変わっていない本文は取りに行かない。base とリモートで同じ blob も1回だけ取る
- tree → ノート/リーフの組み立ては Pull と同じ `buildWorldStructure()`（`pull-map.ts`）
- アーカイブは、使っている端末（キャッシュが空でない）ではキャッシュをメモリに読んでから同じ方法で比較・マージする。使っていない端末は、Push が従来どおりリモートのアーカイブを保持する
  - アーカイブのキャッシュは常に「最後に同期したコミット（base）の内容 ＋ この端末の未 Push の編集」（[アーカイブの読み方](#アーカイブの読み方332-d)）なので、home と同じく base からの変更として比べられる
  - 安全網（`archiveOutOfDate`）: アーカイブのベースライン（読み込み時 / Push 時に `setArchiveBaseline` / `setLastPushedSnapshot` で控えた内容、`getArchiveBaseline()`）が
    base コミットのアーカイブと内容で一致しないときは判定不能にする（他端末が消したものを「ローカルにある」と誤認して復活させない）。
    ベースラインが GitHub から読んだ内容そのもの（`exact`）のときだけ確かめる。端末のキャッシュから読んだアーカイブは、ベースラインに未 Push の編集が入っていて
    一致で確かめられないので（`exact` でない）、キャッシュの不変条件を信頼する
- 通常の Pull（`pullFromGitHub` / `pullArchive`）は、#332 A 以降は ref で得たコミットを基準に tree と本文（Contents API の `?ref=`）を読むため、
  読んでいる間にリモートが進んでも別コミットの内容は混ざらない。読めない部分があれば Pull は失敗し、空や既定値の成功にはならない
  （詳細は [github-api.md](./github-api.md#pull-の読み込み規則332-a)）
- 比較の通信には上限（`MERGE_COMPARE_TIMEOUT_MS` = 20 秒、`sync/constants.ts`）がある。超えたら `AbortController` で打ち切り、
  fetch が abort に応じない場合も race で必ず抜けて `timeout`（判定不能）になる。Push preflight の UI ロックが通信待ちで解けなくなる経路は無い

### マージ判定（純粋関数）

`src/lib/sync/three-way-merge.ts`。ノート・リーフを ID で対応づけて判定する。

| ケース                                                                        | 結果                         |
| ----------------------------------------------------------------------------- | ---------------------------- |
| 片側だけの追加・編集・削除、双方が同じ変更                                    | 取り込む                     |
| 同じリーフの離れた行の編集                                                    | 行単位 diff3 で両方取り込む  |
| 同じ行・隣接行の相反する編集、同じ位置への別々の挿入                          | 競合 `content`               |
| 片側で削除、他方で編集                                                        | 競合 `deleteEdit`            |
| 名前・場所（親ノート）・バッジ（Priority のバッジを含む）を双方が別の値に変更 | 競合 `attribute`             |
| マージ後に同じ場所へ同じ名前ができる（Push でパスが重なる）                   | 競合 `pathCollision`         |
| 削除されたノートへの追加・移動、3階層以上になる移動                           | 競合 `structure`             |
| 並び順（order）の食い違い                                                     | 手元が並べ替えた親は手元の順 |

- 並び順（order）は親（ノートなら親ノート、リーフなら所属ノート）ごとに決める（#360）。基準と手元の両方にあり同じ親に残る項目の相対順を比べ、
  手元が変えていれば手元の順を採り、リモートで増えた（移された）項目をリモートの順で末尾に足して 0 から振り直す（重複・欠番なし）。
  同順位は ID で決める（配列の並びの違いだけでは並べ替えと見なさない）。手元で別の親から移した項目の order がリモートの追加と重なったときは、手元の項目を先に 0 から振り直して重複を残さない。
  変えていなければ従来どおりリモートの順。削除の詰め直しで値だけが変わっても並べ替えとは見なさない。競合にはしない。
  手元の並べ替えをマージで残してリモートと並びが違うとき、反映後に `isStructureDirty` を立てる（`worldOrderDiffers`）。並べ替えだけの違いは
  `refreshDirtyState` の差分に出ず、立てないと Push されないまま次の自動 Pull でリモートの順に戻ってしまう
- 行単位の差分は自前の Myers 差分（依存追加なし）。共通の先頭・末尾を除いてから差分を取り、編集距離が 2000（`MAX_EDIT_DISTANCE`）を超える大きな書き換えは
  中間部分を「全体が変更された」と扱う。そのため、片側が大きく書き換えたリーフをもう片側も編集していると、離れた行でも競合になる（安全側）
- 名前（リーフのタイトル・ノート名）の比較は、Push の正規化（`sanitizePathPart`）を通して行う。base / リモートは tree のファイル名から
  読むためサニタイズ済み（例: `11/25 memo` → `11-25 memo`、90文字 → 80文字、`a  b` → `a b`）で、ローカルは元の名前のままなので、
  そのまま比べると偽の改名・偽の「削除と編集」になる。採る値は元の名前（ローカルの表記を優先）。アーカイブのベースライン比較（`sameWorldContent`）も同じ。
  80文字を超える部分だけを変えた改名は、正規化すると改名前と同じ名前になるため「変更なし」と扱われる。その状態でリモートも改名していると、
  競合にならず黙ってリモートの名前が採られる（Push される実ファイル名は80文字で切れるので、内容は失われない）
- 同名衝突は表示名でなく、Push が実際に書き込むパス（`getFolderPath` / `buildPath`。リーフ名の `\/:*?"<>|#` を `-` に、連続空白を1つにし、80文字で切る）で判定する。
  表示名が違っても実パスが重なれば片方が黙って失われるため（例: 「TODO: x」と「TODO- x」）
- Priority（仮想リーフ）のバッジは metadata にだけある。片側だけの変更ならその側、双方が別の値に変えたら競合

### 「Pull で上書き」は衝突した範囲だけをリモートに（#360 T27）

`pull-dirty` / `startup-dirty` のダイアログで「Pull でローカルを上書き」を選んだとき、いまは**衝突した最小範囲だけ**をリモートの状態にし、衝突していない手元の変更（編集・追加・削除・並び順・アーカイブの変更）は残す。以前は全項目を捨ててリモートから取り直していた。

- 入口は `resolveConflict()` の中（`conflict-resolve.ts` の `overwriteConflictingOnly`）。選んだ時点の stale 判定でリモートを取り直し、`analyzeConflictMerge(…, { preferRemote: true })` で比べ直す。ダイアログを出してから選ぶまでに時間がたつため。反映は通常の自動マージと同じ `applyConflictMerge`（リモート HEAD の再確認・IndexedDB への先行保存・ベースラインと SHA をリモートに揃える）を使い、結果は `merged`（呼び出し側は Pull 完了として扱う）
- 衝突した項目の扱い（`three-way-merge.ts` の `mergeWorldPreferRemote`）: その項目を**リモートの状態**（あればリモートの版、無ければ無し）にする。
  **本文が衝突したリーフは行単位でなくリーフ単位**でリモートの版にする（ダイアログが衝突をリーフごとに見せているので、選んだときに見えていた範囲と一致する。手元だけで編集した行もそのリーフではリモートの版になる）。
  リモートで削除・手元で編集の項目は削除され、手元で削除・リモートで編集の項目はリモートの版が戻る。名前・場所・バッジの衝突はその項目をリモートの値に。同名衝突・構造の衝突は関わった項目をすべてリモートの状態にするので、手元だけで足した項目は消える
- 項目をリモートの状態にすると別の同名衝突などが新しく出ることがある。関わった項目（同名衝突の相手・親ノートなど）を足して、出なくなるまで繰り返す。関わった項目も置き換わるので、**衝突した項目に連動する項目は残らない**（削除されたノートへ手元で足したリーフ、同名衝突で手元だけ足した項目、置き換わった親ノートの下の項目など）。進まなくなったら、base と local にある全項目の ID をリモートの状態にする（フォールバック。リモートにだけある項目は元から取り込まれるので、結果はリモートそのもの）。反復は項目数で上限を設けるので必ず終わる。Priority のバッジの衝突はリモートの値
- **リモート自身が構造不整合**（3階層以上・存在しないノートを指すリーフなど）のときは、全項目をリモートの状態にしても衝突が残り、解けない。`mergeWorldPreferRemote` は `merged: null` を返し、`analyzeConflictMerge` は `unavailable('failed')` にする（home・アーカイブとも）。下の「ダイアログが衝突を見せていた場合」と同じく、全部上書きに落とさず `mergeFailed` で中止して手元を残す
- **ダイアログが判定不能（`pullOverwritesAll` を見せた）のとき**（基準が無い・手元が欠けうる・手元が空・リモートが取れない・オフライン・tree が大きすぎる・レート制限・時間切れなど）は、衝突箇所が分からないので**従来どおり全部上書き**（`pull` を返し、`pullFromGitHub` が全削除→取り直し。バックアップと失敗時の復元も従来どおり）。手元が欠けうるときに部分的に残すと、欠けた分がリモートでの削除に見えるため（#321・#332）。比べ直しでも判定できなければそのまま全部上書き
- **ダイアログが衝突を見せていた（範囲限定を約束した）とき**に、選んだ後の比べ直しが判定不能（時間切れ・レート制限・リモートが取れない・不整合など。反映前の変化の再試行後も同じ）になったら、黙って全部上書きにせず `mergeFailed`（`modal.pullOverwriteUnavailable` のトースト。何も進めず手元を残す）。試行上限（`keepsChanging`）で出たダイアログも、範囲を言い切れないので同じ扱い（本文に範囲の注記は添えない）
- 反映に失敗した・比較のたびに変わり続けた（上限 `MERGE_MAX_AUTO_ATTEMPTS`）ときも `mergeFailed`（何も進めず手元を残す。全部上書きには落とさない）
- 残った手元の変更は、リモートに対する未 Push の変更として dirty のまま残り、通常の Push / auto-push で送られる。通知は `modal.pullOverwriteDone`。件数は**最初の1巡で見つかった衝突の数**（ダイアログが見せた範囲）で、連動して置き換わった項目は数えない。1回目のダイアログの本文には、比較できたとき `modal.pullKeepsRest`（重なった項目と、それに連動する項目だけがリモートになる）、判定不能のとき `modal.pullOverwritesAll`（全部）を添えて範囲を伝える。試行上限のときは添えない
- 対象は `pull-dirty` と `startup-dirty` だけ。`stale-push` / `push-hang` の「Pull first」は従来どおり `pull` を返して Pull に入り、編集があれば続けて出る 2 回目の `pull-dirty` のダイアログで同じ規則が効く（1回目のダイアログの流れは変えない）
- 並び順は、衝突していない親は通常のマージ（手元優先）のまま。衝突した項目はリモートの順に従う
- GitHub / GitLab とも、比較と反映はプロバイダに依存しない層（`three-way-merge.ts`・`conflict-merge.ts`・`conflict-resolve.ts`）だけで行う

### 判定できないとき（従来の選択肢のみ・理由を表示）

`remoteStateUnknown`（stale 判定が check_failed）、`localIncomplete`・`completenessUnknown`・`localEmpty`（上記の「聞かずにマージしてはいけない内容」）、
`baseUnavailable`（base の SHA が無い・コミットが取れない）、`remoteUnavailable`、`metadataInvalid`（metadata.json が壊れている）、
`untracked`（base に metadata.json の ID が無いファイルがあり、読むたびに ID が変わって対応づけられない）、`archiveOutOfDate`（上記）、
`keepsChanging`（自動の試行が上限に達した）、
`timeout`（比較の通信が上限内に終わらない）、`tooLarge`（tree が truncated）、`rateLimited`、`failed`（予期しない例外）。
既知の限界: ノート名に `:` などサニタイズ対象の文字を含むリポでは、metadata のキー（Push 側の生の名前）と Pull 側の名前（サニタイズ後）が食い違い、
base が `untracked` と判定されて毎回マージ不可になる（既存のパス処理の不一致による。結果は安全側）。
全経路で同じ扱い（経路による対象外は無い）。

### ダイアログの表示

`showConflictDialog({ merge })`（`conflict-dialog.ts`）が本文の**先頭**に1行の要約（競合の件数 / 判定できない理由）を置く。経路ごとの説明、
SHA と push 番号、バグレポートの案内はその後ろに続く（全経路で同じ順。なぜ聞かれているのかを最初に読めるようにする）。
競合があるときは一覧（対象のパス・種類・該当行・ローカル/リモート双方の抜粋）を `choiceAsync` の `detail`（スクロール枠・等幅・テキスト描画）に出す。
一覧は 10 件・各抜粋 3 行 80 文字で打ち切る。本文やタイトルを含むが、診断ログには記録しない。
自動マージは診断ログに `auto-merge`（経路と結果だけ）を残す。

### マージの反映（`applyConflictMerge`）

1. リモート HEAD を読み直し（上限 `MERGE_HEAD_CHECK_TIMEOUT_MS` = 10 秒。超えたら `failed(remote)`）、比較時の SHA と違えば何も書き換えずに `changed`。ローカルが比較時の内容（Priority のバッジを含む）から変わっていても同様。
   IME 変換中の文字はストアに無く内容の比較では分からないので、反映で本文が変わる（消える）リーフを変換中のときも `changed` にする
   （`getComposingLeafIds()`。そのまま反映すると、変換の確定が反映前の本文でマージ結果を上書きし、リモートの変更が失われる）。
   この確認は保存の前と、保存の後でストアを書き換える直前の2回行う
2. 書き始める前に、キャッシュの記録 `cacheBroken` を立てる。下の保存し直しまで含めて IndexedDB がメモリと同じ内容に
   なったら下ろす。保存の失敗や途中の終了では記録が残り、中身と最後の同期コミットが食い違いうるキャッシュは、次の起動で
   マージも無人の自動 Push もしない。そのうえで、マージ結果を **先に IndexedDB へ保存して待つ**。失敗したら SHA・ベースライン・ストアを一切進めずに `failed(save)`（保存失敗の文言で知らせる）。
   SHA を先に進めると、保存失敗や強制終了で「SHA は新しいのに中身は古い」状態になり、次の比較で相手の変更を失うため。
   一部だけ保存できた場合や、保存の後でローカルが変わっていた（`changed(local)`）場合は IndexedDB がマージ結果のまま残るので、
   現在のメモリ（ノート・リーフ・ロード済みならアーカイブ）でベストエフォートに保存し直してから返す
3. ローカルのストア＝マージ結果（保存対象外の仮想ノート配下はそのまま残す）、ベースライン＝リモート、`lastKnownCommitSha`＝リモート SHA、
   `metadata`＝リモートの metadata を await を挟まずに一度に書き換える。`refreshDirtyState()` でローカル側の変更がリモートに対する dirty として残る
   書き換えた後に、メモリの内容をもう一度 IndexedDB に保存する。2 の保存を待つ間に背景化・離脱時の保存（#325）や自動保存が反映前の
   メモリを書くと、SHA だけが進んで中身が古いキャッシュになり、次の起動でリモートの変更を黙って巻き戻せるため
4. 開いているペインのノート/リーフは新しいオブジェクトに差し替え、本文が変わったリーフはエディタへ流す。開いていたものがマージで消えた場合は Pull と同じく URL から復元する

経路ごとの続き:

- **Push**: 反映後に Push をやり直す（stale 判定から通常どおり）。リモート確認や保存に失敗したら何もせず終える
- **Pull**: 反映で Pull を完了する（`isPullCompleted = true`。全件の取り直しはしない）。ローカル側の変更は未 Push のまま残り、通常の Push / auto-push で送られる

pull-dirty の比較中は UI をロックしないので編集できる。その間の編集は上記の確認で検出してやり直す。
開いているエディタは本文を差し替えるだけで開き直さない。カーソルは文字位置のまま（新しい長さに収める）なので、
カーソルより前にリモートの行が増減すると、見た目の位置はずれる。
この差し替えの後、そのエディタの**取り消し履歴を作り直す**（`syncLeafEditors(..., { undoable: false })`。CodeMirror の `history` を
`Compartment` に入れ、一度外して入れ直す）。取り消せると本文がマージ前に戻り、基準はリモートに進んでいるので、次の Push が競合にならずに
リモート側の変更を消すため。差し替えを履歴に入れないだけだと、それより前の履歴が全置換を通して写像され、取り消し・やり直しで別の位置に
文字が混ざる。本文が変わったリーフでは、それより前の入力は取り消しもやり直しもできない（反映後の入力は取り消せる）。本文が変わらないリーフの
履歴は残る。

キャンセル・比較失敗・反映前のリモート確認失敗・保存失敗ではストア・ベースライン・SHA を書き換えない（IndexedDB は上記のとおりメモリの内容に戻す）。反映後の Push が失敗しても、マージ結果は dirty として手元に残る。

テスト: `three-way-merge.test.ts`（diff3・ノート/リーフ単位）、`snapshot.test.ts`、`conflict-merge.test.ts`（比較・反映・比較後の変化）、
`conflict-dialog.test.ts`（表示）、`conflict-resolve.test.ts`（4経路で同じ自動マージ・ダイアログ・上限・通知の扱い）、`MarkdownEditor-merge-undo.dom.test.ts`（取り消し履歴）、`git.test.ts`（Push / Pull / 起動時の続き）。

## アーカイブの読み方（#332 D）

アーカイブのキャッシュ（IndexedDB の `archiveNotes` / `archiveLeaves`）は、常に「**最後に同期したコミット（`lastKnownCommitSha`）の内容 ＋ この端末の未 Push の編集**」を保つ。
home のキャッシュと同じ基準にそろえることで、Push・マージがアーカイブを「基準からの変更」として安全に比べられる。以前は開くたびにブランチ先頭を読み直し、
読み込みに失敗するとキャッシュのまま「読み込み済み」になり、未 Push の移動を黙って上書きしていた。

| 場面                                                                                   | 動き                                                                                                                                                                                                                                                                                                                                                                                          |
| -------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| アーカイブを開く（`performArchiveLoad` / 移動の前の読み込み。`loadArchiveIntoStores`） | 端末にキャッシュがあればそれを使い、**通信しない**。無いときだけ `lastKnownCommitSha` のコミットで読む（`pullArchive(settings, { commitSha })`。ref は読まない）。読めなければロードせず、エラートーストで知らせる（キャッシュへ黙って戻らない）                                                                                                                                              |
| 最後に同期したコミットが無い                                                           | 同期が完了した空のリポジトリなら空のアーカイブ。同期が完了していなければ失敗                                                                                                                                                                                                                                                                                                                  |
| 通常の Pull（home）                                                                    | アーカイブを使っている端末（メモリにロード済み、またはキャッシュが空でない）は、アーカイブも**同じ tree・同じコミット**から読み直す。ロード済みならメモリも差し替え、キャッシュだけなら メモリに載せずキャッシュを新しいコミットにそろえる。使っていない端末は読まない。アーカイブ部分の失敗（metadata.json・本文）は Pull の失敗（`E-4xxx`）で、アーカイブのメモリ・キャッシュは書き換えない |
| Push・自動マージ・マージ前の比較                                                       | アーカイブを使っている端末は、キャッシュをメモリに読んでから比較・送信する（通信しない）                                                                                                                                                                                                                                                                                                      |
| リポ切替                                                                               | メモリのアーカイブをリセットする（ロード済みの印も下ろす）。キャッシュは消さない（#332 C）                                                                                                                                                                                                                                                                                                    |

- 他の端末のアーカイブの変更は、この端末で次に Pull するまで見えない（home と同じ扱い）。開いても最新にはならない
- キャッシュから読んだアーカイブのベースラインは「コミットの内容そのもの」ではない（`getArchiveBaseline().exact === false`）。GitHub から読んだ・Pull・Push・マージで揃えたときは `exact`
- アーカイブを全部 home に戻して未 Push のまま再起動すると、キャッシュが空なので「使っていない」扱いになり、Push はリモートのアーカイブを残す。home とアーカイブに重複するが、消えはしない

### 旧版のアーカイブのキャッシュ（更新後の最初の 1 回）

#332 D より前の版は、通常の Pull でアーカイブがメモリに無いとアーカイブのキャッシュを更新しなかった。そのため旧版が作ったキャッシュは、最後に同期したコミットより古いことがある。
新版はキャッシュを「そのコミットの内容 ＋ 編集」と信じて通信せずに使うので、古いままだと、更新後の最初の Push が他端末のアーカイブの更新を巻き戻す。
これを避けるため、「Pull で全件がそろったことがある」の永続の記録（`byRepo[リポ].pulledGen`）に世代を付けた（現行 2）。旧版の記録（`pulledOnce`）は読まず、
更新後は各リポが「記録なし」（`completenessUnknown`）に戻る。結果、更新後の最初の起動で各リポが 1 回 full Pull し（#332 B の起動時の判定）、
アーカイブを使っている端末ではアーカイブもその Pull で最後に同期したコミットにそろう。未 Push の編集がある旧キャッシュは、黙って捨てず既存の競合の流れに乗る
（記録なしなので自動マージはせず、確認画面で Pull / Push / キャンセルを選ぶ。手動 Push も記録なしの確認が出る）。
新しい永続状態・確認画面は増やしていない（既存の記録のキーの世代を上げただけ）。

残るリスク:

- 更新後の最初の Pull が成功するまでの間（起動時の Pull が失敗した・オフライン・確認でキャンセルした）は、旧キャッシュのアーカイブを開いて見ることはでき、古いことがある。
  送る側は止まる: 手動 Push は記録なしの確認、無人の自動 Push は止めて一度だけ通知（#332 D）、自動マージは `completenessUnknown`。確認で「Push でリモートを上書き」を選べば、古いアーカイブごと送る（明示の選択）
- 更新直後は、全リポが 1 回 full Pull になる（アーカイブを使っていないリポも。B と同じ影響）

候補にして採らなかった案: キャッシュの未編集の本文の blob SHA を C の tree と照合する案は、開く時に通信しない（決定事項）と衝突し、Push 時も tree の追加取得が要るため採らなかった。

### アーカイブの取得失敗と Pull

アーカイブを使っている端末では、アーカイブの metadata・本文が 1 件でも取れないと、Home が全部取れていても Pull 全体が失敗する（安全側。アーカイブだけ古いまま
`lastKnownCommitSha` が進むと、キャッシュの不変条件が崩れるため）。失敗は `pullIncomplete`（E-4008 など）として既存の復旧の流れに乗り、再試行（もう一度 Pull）で復旧する。
アーカイブの失敗は、Pull の進行の途中までは積み上がらない（Home の本文は blob SHA キャッシュで次回省けるが、アーカイブ部分が取れるまで成功にならない）。

### 別リポのキャッシュを読まない

リポ切替の rehydrate が保留される間（Push・Pull・アーカイブ読込の最中に切り替えた場合）は、設定のリポ名が新リポで、開いている DB は旧リポのままになる。
その間にキャッシュを読むと別リポの内容を表示・送信するので、キャッシュは必ず `readArchiveCache()`（`src/lib/archive-cache.ts`）を通して読む。
開いている DB が設定のリポのものでない（`loadArchiveCacheForRepo` が `null`）、リポ切替が保留中（`appState.pendingRehydrateRepo`）、読んでいる間に設定のリポが変わった、のいずれかなら読まず、
呼び出し側は何もせずに中止する（開く: `toast.archiveOpenBlocked` / Pull: エラートースト / Push: 送らない / マージ: 判定不能 `failed`）。
新しい永続状態は持たない（開いている DB のリポ名は storage.ts のメモリ上の値）。
また、アーカイブの読み込みの途中でリポが切り替わった場合は結果を捨て、rehydrate はメモリのアーカイブ（ロード済みの印も）をリセットする
（内容だけ空にして「空のアーカイブ」として Push されるのを防ぐ）。

### 複数タブ: 内容を書いたタブが基準も書く（#332 F）

同じ端末で複数のタブ（ブラウザのタブ複数、PWA とブラウザ）を開くと、キャッシュの内容（IndexedDB。タブで共有）と最後に同期したコミット
（`byRepo[リポ].lastKnownCommitSha`。localStorage、タブで共有）を別々のタブが書ける。タブ A が Pull して基準を C2 にし、メモリが C1 のままのタブ B が
編集を保存すると、内容は「C1 ＋ B の編集」なのに基準は C2 のままになる。再起動すると、タブ A の Pull で入った項目が「手元の削除」に見え、
基準が HEAD と同じなので stale にもならず、次の Push でリモートから消える。

直し方は、キャッシュの保存の唯一の出口（`storage.ts` の `saveCacheStore`。notes・leaves・アーカイブの 4 つの保存が通る）で、保存に**成功した後**に、
保存したタブのメモリの `lastKnownCommitSha` をリポの記録へ書くこと（内容が先、基準が後）。最後に内容を書いたタブの基準が残るので、上の例では
再起動すると基準は C1 のまま HEAD（C2）と違い、stale として 3 方向マージに回り、タブ A の追加が残る。新しい永続値・確認画面・タブ間の通信は増やしていない。

- メモリの値の取得元は `initStoreEffects`（`persistence-effects.svelte.ts`）が登録する（`storage.ts` はストアを import できないため）。
  既存の「基準が変わったら記録する」$effect はそのまま残る。どちらも同じタブの同じ値を書くので、書き手が食い違わない
- 書かない場合: メモリの値が `null`（記録を消さない）、リポ切替・rehydrate 中（`isRehydrating`。メモリの値がどのリポのものか確かでない）、
  保存先のリポ（保存の開始時に固定）が完了時に開いている DB・設定のリポと違う（旧リポのメモリを新リポの記録に書かない）、保存の失敗（`cacheBroken` を立てるだけ）。
  記録の書き込みが失敗しても、キャッシュの保存は成功のまま
- Pull の途中の保存（`isFirstPriorityFetched` が false の間の部分保存）は、Pull の完了前でメモリの基準は旧コミットのまま。これも「内容を書いたタブの基準」を
  書くだけで、`cacheBroken` が立っているので既存の安全装置（自動マージ・手動 Push の確認）がそのまま効く

残るリスク:

- キャッシュの保存（IndexedDB）と基準の記録（localStorage）は別の書き込みなので、その間で終了すると組がずれうる
- 別のタブが別の store（notes と leaves、アーカイブ）を書いた混在では、store ごとに内容の出どころが違う。新しいコミット由来の内容が「手元の編集」に見え、
  リモートがさらに変えた分を巻き戻しうる（同じ内容なら害はない）。metadata（別の DB）も同様
- リポ切替の前に走る旧リポの保留保存の flush は、`setRehydrating(true)` の後なので基準を記録しない（その 1 回は F の保護が効かないだけで、害はない）
- 基準が記録されても、タブ B が古い内容で自動 Push すれば、stale 判定（基準 ≠ HEAD）で止まり、マージの流れに乗る。タブ間の通信（BroadcastChannel）は作っていない

## 自動Push処理

### 自動Pushの条件

ダーティな状態で**最後のユーザー操作から42秒**（`AUTO_PUSH_INTERVAL_MS`）無操作が続くと`shouldAutoPush`が立ち、以下の条件をすべて満たす場合に`pushToGitHub()`を呼び出します：

1. タブがアクティブ（`document.visibilityState === 'visible'`）
2. GitHub設定済み
3. Pull/Push中でない（background push 含む）、かつアーカイブロード中でない
4. 初回Pull完了済み（`isFirstPriorityFetched`）

自動Pushも`pushToGitHub()`を呼ぶため、手動Pushと完全に同じ排他制御が適用されます。

### stale判定の preflight 一本化（#235）

以前は auto-push 側でも自前の stale check + 衝突ダイアログを実行してから `pushToGitHub()` を呼んでいたが、「Pushでリモートを上書き」を選んでも preflight が再び同じ stale を検知して**同一ダイアログが2連続で表示**され、GitHub Refs API の二重呼び出しにもなっていた。現在は `pushToGitHub({ unattended: true })` の1呼び出しに一本化し、stale 判定・push-in-flight 救済・衝突ダイアログ（選択肢と診断情報を含む）はすべて preflight 側が担う。`unattended: true` は無人発火を表すオプションで、`check_failed`（オフライン等）のときは Push を強行せず静かに中止する（旧実装の「静かにスキップ」挙動を維持）。

タイマー（`resetAutoPushTimer()`）は Push 試行の**前に**リセットする。preflight のダイアログでキャンセルされたり Push が失敗して dirty のまま残っても、1秒ごとの再発火にならず次の試行は42秒後になる（旧実装の cancel / check_failed 時と同じ間隔）。

### 自動Pushフロー

```mermaid
flowchart TD
    Timer[無操作42秒で<br/>shouldAutoPush] --> Active{アクティブ?}
    Active -->|No| Skip[スキップ]
    Active -->|Yes| Config{GitHub設定?}
    Config -->|No| Skip
    Config -->|Yes| Sync{Pull/Push/<br/>ArchiveLoad中?}
    Sync -->|Yes| Skip
    Sync -->|No| First{初回Pull完了?}
    First -->|No| Skip
    First -->|Yes| Reset[タイマーリセット]
    Reset --> Push[pushToGitHub<br/>unattended: true]
    Push --> Note[stale判定・救済・衝突ダイアログは<br/>preflight側で実施 #235]
    Note --> End[完了]
```

---

## Push回数カウント機能

### 概要

アプリの使用状況を可視化するため、GitHub Push回数をカウントして統計情報として表示します。

### データ構造

Push回数は `metadata.json` の `pushCount` フィールドに保存されます。

### Push時の自動インクリメント

`pushAllWithTreeAPI` 関数内で、既存ツリーのblob SHAからBlob APIでmetadata.jsonを読み取り、`pushCount` を+1してmetadata.jsonに保存します。
Contents APIではなくBlob APIを使うことで、同一commitのtreeから確実に読み取り、race conditionによるpushCountリセットを防止しています。

- treeにmetadata.jsonがない場合 = 初回Push → pushCount=0から開始（正常）
- Blob API失敗時 = APIエラー → pushをabortしてユーザーに再試行を促す

### Pull時のデータ取得

`executePull` 関数内で、metadata.jsonから `pushCount` を取得し、Svelteストアに保存します。後方互換性のため、フィールドが存在しない場合は0として扱います。

### UI表示

StatsPanel.svelte でホーム画面の右下に`lastPulledPushCount`を統計情報として表示します。Push成功後はリモートから最新の`pushCount`を取得して更新するため、常に正確な値が表示されます。

なお、stale検出は`pushCount`ではなくcommit SHA比較で行われます（`lastKnownCommitSha`ストア）。詳細は[stale-detection.md](./stale-detection.md)を参照。

---

## データ損失バグの撲滅

### 発生していた問題

Pull実行中にPushが開始されると、以下のような順序でデータ損失が発生していました：

1. Pull開始
2. Pull中にPushボタンをクリック
3. Push処理がロック取得前の非同期処理（flushPendingSaves等）を実行
4. その間にPullが完了し、leaves.set([]) でデータをクリア
5. Pushが実行され、空のデータをGitHubにPush
6. リーフが消失

### 解決方法

1. **ロック取得を最初に**: すべての非同期処理の前にロックを取得
2. **finally句で解放**: 必ずロックを解放
3. **Promise版ダイアログ**: ダイアログ表示中もロックを保持
4. **統合関数**: すべての操作が1つの関数を通るため、抜け穴がない

### 修正箇所

| 修正前                                                              | 修正後                                                                             |
| ------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `handlePushToGitHub()` + `executePushInternal()`（2関数）           | `pushToGitHub()`（1関数）                                                          |
| `handlePull()` + `executePullInternal()`（2関数）                   | `pullFromGitHub()`（1関数）                                                        |
| `showConfirm(message, onOK, onCancel)`（コールバック版）            | `await confirmAsync(message)` / `await choiceAsync(message, options)`（Promise版） |
| `await flushPendingSaves(); isPushing.value = true`（ロックが遅い） | `isPushing.value = true; await flushPendingSaves()`（ロックが早い）                |

### 動作フロー（例：自動Push中にPullボタンをクリック）

1. 自動Push開始
2. pushToGitHub() → canSync OK → isPushing.value = true（即座にロック）
3. flushPendingSaves() 実行中...
4. Pullボタンをクリック
5. pullFromGitHub() → canSync → isPushing.value = true を検出 → return
6. Pull は実行されない ✅
7. Push処理が完了
8. isPushing.value = false（ロック解放）

---

## 不完全Pull時のデータ保護

### 発生していた問題

Pull中に一部のリーフ取得が失敗すると、不完全な状態でPull成功と判定され、次のPushでデータが消失する可能性がありました：

1. Pull開始、10並列でリーフ取得
2. 一部のリーフで取得失敗（ネットワーク遅延等）→ `return null`で除外
3. Pull成功として処理、不完全なリーフリストがIndexedDBに保存
4. ユーザーがPush
5. GitHubにあるが、IndexedDBにないリーフが「削除された」と判定
6. リーフ消失

### 解決方法

1. **失敗検出**: リーフ取得失敗を`failedLeafPaths`配列に記録
2. **Pull全体を失敗扱い**: 1件でも失敗があれば`success: false`を返す
3. **UIロック維持**: `isFirstPriorityFetched = false`でガラス効果を維持
4. **isPullCompleted = false**: Pull失敗パス全体で`isPullCompleted`を`false`に設定し、フッタボタンを無効化
5. **メモリ上のストアクリア**: 不完全なデータでのPushを防ぐ
6. **IndexedDBには取得済みリーフを保持**: 次回Pullのblob SHAキャッシュとして再利用し、API呼び出し数を削減する。**#207**: `saveLeaves` / `saveNotes` は `await` してから Pull サイクルを閉じる（fire-and-forget だと次回 Pull の `createBackup()` が空 IndexedDB を読み、毎回ゼロから再取得してしまうため）

### 不完全Pull時の動作

- UIはガラス効果でロック（初回Pull前と同じ状態）
- オフラインリーフのみ編集可能
- ノート・リーフの作成・編集・削除は不可
- IndexedDBに途中まで取得したリーフが保存される（次回Pull時にキャッシュヒットでスキップ）
- Pushボタンは機能しない（`canSync`チェックで弾かれる）
- 再度Pullを試行してすべてのリーフを取得する必要がある

### Pull失敗時のバックアップ復元

Pull失敗時のバックアップ復元は**初回Pull（`isInitialStartup = true`）ではメモリにリストアしない**。

- **初回Pull失敗**: メモリ（`notes.value`/`leaves.value`）にはリストアしない（UIはガラス状を維持）。ただしIndexedDBにはバックアップを書き戻し、次回PullのblobSHAキャッシュを保全する。オフラインリーフのみ操作可能。`online`イベントでオンライン復帰を検知し、自動でPullをリトライする
- **非初回Pull失敗**: 直前の同期済みデータからメモリとIndexedDBの両方にバックアップ復元する（作業中の状態を保護）

失敗した時点で編集をロックし（`isFirstPriorityFetched = false`）、Pull 中の編集で残った保留中の自動保存を取り下げる（#332 E）。後から発火すると、空や部分的なストアで、書き戻したキャッシュを全置換するため。非初回Pullでは、バックアップを戻せた場合だけロックを解除する。初回Pull失敗と、バックアップを戻せなかった場合は、第1優先の取得後であってもロックしたままになる。

Pull の開始時は、バックアップ（`createBackup()`、IndexedDB を読む）の前に保留中の保存を実行する。直前の編集をバックアップに含めるため。この保存が失敗した（保存先が書けない）場合は、直前の編集がバックアップに入らず、Pull が失敗したときの復元で失われる。失敗は再試行の間コンソールにしか出ない（詳細は [storage.md](../storage.md)）。開始時にストアを空にした後も、保留（保存失敗の再試行を含む）を取り下げる。

初回Pull時にメモリにリストアすると、同期未完了のまま編集可能になり、オンライン復帰後のPullで上書きされるリスクがある。IndexedDBへの書き戻しはキャッシュ目的のみで、UIの状態には影響しない。

---

## アーカイブロード中の操作制限

### 発生していた問題

ホームのPull中にアーカイブビューに切り替えると、アーカイブのPullが並行で走り始めます。ホームのPull完了時にアーカイブのPullが未完了でもPushボタンが有効になり、不完全なアーカイブデータがPushされる可能性がありました。

### 解決方法

`isArchiveLoading`フラグを既存の`isPulling`/`isPushing`と同列の排他条件に追加しました。

**ブロックされる操作:**

| 操作                                    | ブロック条件                                                                                          |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| ワールド切り替え（`handleWorldChange`） | `isPulling \|\| isPushing \|\| isPushingBackground \|\| isArchiveLoading`                             |
| Pull実行（`pullFromGitHub`）            | `isPulling \|\| isPushing \|\| isPushingBackground \|\| isArchiveLoading`（前3項は`canSync()`が判定） |
| Push実行（`pushToGitHub`）              | `isPulling \|\| isPushing \|\| isPushingBackground \|\| isArchiveLoading`（前3項は`canSync()`が判定） |
| ノート移動（`moveNoteToWorld`）         | `isPulling \|\| isPushing \|\| isPushingBackground \|\| isArchiveLoading`                             |
| リーフ移動（`moveLeafToWorld`）         | `isPulling \|\| isPushing \|\| isPushingBackground \|\| isArchiveLoading`                             |
| 自動Push/自動Pull                       | `isPulling \|\| isPushing \|\| isPushingBackground \|\| isArchiveLoading`                             |

**UIの制御:**

- `canPull`/`canPush`リアクティブ宣言に`!isArchiveLoading`条件を追加
- Breadcrumbsコンポーネントに`isSyncing`プロパティを追加し、Pull/Push中はワールド切替ドロップダウンを無効化

---

## 設定画面でのPush/Pull

### 設定画面を開くとき

設定画面を開くときに**Pushは実行しない**。以前はリポジトリ変更前のデータ保全のために強制Pushを行っていたが、リポジトリを変更する＝新しい環境で作業したいユースケースであり、旧データの保全は不要と判断して廃止した。

### 設定画面を閉じるとき

設定画面を閉じるときに**Pullが実行されるのは、リポジトリまたはトークンが変更された場合、もしくはインポートが行われた場合のみ**（`handleCloseSettings()`）。テーマやツール名だけの変更ではPullは実行されない。

さらに、**トークンまたはリポジトリ名が空・認識できない場合**（`hasValidConfig = false`。`isSyncConfigured` が偽）は**Pullを実行せず、初回Pull前の状態に戻す**（`isPullCompleted = false` → `isFirstPriorityFetched = false` + `resetForRepoSwitch()` + `archiveLeafStatsStore.reset()`）。これにより、設定が不完全な状態でデータ操作が行われることを防ぐ。

Pull/Push（背景Push含む）/アーカイブロード中に設定画面を閉じた場合は、即時Pullではなく**予約Pull**に切り替える。`pendingRepoSync = true` を立て、進行中の同期処理が完了した直後に、最新の `settings.repoName` / `settings.token` に対して `pullFromGitHub(false)` を1回だけ自動実行する。

**Pullが失敗した場合**も同様に、`isPullCompleted = false`となるため初回Pull前の状態にリセットされる（`isFirstPriorityFetched = false` + `resetForRepoSwitch()` + `archiveLeafStatsStore.reset()`）。

### リポジトリ変更時の注意表示

リポジトリ名（`settings.repoName`）が設定画面内で変更された場合、赤い警告メッセージを表示する。これは設定を閉じると新しいリポジトリからPullされることをユーザーに明示するため。

- 初回設定（空欄→入力）の場合は警告不要
- 変更を元に戻した場合は警告が消える

---

## リポジトリ切替時の状態リセット

### 背景

リポジトリを切り替えた際、旧リポの状態（アーカイブデータ、commit SHA、ダーティスナップショット等）が残っていると、新リポに対して誤ったデータがPushされたり、stale検出が誤動作する可能性がある。これを防ぐため、リポ切替時に全リポ固有状態を一括リセットする。

### トリガー

`handleSettingsChange()`内で`repoName`または`token`の変更を検知すると、以下を実行する：

- **リポジトリ名の変更時**: `appState.repoChangePending = true`を設定し、`resetForRepoSwitch()`で全リポ固有状態を一括リセットする
- **トークンの変更時**: `githubSettingsChangedInSettings = true`を設定する（リセットは不要。同じリポに対して新トークンで再接続するため）
- **いずれの変更でも**: `githubSettingsChangedInSettings = true`が設定され、設定画面を閉じる時にPullが実行される

1. `appState.isPullCompleted = false` / `appState.isFirstPriorityFetched = false`（操作ロック、リポ名変更時のみ）
2. `appState.repoChangePending = true`（リポ名変更時のみ。設定を閉じた後の「予約中」バッジに使う）
3. `resetForRepoSwitch()`（stores/repo-switch-reset.tsの一括リセット関数、リポ名変更時のみ。#300でstores.svelte.tsから分割）
4. `updateSettings(next)`後、`archiveLeafStatsStore.reset()` → アイドルなら`rehydrateForRepo()`をfire-and-forget、ビジーなら`pendingRehydrateRepo`に退避（リポ名変更時のみ。図2参照）
5. `githubSettingsChangedInSettings = true`（リポ名またはトークン変更時のPull判定用フラグ）

```typescript
// pane-actions-factory.svelte.ts handleSettingsChange() 内（要旨）
// 切替かどうかは保存キーで決める（綴りだけ違う同じリポは切替にしない。#378）
const nextRepoKey =
  payload.repoName !== undefined ? getSyncTarget({ repoName: payload.repoName }).key : null
const repoChanged =
  payload.repoName !== undefined && nextRepoKey !== getSyncTarget(settings.value).key
const tokenChanged = payload.token !== undefined && payload.token !== settings.value.token
if (repoChanged) {
  appState.isPullCompleted = false
  appState.isFirstPriorityFetched = false
  appState.repoChangePending = true
  resetForRepoSwitch()
}
updateSettings({ ...settings.value, ...payload })
if (repoChanged) {
  archiveLeafStatsStore.reset()
  // idle → rehydrateForRepo() fire-and-forget / busy → pendingRehydrateRepo に退避（図2参照）
}
if (repoChanged || tokenChanged) {
  githubSettingsChangedInSettings = true
}
```

---

### 図1: 操作排他マトリクス

横軸は現在のアプリ状態、縦軸は試みる操作。5つの主要操作（Pull / Push / ArchiveLoad / WorldSwitch / RepoSwitch）の排他関係を示す。

#### 操作 × 状態 の排他表

|                                           | 通常 | Pull中        | Push中      | ArchiveLoad中 | リポ切替直後（Pull前） |
| ----------------------------------------- | ---- | ------------- | ----------- | ------------- | ---------------------- |
| **手動Pull**                              | 許可 | ブロック      | ブロック    | ブロック      | 許可（自動実行）       |
| **手動Push**                              | 許可 | ブロック      | ブロック    | ブロック      | ブロック（注1）        |
| **自動Push（42秒）**                      | 許可 | ブロック      | ブロック    | ブロック      | ブロック（注2）        |
| **自動Pull（stale検出）**                 | 許可 | ブロック      | ブロック    | ブロック      | ブロック（注3）        |
| **ワールド切替（Home↔Archive）**          | 許可 | ブロック      | ブロック    | ブロック      | ブロック（注4）        |
| **ノート/リーフ移動（World間）**          | 許可 | ブロック      | ブロック    | ブロック      | ブロック（注4）        |
| **ノート/リーフ作成・削除**               | 許可 | 条件付き(注5) | 許可        | 許可          | ブロック（注4）        |
| **リーフ編集**                            | 許可 | 条件付き(注6) | 許可        | 許可          | ブロック（注4）        |
| **設定画面を開く**                        | 許可 | 許可          | 許可        | 許可          | 許可                   |
| **リポ切替（設定画面内）**                | 許可 | 許可（注7）   | 許可（注7） | 許可（注7）   | 許可                   |
| **アーカイブPull（handleWorldChange）**   | 許可 | ブロック      | ブロック    | ブロック      | ブロック（注4）        |
| **アーカイブPull（restoreStateFromUrl）** | 許可 | 待機（注8）   | 待機（注8） | 待機（注8）   | 待機（注8）            |

**注釈:**

1. `isFirstPriorityFetched = false`により`canPush`が`false`→Pushボタン無効
2. `isDirty = false`（resetForRepoSwitchでクリア済み）→自動Push条件不成立
3. `lastStaleCheckTime = 0`→`canPerformCheck()`が`false`→チェック自体が実行されない
4. `isFirstPriorityFetched = false`によりUIガラス効果で操作不可
5. `isPullCompleted = false`の間はフッタボタンが無効。`isFirstPriorityFetched = true`後は作成/削除可能
6. `isFirstPriorityFetched = true`後のみ編集可能（第一優先リーフ取得完了後）
7. 設定画面は常に開ける。リポ切替を実行すると`resetForRepoSwitch()`が即座に呼ばれ、進行中のPull/Pushには影響しない（完了しても`isArchiveLoaded`等がリセット済みのため無害）
8. `handleWorldChange()`と異なり「ブロックして即 return」ではない（#314）。`restoreStateFromUrl()`は deep-link で開いた URL を必ず解決する必要があるため、Pull中/Push中/ArchiveLoad中（リポ切替直後の rehydrate 実行中を含む）は busy が解消するまで待ってから続行する。待機は`waitForRehydrate()`（rehydrate専用、#297）→`waitForSyncIdle()`（Pull/Push/背景Push/ArchiveLoad、#314 S1: 対象フラグの setter からの通知で待つ。ポーリングではない）の2段（#314 M2: `waitForSyncIdle()`の busy 判定に`isArchiveLoading`も含むため、`performArchiveLoad()`を経由しない自前ロード（`moveNoteToWorld()`/`moveLeafToWorld()`）が進行中でも二重ロードしない）。archive を必要としない（または既にロード済みの）pane は待たずに即解決し、archive 待ちが要る pane だけ待機後に解決する（#314 M4a）

#### 5操作間の排他関係（クロスリファレンス）

以下の表は、行の操作が実行中に列の操作を開始しようとした場合の結果を示す。

|            | Pull開始 | Push開始 | ArchiveLoad開始 | WorldSwitch開始 | RepoSwitch開始 |
| ---------- | -------- | -------- | --------------- | --------------- | -------------- |
| **Pull中** | -        | ブロック | ブロック        | ブロック        | 許可（注7）    |
| **Push中** | ブロック | -        | ブロック        | ブロック        | 許可（注7）    |
| **AL中**   | ブロック | ブロック | -               | ブロック        | 許可（注7）    |
| **WS中**   | 条件付き | 条件付き | 条件付き        | -               | 許可           |
| **RS中**   | 自動実行 | ブロック | 許可（注8）     | 許可（注8）     | -              |

※ AL = ArchiveLoad、WS = WorldSwitch、RS = RepoSwitch

8. #297 should5: `RS中`（rehydrateForRepo実行中）に ArchiveLoad/WorldSwitch を開始しても拒否（ブロック）はしない。ワールド表示自体は即座に切り替わるが、`handleWorldChange()`/`moveNoteToWorld()`/`moveLeafToWorld()`のアーカイブロード（IndexedDB読み書き）は開始前に`waitForRehydrate()`でrehydrateの完了を待ってから実行される（旧/新DBの取り違え防止）。
   - #297 must1: `moveNoteToWorld()`/`moveLeafToWorld()`は`waitForRehydrate()`を関数冒頭・Pull/Push/ArchiveLoad判定より前に置く（判定は待機後の状態で1回だけ行う。pull/push preflightと同じ形）。
   - `handleWorldChange()`はワールド表示の即時切替（上記）を保つため、判定→`waitForRehydrate()`→**再判定**の順にする。冒頭の判定は待機前の状態（＝ワールド表示は即座に切り替える）、アーカイブロード開始直前にもう一度`getWorldForPane(pane) === 'archive'`・設定の有効性・`isPulling || isPushing || isPushingBackground || isArchiveLoading || isArchiveLoaded`を判定する（#297 N-a）。ペインが archive 表示でなくなった／設定が無効化された／AL中／既にロード済みなら、そのまま打ち切って何もしない。
   - #297 4巡目: 再判定が`isPulling || isPushing || isPushingBackground`を理由に打ち切った場合だけは、Pull/Push はアーカイブをロードしないため、そのまま終わるとワールド表示は切り替わっているのにアーカイブが未ロード（`isArchiveLoaded=false`、画面が空）のまま残ってしまう。以前は`appState.pendingArchiveLoad`を立てて同期完了後に自動再開していたが、保留中の rehydrate を無視して旧リポの IndexedDB に新リポのアーカイブを保存する／例外が Pull/Push に伝播する／配線が未テストといった新たなバグを生んだため撤去した。現在はこの場合、そのペインのワールド表示を切替前（= home）に戻す（`leftWorld`/`rightWorld`を直接更新し、view が `home` のままなら`goHome()`（待機中にメディア画面等へ移っていたら上書きしない、#297）、その後`refreshBreadcrumbs()`。`showPullToast(toast.archiveOpenBlocked)`で開けなかったことを案内する。`handleWorldChange()`を再帰呼び出しはしない。busy 判定で即 return し戻し処理自体が発火しないため）。これにより冒頭の busy 判定がワールド切替自体を拒否したときと同じ結果になり、「archive 表示なのに未ロード」の残留状態を作らない。ただし別ペインの AL が進行中/ロード済み（直前の判定分岐）の場合は戻さない（その場合は表示が正しく埋まるため）。待機中にユーザー操作でそのペインが既に別ワールドへ移っていた場合（1つ上の判定分岐）も触らない。
   - #297 S-b: アーカイブロードのロック（`appState.isArchiveLoading = true`）は、この再判定を通過した直後・IndexedDB読出し（`loadArchiveCacheIntoMemory()`）を`await`する前に同期的に取得する。読出し完了後に取得すると、読出し中はロックが無い窓ができ、その間に割り込んだ Pull がアーカイブロードと並走できてしまう。`restoreStateFromUrl` の URL 復元時アーカイブロードも `performArchiveLoad()` 経由で同じタイミングでロックを取る（#307）。
   - #314: `performArchiveLoad()` 自体を再入安全にした。`handleWorldChange()`のロード進行中に popstate 等で`restoreStateFromUrl()`からも呼ばれると、従来は`pullArchive()`が2本走り、先に終わった方の`finally`が`isArchiveLoading=false`にしてもう片方の`pullArchive()`実行中にロックを外してしまっていた（二重ロード、M3）。`archive-load.svelte.ts`が進行中ロードの Promise（`archiveLoadInFlight`）を保持し、再入時は新しいロードを始めずその Promise を返して完了を待つことで解消した。この`archiveLoadInFlight`の寿命はロックが立っている期間と厳密に一致させている（`isArchiveLoading=false`にするのと同じ`finally`内で`null`に戻す。予約同期の再開（`runPendingRepoSyncIfIdle()`）はその外側、最初の呼び出し元の流れで行う）。
   - #314 M2: `restoreStateFromUrl()`自身もアーカイブロード前に`waitForRehydrate()`と Pull/Push（背景含む）/ArchiveLoad のアイドル待ち（`waitForSyncIdle()`、S1: 対象フラグの setter からの通知で待つ。ポーリングではない）を経るようになり、`handleWorldChange()`と同じ前段（rehydrate待ち→他同期非併走）に揃った。`waitForSyncIdle()`の busy 判定に`isArchiveLoading`を含めることで、`performArchiveLoad()`を経由しない自前ロード（`moveNoteToWorld()`/`moveLeafToWorld()`）が進行中の場合も、その完了（`isArchiveLoaded=true`）を待ってから解決し、自分では`pullArchive()`を呼ばない（move.ts 側は変更不要）。`handleWorldChange()`は busy ならワールド表示を home に戻して諦めるが、`restoreStateFromUrl()`は URL を必ず解決する必要があるためスキップせず待つ。
   - #314 M1（デッドロック回避）: 起動時 Pull（`pullFromGitHub(true, onCancel, ...)`）のキャンセル分岐（`showConflictDialog`で pull 以外を選択）は、`onCancel?.()`を`await`する前に`isPulling.value = false`にする。`onCancel`（`applyPersistedStartupCache`経由）は`restoreStateFromUrl()`を`await`し、その中の`waitForSyncIdle()`は`isPulling`が`false`になるのを待つ。先に解放しないと、Pull 側の`finally`（`isPulling`解放）は`onCancel`の完了を待ち、`onCancel`は`isPulling`解放を待つ、という相互待機になる。一方、`onPriorityComplete`（Pull 途中の第1優先リーフ取得完了コールバック）からの呼び出しは型上`() => void`で`executePull()`から`await`されない fire-and-forget のため、この経路の`restoreStateFromUrl()`の待機は Pull 自身の完了（`isPulling`解放）をブロックしない。通常時（非初回）Pull の Push first / Cancel の3択でも同じ理由で、`pushToGitHub()`/`onCancel?.()`を`await`する前に`isPulling.value = false`にする（`showConflictDialog`で pull 以外を選択した全分岐が対象）。この2経路（await する onCancel / await しない onPriorityComplete）×起動時/通常時のどちらもデッドロックしないことをテストで固定している（`src/lib/actions/git-pull-restore-deadlock.test.ts`）。
   - #314 S1: 上記の早期解放（cancel/push-first 分岐）は`isPulling.value = false`にした後、別の Pull がそのロックを取ることがある。`pullFromGitHub()`末尾の`finally`が無条件に`isPulling.value = false`をもう一度実行すると、その間に他の Pull が取ったロックを誤って消してしまう。`let lockReleased = false`を用意し、早期解放時に`true`にして、`finally`は`if (!lockReleased) isPulling.value = false`にする（`git-pull-restore-deadlock.test.ts`で固定）。
   - #314 M4: `restoreStateFromUrl()`は呼び出しごとに世代カウンタを持ち、すべての`await`の後で世代が変わっていたら（＝より新しい呼び出しに上書きされていたら）何もせず抜ける。加えて呼び出し時点の pane 状態（world/note/leaf/view）のスナップショットと待機後の状態を比較し、ユーザーが待機中にそのペインを操作していれば上書きしない。archive を必要としないペインは待たずに即解決する（M4a、home pane が Pull 全体を待つ退行を防ぐ）。
   - #314 Q1: `onPriorityComplete`は`appState.isRestoringFromUrl`を以前は`isInitialStartup`のときだけ手動で true→false トグルしていたが、この呼び出しは未`await`のため、`restoreStateFromUrl()`がアーカイブ待機に入った続きが実行される前に false へ戻してしまい、待機後の pane 解決が`updateUrlFromState()`の抑制をすり抜けて`history.pushState`を1つ余分に積む窓があった。`restoreStateFromUrl()`自身が世代カウンタ（M4）でフラグの生死を待機を含めて最後まで管理するため、この手動トグルは撤去した（非初回パスと同じ形に統一）。
   - #314 S-A: `applyPersistedStartupCache()`側にも同種のトグルが残っていた。起動時（`initialStartup`）だけ`isRestoringFromUrl`を手動 true→false し、`restoreStateFromUrl(true)`に`alreadyRestoring`引数を渡していたが、これも Q1 と同じ窓（世代2が待機中に世代1側の finally が先に false へ戻す）を作りうるため、手動トグルと`alreadyRestoring`引数を撤去し`await deps.restoreStateFromUrl()`一本に統一した。呼び出しごとの生死管理を`restoreStateFromUrl()`自身の世代カウンタに一本化する、という設計を全呼び出し元で揃えた形。
   - #314 M-1: 上記の「世代カウンタでフラグの生死を管理する」は、本体を`try/finally`で包んで初めて成り立つ。旧形式 URL の早期`return`と、`waitUntilArchiveReady()`内で例外（IndexedDB reject 等）が飛ぶ経路の両方が、`try`の中に入っている必要がある。`finally`では「今も最新世代である呼び出し」だけが`appState.isRestoringFromUrl = false`にする。末尾に無条件で`false`を代入する古い実装だと、早期`return`や例外の経路がこの行に届かず`true`が残ったままになり、以後`updateUrlFromState()`（App.svelte の`$effect`から呼ばれる）が早期`return`し続けて URL・履歴が一切更新されなくなる（`pane-navigation-restore-archive-lock.test.ts`で固定）。呼び出し元（`onPriorityComplete`・popstate ハンドラ等）は`restoreStateFromUrl()`を`await`しないため、この経路で投げられた例外は明示的に`.catch()`しないと未処理の Promise rejection になる（`git-pull.ts`の2箇所・`app-state.svelte.ts`の popstate ハンドラで対応）。

**ブロック機構の実装箇所:**

| ガード条件                                                                                      | チェック箇所                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | 影響する操作                            |
| ----------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| `isPulling.value \|\| isPushing.value`                                                          | `canSync()` in `sync-handlers.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Pull, Push                              |
| `isArchiveLoading`                                                                              | `pullFromGitHub()`/`pushToGitHub()`/`moveNoteToWorld()`/`moveLeafToWorld()`が冒頭で個別チェックし、`handleWorldChange()`は冒頭のbusy判定とアーカイブロード直前の再判定の2箇所でチェックする。`restoreStateFromUrl()`は待機ループ（`waitForRehydrate()`→`waitForSyncIdle()`、busy 判定に`isArchiveLoading`を含む）の同期再判定で`isArchiveLoaded`/設定の有効性を判定する（#314 M2/M4a、`handleWorldChange()`の再判定と同じ考え方。`moveNoteToWorld()`/`moveLeafToWorld()`のような`performArchiveLoad()`を経由しない自前ロードが進行中でも、この busy 判定で待ってから解決するため二重ロードしない）。取得・解除は、`handleWorldChange()`/`restoreStateFromUrl()`経由なら`performArchiveLoad()`がIndexedDB読み出し前に同期的に行い、`moveNoteToWorld()`/`moveLeafToWorld()`はアーカイブ事前Pull時に自前で取得し各関数自身のfinally句で解除する（#297 S-b / #307）。`performArchiveLoad()`自体が再入安全（#314 M3）: 実行中に再度呼ばれても新しいロードは始めず、進行中の Promise（`archiveLoadInFlight`。寿命はロック期間と一致）を返す。このほか自動Push・自動Pull・stale checkリトライ（visibility復帰/online復帰）・`handleSettingsChange()`・`shouldQueueRepoSync()`（`handleCloseSettings()`等）も参照する（詳細は「アーカイブロード中の操作制限」節等） | Pull, Push, WS, 移動                    |
| rehydrate実行中（`waitForRehydrate()`）                                                         | `pullFromGitHub()`/`pushToGitHub()`冒頭（`canSync`判定より前）、`moveNoteToWorld()`/`moveLeafToWorld()`冒頭（Pull/Push/AL判定より前）、`handleWorldChange()`のアーカイブロード直前（判定→待機→再判定）、`restoreStateFromUrl()`のアーカイブロード直前（#314。`handleWorldChange()`と同じ前段に揃えた）、`runPendingRepoSyncIfIdle()`/`handleCloseSettings()`冒頭（`shouldQueueRepoSync`判定より前、#297 should2）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Pull, Push, WS, 移動, URL復元, 予約同期 |
| Pull/Push/背景Push/ArchiveLoad 実行中（`restoreStateFromUrl()`のみ、`waitForSyncIdle()`、#314） | `restoreStateFromUrl()`のアーカイブロード直前（`waitForRehydrate()`の後）。`isPulling`/`isPushing`/`isPushingBackground`（core-state.svelte.ts）/`isArchiveLoading`（app-state.svelte.ts）は Svelte ストアの`subscribe`を持たない`$state`だが、setter が`stores/sync-signal.ts`の`notifySyncActivityChanged()`を呼ぶため、`waitForSyncIdle()`（`pane-navigation-url-restore.svelte.ts`）はポーリングせず通知で待つ（#314 S1）。他の行と異なり**ブロックして即 return するのではなく、アイドルになるまで待ってから続行する**（URL を必ず解決する必要があるため）。onPriorityComplete（git-pull.ts）から`await`されずに呼ばれる経路があるため、この待機は Pull 自体をブロックしない。起動時キャンセル（`onCancel`）のように`await`される経路は、キャンセル確定時に`isPulling`を先に解放してから呼ぶことでデッドロックを避ける（#314 M1。両経路とも`src/lib/actions/git-pull-restore-deadlock.test.ts`で固定）                                                                                                                                                                                                                                                                                                                                                 | URL復元（アーカイブ要求時のみ）         |
| `!isFirstPriorityFetched`                                                                       | UI側: `isLoadingUI`によるガラス効果                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | 編集, 作成, 削除, 移動                  |
| `!isPullCompleted`                                                                              | フッタボタンの`disabled`属性                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | 作成, 削除                              |
| Pull/Push を理由にした再判定拒否（#297 4巡目）                                                  | `handleWorldChange()`内（`pane-navigation.svelte.ts`）。ワールド表示を切替前（home）へ直接戻し、view が `home` のままなら`goHome()`、その後`refreshBreadcrumbs()`。`showPullToast()`で開けなかったことを案内する（自動再開はしない）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | ワールド表示の残留防止                  |

---

### 図2: リポ切替シーケンス図

ユーザーが設定画面でリポを変更してから、新リポのデータが表示されるまでの時系列。

```mermaid
sequenceDiagram
    actor User
    participant Settings as GitHubSettings.svelte
    participant HSC as handleSettingsChange()
    participant RFRS as resetForRepoSwitch()
    participant RH as rehydrateForRepo()
    participant HCS as handleCloseSettings()
    participant PFG as pullFromGitHub()
    participant HWC as handleWorldChange()

    User->>Settings: リポジトリ名を「new/repo」に変更
    Settings->>HSC: onSettingsChange({ repoName: "new/repo" })

    Note over HSC: repoChanged =<br/>payload.repoName !== undefined &&<br/>保存キー(payload.repoName) !== 保存キー(settings)<br/>→ true
    HSC->>HSC: isPullCompleted = false
    HSC->>HSC: isFirstPriorityFetched = false
    HSC->>HSC: repoChangePending = true

    HSC->>RFRS: resetForRepoSwitch()
    Note over RFRS: 1. resetArchive()（メモリのみ）<br/>  archiveNotes=[], archiveLeaves=[]<br/>  archiveMetadata=初期値<br/>  isArchiveLoaded=false<br/>  IndexedDB のアーカイブキャッシュは消さない
    Note over RFRS: 2. lastPushedNotes=[]<br/>  lastPushedLeaves=[]<br/>  lastPushedArchiveNotes=[]<br/>  lastPushedArchiveLeaves=[]
    Note over RFRS: 3. clearAllChanges()<br/>  isStructureDirty=false<br/>  dirtyNoteIds=∅, dirtyLeafIds=∅
    Note over RFRS: 4. isStale=false<br/>  lastPushTime=0<br/>  lastStaleCheckTime=0<br/>  （lastKnownCommitSha・lastPulledPushCountは<br/>  ここでは触らない。復元は下記 rehydrateForRepo 側）
    Note over RFRS: 5. leftWorld='home'<br/>  rightWorld='home'
    Note over RFRS: 6. leftNote/rightNote=null<br/>  leftLeaf/rightLeaf=null<br/>  leftView/rightView='home'

    HSC->>HSC: window.history.replaceState(state, '', pathname)<br/>URL query をクリア（旧パスと同名のノート/リーフが<br/>新リポにあると pull 後の restoreStateFromUrl が<br/>誤着地するのを防ぐ）<br/>history.state は保持

    HSC->>HSC: updateSettings(next)<br/>LocalStorageに即座に保存

    HSC->>HSC: archiveLeafStatsStore.reset()

    opt payload.repoName が設定されている（repoChanged=trueでも空文字なら不成立）
        alt isPulling/isPushing/isPushingBackground/isArchiveLoadingがすべてfalse
            HSC->>HSC: pendingRehydrateRepo = null
            HSC->>RH: rehydrateForRepo(保存キー)<br/>fire-and-forget（await せず、失敗は catch でログのみ）
            Note over RH: setCurrentRepo()でIndexedDB切替<br/>新リポのnotes/leavesをロード<br/>lastKnownCommitSha・metadata・<br/>lastPulledPushCountを新リポの<br/>スロットから復元（#131/#297）
        else Pull/Push(背景含む)/ArchiveLoadのいずれかがtrue
            HSC->>HSC: pendingRehydrateRepo = 保存キー<br/>（消化するのは HCS のアイドル分岐と<br/>runPendingRepoSyncIfIdle（git-pull.ts、予約pull直前）だけ<br/>（無効設定でのクローズ時は rehydrate せず破棄）。<br/>PFG自体は消化しない、#297 S-c）
        end
    end

    HSC->>HSC: githubSettingsChangedInSettings = true

    User->>Settings: 設定画面を閉じる（×ボタン）
    Settings->>HCS: onClose()
    Note over HCS: #297 N-b: 判定に使うフラグは関数冒頭で退避してから即クリアする。<br/>末尾でクリアすると、この呼び出しが待機中<br/>（waitForRehydrate/pullFromGitHub 等）に設定を再度開いて<br/>変更した分（githubSettingsChangedInSettings が再度 true になる）まで<br/>消してしまい、次回クローズでその変更が無視される
    HCS->>HCS: githubSettingsChanged = githubSettingsChangedInSettings<br/>importOccurred = importOccurredInSettings<br/>githubSettingsChangedInSettings = false<br/>importOccurredInSettings = false
    Note over HCS: githubSettingsChanged === true（退避値で判定）
    Note over HCS: まず waitForRehydrate() を await（#297 should2）<br/>shouldQueueRepoSync 判定より前に置く。待たずに判定すると、<br/>判定時点はアイドルでも待機中に取られたロックを見落として<br/>直接 pullFromGitHub を呼んでしまい、その内部の待機後の<br/>canSync 判定で黙って return する（キューにも積まれず消える）

    alt Pull/Push(背景含む)/ArchiveLoad中でない
        Note over HCS: pendingRehydrateRepo が残っていれば<br/>先に await rehydrateForRepo(pendingRehydrateRepo)<br/>（handleCloseSettings のアイドル分岐。#297 S-c）
        HCS->>PFG: pullFromGitHub(false)
        Note over PFG: まず waitForRehydrate() を await（#297）<br/>rehydrateForRepo()が実行中ならここで完了を待つ<br/>（handleSettingsChange発火のfire-and-forget rehydrateも含む）<br/>rehydrateが失敗してもwaitForRehydrate()はrejectを握りつぶし、<br/>完了だけを待つ（must2: 例外がHCSの事後処理を飛ばさない）
        Note over PFG: canSync OK, isArchiveLoading=false<br/>→ 処理開始
        PFG->>PFG: isPulling = true
        Note over PFG: isRepoSwitchPull = repoChangePending<br/>（切替起因の印を控えてから repoChangePending=false）
        Note over PFG: isDirty=false（クリア済み）<br/>→ 確認ダイアログなし
        Note over PFG: 新リポが未初出なら lastKnownCommitSha===null<br/>→ 初回Pull扱い<br/>以前開いたリポなら保存済SHAがあり差分Pull可
        PFG->>PFG: clearAllData() + ストアクリア
        PFG->>PFG: executePull()
        Note over PFG: onStructure → notes表示可能<br/>onPriorityComplete →<br/>  isFirstPriorityFetched=true<br/>  isLoadingUI=false
        Note over PFG: 残りのリーフ取得...<br/>isPullCompleted=true
        Note over PFG: isRepoSwitchPull なら await tick() 後に<br/>.main-pane の scrollTop=0<br/>（旧リポ一覧のスクロール残骸をリセット #147）
        PFG->>PFG: setLastPushedSnapshot()
        PFG->>PFG: lastKnownCommitSha=commitSha
        PFG->>PFG: isPulling = false
    else Pull/Push(背景含む)/ArchiveLoad中
        Note over HCS: 即時Pullせず pendingRepoSync=true で予約<br/>（repoChangePending は落とさず引き回す）<br/>resetForRepoSwitchで既にクリア済み
        Note over HCS: 進行中同期の finally 後に queue pull を1回実行<br/>→ pullFromGitHub 入口で isRepoSwitchPull=true<br/>→ scroll 残骸リセットも発火（#147）
    end

    Note over User: 新リポのホームが表示される

    opt ユーザーがアーカイブに切り替え
        User->>HWC: handleWorldChange('archive', 'left')
        Note over HWC: 冒頭判定: isPulling/isPushing/isPushingBackground/<br/>isArchiveLoadingがすべてfalseなら続行<br/>（ワールド表示はここで即切替）。<br/>!isArchiveLoaded && !isArchiveLoading && token && repoNameなら<br/>アーカイブロード分岐へ進む
        Note over HWC: まず waitForRehydrate() を await（#297 should5）<br/>rehydrate中のDB切替とアーカイブロードの<br/>旧/新DB取り違えを防止
        Note over HWC: 再判定（冒頭判定と同じ観点をwaitForRehydrate後にもう一度）:<br/>ペインがまだ archive 表示か・設定の有効性・<br/>isPulling/isPushing/isPushingBackground/<br/>isArchiveLoading/isArchiveLoadedを判定（#297 N-a）
        Note over HWC: isArchiveLoaded=false<br/>→ performArchiveLoad() 実行
        HWC->>HWC: performArchiveLoad()冒頭で<br/>isArchiveLoading = true（同期。#297 S-b / #307）
        HWC->>HWC: loadArchiveIntoStores()内で<br/>pullArchive(settings.value)
        Note over HWC: 新リポのアーカイブデータを取得
        HWC->>HWC: isArchiveLoaded = true
        HWC->>HWC: performArchiveLoad()のfinally句で<br/>isArchiveLoading = false
    end
```

---

### 図3: 状態変数のライフサイクル

全リポ固有変数について、各操作でどう変化するかの完全な一覧。

#### ストア状態変数一覧（#300でcore-state.svelte.ts / dirty-tracking.tsに分割）

| 変数名                     | 型                         | 初期値                                                                                                                                                | Pull時の変化                                  | Push時の変化                                                                                           | リポ切替時のリセット値                                                                                                      | リセットしないと何が起きるか                                                                                                   |
| -------------------------- | -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- | ------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `archiveNotes`             | `$state<Note[]>`           | `[]`                                                                                                                                                  | 変化なし（Pull対象外）                        | そのままPush                                                                                           | `[]`                                                                                                                        | 旧リポのアーカイブノートが新リポにPushされる（**データ破壊**）                                                                 |
| `archiveLeaves`            | `$state<Leaf[]>`           | `[]`                                                                                                                                                  | 変化なし                                      | そのままPush                                                                                           | `[]`                                                                                                                        | 旧リポのアーカイブリーフが新リポにPushされる（**データ破壊**）                                                                 |
| `archiveMetadata`          | `$state<Metadata>`         | `{version:1,...,pushCount:0}`                                                                                                                         | 変化なし                                      | そのままPush                                                                                           | `{version:1,...,pushCount:0}`                                                                                               | 旧リポのメタデータで新リポが上書きされる                                                                                       |
| `metadata`                 | `$state<Metadata>`         | `{version:1,notes:{},leaves:{},pushCount:0}`（モジュール初期値。`initApp()`が`setCurrentRepo()`直後・Pull前に`getPersistedMetadata()`で上書き。#295） | `metadataFromGitHub`で全体を上書き            | noChanges以外の成功時、`fetchRemotePushCount()`成功なら`pushCount`のみ更新（他フィールドは不変。#293） | `await getPersistedMetadata()`でIndexedDBの新リポキーから非同期再取得、なければ`{version:1,notes:{},leaves:{},pushCount:0}` | 旧リポのmetadata（pushCount含む）が新リポに残り、統計表示や衝突ダイアログのローカルpushCount比較が旧リポの値のまま誤表示される |
| `isArchiveLoaded`          | `$state<boolean>`          | `false`                                                                                                                                               | 変化なし                                      | 変化なし                                                                                               | `false`                                                                                                                     | `true`のまま残ると、アーカイブ表示時にPullがスキップされ旧データが表示される                                                   |
| `lastPushedNotes`          | `Note[]`（モジュール変数） | `[]`                                                                                                                                                  | `setLastPushedSnapshot()`でディープコピー保存 | `setLastPushedSnapshot()`でディープコピー保存                                                          | `[]`                                                                                                                        | 新リポのノートと旧リポのスナップショットを比較し、全ノートが「dirty」と誤判定                                                  |
| `lastPushedLeaves`         | `Leaf[]`（モジュール変数） | `[]`                                                                                                                                                  | 同上                                          | 同上                                                                                                   | `[]`                                                                                                                        | 同上（リーフ側）                                                                                                               |
| `lastPushedArchiveNotes`   | `Note[]`（モジュール変数） | `[]`                                                                                                                                                  | 変化なし                                      | 同上                                                                                                   | `[]`                                                                                                                        | 同上（アーカイブ側）                                                                                                           |
| `lastPushedArchiveLeaves`  | `Leaf[]`（モジュール変数） | `[]`                                                                                                                                                  | 変化なし                                      | 同上                                                                                                   | `[]`                                                                                                                        | 同上（アーカイブ側）                                                                                                           |
| `dirtyNoteIds`             | `$state<Set<string>>`      | `new Set()`                                                                                                                                           | 変化なし（isDirty=falseならクリア）           | `clearAllChanges()`でクリア                                                                            | `new Set()`                                                                                                                 | 旧リポのdirtyフラグが残りPushボタンに赤丸が表示される                                                                          |
| `dirtyLeafIds`             | `$state<Set<string>>`      | `new Set()`                                                                                                                                           | 同上                                          | 同上                                                                                                   | `new Set()`                                                                                                                 | 同上（リーフ側）                                                                                                               |
| `isStructureDirty`         | `$state<boolean>`          | `false`                                                                                                                                               | 同上                                          | `clearAllChanges()`で`false`                                                                           | `false`                                                                                                                     | 旧リポの構造変更フラグが残り不要なdirty判定が発生                                                                              |
| `lastKnownCommitSha`       | `$state<string\|null>`     | LocalStorageの現リポスロットから復元（なければ`null`）                                                                                                | `result.commitSha`をセット                    | `result.commitSha`をセット                                                                             | 新リポのスロットから再読込（#131、未初出なら`null`）                                                                        | 旧リポのSHAと新リポのHEADが比較され、必ず「stale」と誤判定                                                                     |
| `lastPulledPushCount`      | `$state<number>`           | `0`                                                                                                                                                   | `result.metadata.pushCount`をセット           | `fetchRemotePushCount()`で更新                                                                         | `rehydrateForRepo()`で新リポのスロットから再読込（未初出なら`0`）                                                           | 旧リポのPush回数が統計画面に表示される                                                                                         |
| `isStale`                  | `$state<boolean>`          | `false`                                                                                                                                               | `false`にセット                               | `false`にセット                                                                                        | `false`                                                                                                                     | Pullボタンに赤丸（staleバッジ）が残る                                                                                          |
| `lastPushTime`             | `$state<number>`           | `0`                                                                                                                                                   | 変化なし                                      | `Date.now()`をセット                                                                                   | `0`                                                                                                                         | 旧リポの最終Push時刻が残り自動Push間隔の計算が狂う                                                                             |
| `lastStaleCheckTime`       | `$state<number>`           | `0`                                                                                                                                                   | 変化なし                                      | 変化なし                                                                                               | `0`                                                                                                                         | 0にすることで`canPerformCheck()`がfalse→新Pull完了までstaleチェック抑制                                                        |
| `leftWorld` / `rightWorld` | `$state<WorldType>`        | `'home'`                                                                                                                                              | 変化なし                                      | 変化なし                                                                                               | `'home'`                                                                                                                    | `'archive'`のまま残るとクリア済みアーカイブストアを参照し空画面になる                                                          |
| `archiveLeafStatsStore`    | カスタムStore              | `reset()済み`                                                                                                                                         | 変化なし                                      | 変化なし                                                                                               | `.reset()`                                                                                                                  | 旧リポのリーフ統計（文字数等）がアーカイブ画面に表示される                                                                     |

#### ガード変数一覧（app-state.svelte.ts の `$state` / pane-actions-factory.svelte.ts のローカル変数）

`isFirstPriorityFetched` / `isPullCompleted` / `isArchiveLoading` / `importOccurredInSettings` の実体は `app-state.svelte.ts` の `$state`（`appState.xxx` の getter/setter 経由でアクセス）。`githubSettingsChangedInSettings` のみ `pane-actions-factory.svelte.ts` 内のローカル `let`。

| 変数名                                                                     | 型        | 初期値  | Pull時の変化                           | Push時の変化 | リポ切替時のリセット値                               | リセットしないと何が起きるか                                                        |
| -------------------------------------------------------------------------- | --------- | ------- | -------------------------------------- | ------------ | ---------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `appState.isFirstPriorityFetched`                                          | `boolean` | `false` | `false`→`true`（onPriorityComplete時） | 変化なし     | `false`                                              | ガラス効果が解除されたまま残り空データで操作してしまう                              |
| `appState.isPullCompleted`                                                 | `boolean` | `false` | `false`→`true`（全リーフ取得完了時）   | 変化なし     | `false`                                              | フッタの作成/削除ボタンが有効なまま残り空データで操作してしまう                     |
| `githubSettingsChangedInSettings`（pane-actions-factory.svelte.ts, `let`） | `boolean` | `false` | 変化なし                               | 変化なし     | `true`（リポ名またはトークン変更時）                 | `false`のままだと`handleCloseSettings()`でPullが実行されない                        |
| `appState.importOccurredInSettings`                                        | `boolean` | `false` | 変化なし                               | 変化なし     | 変化なし（リポ切替とは独立）                         | インポート後にPullが走らない（リポ切替とは無関係）                                  |
| `appState.isArchiveLoading`                                                | `boolean` | `false` | 変化なし                               | 変化なし     | 変化なし（resetForRepoSwitchでは直接リセットしない） | 進行中のアーカイブPullが完了しても`isArchiveLoaded=false`なので再Pull必要。実害なし |

---

### 図4: エッジケース一覧

リポ切替・Pull/Push・アーカイブ・外部要因が絡む全29エッジケースと対策の一覧。

#### Sランク（最重大 — データ破壊の可能性）

| #   | 操作シナリオ                                    | 期待動作                                                   | 対応するガード/関数                                                                             | 深刻度 |
| --- | ----------------------------------------------- | ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------- | :----: |
| 1   | ホーム表示中にリポ切替                          | 旧データがクリアされ新リポからPullされる                   | `resetForRepoSwitch()` → `handleCloseSettings()` → `pullFromGitHub()`                           |   S    |
| 2   | アーカイブ表示中にリポ切替                      | 旧アーカイブ（メモリ上）がクリアされ、ワールドがhomeに戻る | `resetForRepoSwitch()` → `resetArchive()` + `leftWorld/rightWorld='home'`                       |   S    |
| 3   | リポ切替直後にPush（旧dirty data）              | 旧データが新リポにPushされない                             | `resetForRepoSwitch()` → `clearAllChanges()` + `isFirstPriorityFetched=false` → `canPush=false` |   S    |
| 4   | アーカイブ取得済み→リポ切替→Push                | 旧アーカイブが新リポにPushされない                         | `resetForRepoSwitch()` → `resetArchive()` + `isArchiveLoaded=false`                             |   S    |
| 5   | リポ切替後に未保存変更のconfirmが旧データで出る | confirmダイアログが出ない                                  | `resetForRepoSwitch()` → `clearAllChanges()` → `isDirty=false`                                  |   S    |

#### Aランク（重大 — 誤動作の可能性）

| #   | 操作シナリオ                                                                                                                                                    | 期待動作                                                                                                                                                                                                                                                                                                                                                                                                                               | 対応するガード/関数                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | 深刻度 |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :----: |
| 6   | Pull中にリポ切替                                                                                                                                                | 進行中Pull完了後に新repo pullへ収束する                                                                                                                                                                                                                                                                                                                                                                                                | `handleCloseSettings()` → `pendingRepoSync=true` → Pull finally後に予約pull実行                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |   A    |
| 7   | Push中にリポ切替                                                                                                                                                | Push完了後に新repo pullへ収束する                                                                                                                                                                                                                                                                                                                                                                                                      | `handleCloseSettings()` → `pendingRepoSync=true` → Push finally後に予約pull実行                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |   A    |
| 8   | アーカイブロード中にリポ切替                                                                                                                                    | archive完了後に新repo pullへ収束する                                                                                                                                                                                                                                                                                                                                                                                                   | `handleCloseSettings()` → `pendingRepoSync=true` → archive load finally後に予約pull実行                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |   A    |
| 9   | lastKnownCommitShaが旧リポのまま残る                                                                                                                            | staleチェックが新リポのSHAと比較する                                                                                                                                                                                                                                                                                                                                                                                                   | #131以降、SHAはリポ単位で localStorage に保持。`rehydrateForRepo()` で新リポのスロットから再読込（未初出なら`null`→初回Pull扱い）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |   A    |
| 10  | lastPushedSnapshotが旧リポのまま残る                                                                                                                            | dirty検出が新リポ基準で動作する                                                                                                                                                                                                                                                                                                                                                                                                        | `resetForRepoSwitch()` → 全スナップショット配列を`[]`にクリア                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |   A    |
| 11  | 自動Push（42秒タイマー）がリポ切替後に発火                                                                                                                      | 旧データを新リポにPushしない                                                                                                                                                                                                                                                                                                                                                                                                           | `resetForRepoSwitch()` → `clearAllChanges()` → `isDirty=false` → 自動Push条件不成立                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |   A    |
| 12  | staleチェックがリポ切替をまたぐ                                                                                                                                 | 旧リポのSHAでstale判定しない                                                                                                                                                                                                                                                                                                                                                                                                           | `lastStaleCheckTime=0` → `canPerformCheck()=false` → 新Pull完了までチェック抑制                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |   A    |
| 12a | `rehydrateForRepo()`実行中にPull/Push開始（設定を閉じた直後の即時Pull等）                                                                                       | rehydrate完了を待ってからPull/Push本体（`canSync`判定含む）が始まる                                                                                                                                                                                                                                                                                                                                                                    | `pullFromGitHub()`/`pushToGitHub()`冒頭で`waitForRehydrate()`をawait（#297）。待たずに進むと、notes/leaves クリアや DB 切替の途中（settings.repoName は新リポ済みだが store は旧リポのまま等）で同期してしまう                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |   A    |
| 12b | `rehydrateForRepo()`実行中にアーカイブロード開始（`handleWorldChange`のワールド切替、`moveNoteToWorld`/`moveLeafToWorld`のWorld間移動）                         | rehydrate完了を待ってからアーカイブのIndexedDB読み書きが始まる。待機中に他の同期（Pull/Push/AL）がロックを取った、または別ペインのアーカイブロードが先に完了した場合はアーカイブロードを開始しない。**Pull/Push が理由で打ち切った場合は、そのペインのワールド表示を切替前（home）に戻し、案内トーストを出す**（#297 4巡目。自動再開はしない）。**AL が理由（進行中/ロード済み）で打ち切った場合は戻さない**（表示が正しく埋まるため） | `moveNoteToWorld()`/`moveLeafToWorld()`は`waitForRehydrate()`を関数冒頭・Pull/Push/AL判定より前に置き、待機後の状態で判定を1回だけ行う。`handleWorldChange()`はワールド表示の即時切替（注8）を保つため、待機前に1回（表示切替の可否）、`waitForRehydrate()`をawait後にもう1回（ペインがまだ archive 表示か・設定の有効性・`isPulling`/`isPushing`/`isPushingBackground`/`isArchiveLoading`/`isArchiveLoaded`の再判定、#297 N-a）の計2回判定する（#297 must1）。判定→待機→再判定なしで進むと、`setCurrentRepo()`によるDB切替の途中でアーカイブの読み込み/保存が走り旧/新DBを取り違える、または待機中に取られた Pull とアーカイブロードが並走する（排他表崩壊）、連続 Archive 操作で AL が二重起動する。Pull/Push を理由に打ち切った場合は`appState.pendingArchiveLoad`による自動再開を4巡目で撤去し、`leftWorld`/`rightWorld`を直接 home へ戻す方式に変更した（保留中の rehydrate を無視して旧DBに新リポのアーカイブを保存する／例外が Pull/Push に伝播する等の別バグを生んだため）。アーカイブロード完了時の保留同期消化（`runPendingRepoSyncIfIdle()`）は、以前は`handleWorldChange()`/`moveNoteToWorld()`/`moveLeafToWorld()`がそれぞれ`waitForRehydrate()`も`pendingRehydrateRepo`のrehydrateもしない簡略版を複製していたが、`git-pull.ts`の実装（正本。`pendingRehydrateRepo`があれば予約pull前にrehydrateする）に一本化した（#297 S-c。`git-push.ts`と同じ import 形） |   A    |
| 12c | `applyRehydrateForRepo()`内の未保護await（`getPersistedMetadata()`等）が例外を投げた直後に別リポへの切替要求が来ている                                          | 例外が起きてもキュー済みの最後の要求（最終的に必要なリポ）は破棄されず必ず適用される。reject するかどうかは**最終周回（キューが空になった時点の周回）が成功したか**だけで決まる（#297 question1）。途中の周回が失敗しても後続の周回が成功すれば`rehydrateForRepo()`はrejectしない                                                                                                                                                      | `rehydrateForRepo()`が各周回の例外を捕捉し、周回ごとに`lastError`をリセットして継続する（#297 must1/question1）。中間周回の失敗は内部でログするに留め、最終周回の失敗だけをまとめてrejectする（呼び出し元側の`.catch`/`try-catch`と二重ログしない、N1）。捕捉しないと、キュー済みキーが`nextRehydrateKey`に残留したまま関数を抜け、後の無関係な`rehydrateForRepo()`呼び出しの末尾でそのキーが「幽霊適用」される（settingsは最終リポなのにstore/DBは中間リポのまま）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |   A    |
| 12d | `rehydrateForRepo()`実行中に`runPendingRepoSyncIfIdle()`/`handleCloseSettings()`のアイドル判定（`shouldQueueRepoSync`）が走る（設定を閉じた直後・同期完了直後） | rehydrate完了を待ってから`isPulling`/`isPushing`/`isArchiveLoading`を読んでビジー判定する。待機中に他の同期がロックを取った場合はキューに積み、直接Pullは呼ばない                                                                                                                                                                                                                                                                      | `runPendingRepoSyncIfIdle()`（`git-pull.ts`）と`handleCloseSettings()`は`shouldQueueRepoSync`判定より前に`waitForRehydrate()`をawaitする（#297 should2）。待たずに判定すると、判定時点ではアイドルでも、待機中に取られたロックを見落として`pullFromGitHub()`を直接呼んでしまい、その内部の`waitForRehydrate()`待機後の`canSync`判定で黙って`return`する（`pendingRepoSync`も立てていないためキューにも積まれずPullが消える）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |   A    |

#### Bランク（UX問題 — 動作はするが改善が望ましい）

| #   | 操作シナリオ                           | 期待動作                          | 対応するガード/関数                                                                                                                                                                                                                                                                            | 深刻度 |
| --- | -------------------------------------- | --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :----: |
| 13  | リポ切替直後にアーカイブ切替           | 新リポのアーカイブがPullされる    | `isArchiveLoaded=false` → `handleWorldChange()` → `pullArchive()`                                                                                                                                                                                                                              |   B    |
| 14  | リポ切替連打（A→B→A）                  | 最終的にAのデータが表示される     | 各変更で`resetForRepoSwitch()`が呼ばれ最後の設定が残る。閉じる時に1回だけPull。`rehydrateForRepo()`自体も直列化済み（#297）: 実行中に別の切替要求が来ても中間（B）は破棄し、最後に要求された repoKey（A）だけを完了後に適用するため、rehydrate が2本並行して notes/leaves が混線することはない |   B    |
| 15  | 同じリポ名・トークンを再設定           | 何も起きない（リセット/Pullなし） | `repoChanged`/`tokenChanged`判定で`false` → `handleCloseSettings()`でスキップ                                                                                                                                                                                                                  |   B    |
| 15a | トークンだけ変更して閉じる             | Pullが走る（新トークンで再取得）  | `githubSettingsChangedInSettings=true` → `handleCloseSettings()` → `pullFromGitHub()`                                                                                                                                                                                                          |   B    |
| 16  | テーマだけ変更して閉じる               | Pullされない                      | `githubSettingsChangedInSettings=false` かつ `importOccurredInSettings=false` → `handleCloseSettings()`でスキップ                                                                                                                                                                              |   B    |
| 17  | インポート後にリポ切替なしで閉じる     | インポートデータの同期Pullが走る  | `importOccurredInSettings=true` → `handleCloseSettings()` → `pullFromGitHub()`                                                                                                                                                                                                                 |   B    |
| 18  | リポ切替＋インポート両方実行して閉じる | Pullは1回だけ実行される           | 冒頭で退避した`githubSettingsChanged \|\| importOccurred` → 1回の`pullFromGitHub()`                                                                                                                                                                                                            |   B    |
| 19  | URL状態が旧リポのID参照                | ホームに収束（URLがクリア済み）   | リポ切替時に `handleSettingsChange()` が `history.replaceState` で URL query を空にする → `restoreStateFromUrl()` は空URLを読み home へ収束（旧パスと同名のノート/リーフで ID が一致する誤着地も併せて回避）                                                                                   |   B    |
| 20  | IndexedDB自動保存が旧データで上書き    | 新リポデータが保持される          | `pullFromGitHub()` → `clearAllData()` → 新データ保存                                                                                                                                                                                                                                           |   B    |

#### Cランク（軽微 — 現在の動作で問題なし）

| #   | 操作シナリオ                             | 期待動作                         | 対応するガード/関数                                                                                                                 | 深刻度 |
| --- | ---------------------------------------- | -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | :----: |
| 21  | リポ切替後にワールド切替（Home→Archive） | 新リポのアーカイブがPullされる   | `isArchiveLoaded=false` → `handleWorldChange()` → `pullArchive()`                                                                   |   C    |
| 22  | 空のリポ名を設定して閉じる               | Pullせずリセット                 | `hasValidConfig=false` → `isPullCompleted=false` → リセット処理（初回Pull前の状態に戻す）                                           |   C    |
| 23  | 存在しないリポ名を設定                   | 404エラー表示                    | `pullFromGitHub()` → `executePull()` → エラーハンドリング                                                                           |   C    |
| 24  | アーカイブが空のリポに切替               | 空のアーカイブが表示される       | `pullArchive()`が空データで成功返却                                                                                                 |   C    |
| 25  | 別端末でPush済み→リポ切替→Pull           | 最新データが取得される           | 新リポが未初出: `lastKnownCommitSha=null` → 初回Pull扱い / 以前開いたリポ: 保存済SHAからstaleチェック→差分Pull                      |   C    |
| 26  | ネットワーク切断中にリポ切替             | エラー表示、バックアップから復元 | `pullFromGitHub()` → エラーハンドリング + バックアップ復元                                                                          |   C    |
| 27  | APIレート制限中にリポ切替                | レート制限メッセージ表示         | `rateLimitInfo`をトーストに表示                                                                                                     |   C    |
| 28  | トークン変更のみ（リポ名同じ）           | 新トークンで接続（Pullあり）     | `githubSettingsChangedInSettings=true` → リセットなし、Pull実行                                                                     |   B    |
| 29  | トークンとリポの組み合わせが不正         | 認証エラー表示                   | GitHub API 401→エラートースト                                                                                                       |   C    |
| 30  | トークンを空にして閉じる                 | Pullせずリセット                 | `hasValidConfig=false` → `isPullCompleted=false` → リセット処理（初回Pull前の状態に戻す）                                           |   C    |
| 31  | Pull失敗（ネットワーク等）後の状態       | 初回Pull前の状態に戻る           | `isPullCompleted=false` → リセット処理（`isFirstPriorityFetched=false` + `resetForRepoSwitch()` + `archiveLeafStatsStore.reset()`） |   C    |

---

### 図5: Before/After 比較

修正前（resetForRepoSwitch導入前）と修正後の動作を主要シナリオごとに対比する。

#### シナリオ1: アーカイブ表示中にリポ切替

**修正前（BUG）:**

- アーカイブストア（`archiveNotes`, `archiveLeaves`）が旧リポのデータを保持したまま
- `isArchiveLoaded = true`のまま残る
- 新リポでPush実行すると、旧リポのアーカイブデータが新リポにPushされる
- **結果: データ破壊**

**修正後:**

- `resetForRepoSwitch()` → `resetArchive()`でメモリ上のアーカイブストアを全クリア（IndexedDB のアーカイブキャッシュは消さない。#332 C）
- `isArchiveLoaded = false`にリセット
- `leftWorld/rightWorld = 'home'`でホームに戻す
- 新リポでアーカイブ表示時に`handleWorldChange()`が`pullArchive()`を実行
- **結果: 安全。新リポのアーカイブが正しく取得される**

#### シナリオ2: リポ切替直後のPush

**修正前（BUG）:**

- `lastPushedNotes/Leaves`が旧リポのスナップショットを保持
- 新リポのPull完了後、旧スナップショットとの差分で全データが「dirty」と判定
- Push実行で旧リポと新リポのデータが混在してPushされる可能性
- **結果: 意図しないdirty判定、最悪の場合データ不整合**

**修正後:**

- `resetForRepoSwitch()`で`lastPushedNotes/Leaves = []`にクリア
- `clearAllChanges()`で`dirtyNoteIds/dirtyLeafIds = new Set()`にクリア
- `isFirstPriorityFetched = false`により`canPush = false`→Pushボタン無効
- Pull完了時に`setLastPushedSnapshot()`で新リポのスナップショットが正しく設定される
- **結果: 安全。Pull完了まではPush不可、Pull後は新リポ基準でdirty検出**

#### シナリオ3: staleチェックがリポ切替をまたぐ

**修正前（BUG）:**

- `lastKnownCommitSha`が旧リポのSHAを保持
- 新リポのHEADと比較され、必ず「stale」と判定される
- 自動Pullが不必要に発火する
- **結果: 不要なAPI呼び出し、最悪の場合は旧リポのstaleバッジが残る**

**修正後:**

- `lastKnownCommitSha`は**リポ単位のlocalStorageスロット**に保存されている（#131）
- リポ切替時は `rehydrateForRepo()` が新リポのスロットからSHAを読み直す（未初出なら`null`）
- `lastStaleCheckTime = 0`にリセット → `canPerformCheck() = false`
- 新Pull完了までstaleチェックが抑制される
- Pull成功時に`lastKnownCommitSha`が新リポのSHAで更新され、そのリポのスロットに保存される
- **結果: 安全。staleチェックは新Pull完了後に新リポ基準で正しく動作。以前開いたリポに戻ったときは保存済SHAで差分Pull可能**

#### シナリオ4: 自動Pushがリポ切替後に発火

**修正前（BUG）:**

- `isDirty = true`が残ったまま（旧リポでの編集由来）
- `lastPushTime`が旧リポの時刻のまま → 5分経過判定がずれる
- 自動Push条件が成立し、空データまたは旧データが新リポにPushされる
- **結果: データ消失または不正データのPush**

**修正後:**

- `resetForRepoSwitch()`で`clearAllChanges()` → `isDirty = false`
- `lastPushTime = 0`にリセット
- `isFirstPriorityFetched = false` → `canPush = false`
- 自動Push条件が成立しない（isDirty=false かつ canPush=false）
- **結果: 安全。自動PushはPull完了・編集発生後にのみ動作**

#### シナリオ5: Pull中にリポ切替して閉じる

**修正前（BUG）:**

- 設定画面を閉じると`handleCloseSettings()`がPull中チェックなしで`pullFromGitHub()`を呼ぶ
- `canSync()`で`isPulling = true`のためブロックされるが、旧Pullの結果が新リポ設定のUIに表示される可能性
- **結果: 旧リポのデータが表示される混乱状態**

**修正後:**

- `handleCloseSettings()`で`isPulling.value || isPushing.value || isPushingBackground.value || isArchiveLoading`をチェック
- いずれかがtrueの場合、即時Pullではなく `pendingRepoSync = true` を記録
- `resetForRepoSwitch()`で既にデータクリア済みなので、進行中の旧Pull結果は操作対象として残らない
- 進行中の同期が finally に入った時点で予約を確認し、新repo pull を1回だけ実行する
- **結果: 安全性を保ったまま、自動で新リポへ収束する**

---

### 図6: handleCloseSettings の判定フロー

`importOccurredInSettings`の分岐を含む完全なフローチャート。

```mermaid
flowchart TD
    Start[handleCloseSettings 開始] --> ClearFlags["#297 N-b: 冒頭で退避してすぐクリア<br/>githubSettingsChanged = githubSettingsChangedInSettings<br/>importOccurred = importOccurredInSettings<br/>githubSettingsChangedInSettings = false<br/>importOccurredInSettings = false"]

    ClearFlags --> CheckFlags{githubSettingsChanged<br/>OR<br/>importOccurred?<br/>（退避値で判定）}

    CheckFlags -->|両方false: Pull不要<br/>テーマ等の変更のみ| End[handleCloseSettings 完了]

    CheckFlags -->|どちらかtrue| WaitRehydrate[await waitForRehydrate<br/>#297 should2<br/>shouldQueueRepoSync 判定より前に置く]

    WaitRehydrate --> CheckValid{hasValidConfig?<br/>isSyncConfigured}

    CheckValid -->|No: 設定が不完全| SetNotCompleted["isPullCompleted = false<br/>pendingRepoSync = false<br/>repoChangePending = false<br/>pendingRehydrateRepo = null"]
    SetNotCompleted --> CheckReset

    CheckValid -->|Yes: 設定あり| CheckSync{isPulling OR<br/>isPushing OR<br/>isPushingBackground OR<br/>isArchiveLoading?}

    CheckSync -->|Yes: いずれか実行中| QueuePull["pendingRepoSync = true で予約<br/>（repoChangePending は落とさず引き回す）<br/>resetForRepoSwitchで既にデータクリア済み<br/>→ 進行中同期の finally 後に<br/>予約 pull を1回実行"]
    QueuePull --> CheckReset

    CheckSync -->|No: 全て空き| PendingRH{pendingRehydrateRepo?}
    PendingRH -->|Yes| ConsumeRH["pendingRehydrateRepo = null<br/>await rehydrateForRepo<br/>（失敗はログのみ）"]
    ConsumeRH --> Pull
    PendingRH -->|No| Pull[await pullFromGitHub false]

    Pull --> PullResult{Pull結果}
    PullResult -->|成功| NewData[新リポのデータ表示<br/>isFirstPriorityFetched=true<br/>isPullCompleted=true]
    PullResult -->|失敗| ErrorHandle[エラートースト表示<br/>バックアップ復元<br/>isPullCompleted=false]
    PullResult -->|stale=up_to_date<br/>かつisPullCompleted=true| NoChange[変更なし通知]
    PullResult -->|stale=up_to_date<br/>かつisPullCompleted=false| Continue[初回Pull扱い→続行]
    Continue --> NewData

    NewData --> CheckReset{isPullCompleted?}
    ErrorHandle --> CheckReset
    NoChange --> CheckReset

    CheckReset -->|false| Reset["isFirstPriorityFetched = false<br/>!pendingRepoSync の場合のみ<br/>repoChangePending = false<br/>resetForRepoSwitch<br/>archiveLeafStatsStore.reset"]
    CheckReset -->|true| End

    Reset --> End
```

#### handleCloseSettings() の条件分岐表

| githubSettingsChanged | importOccurred | hasValidConfig | isPulling | isPushing | isArchiveLoading | 結果                                                        |
| :-------------------: | :------------: | :------------: | :-------: | :-------: | :--------------: | ----------------------------------------------------------- |
|         true          |     false      |      true      |   false   |   false   |      false       | Pull実行（リポ名またはトークン変更後のデータ取得）          |
|         true          |     false      |      true      | **true**  |   false   |      false       | 予約（pendingRepoSync=true → 進行中同期の完了後に自動Pull） |
|         true          |     false      |      true      |   false   | **true**  |      false       | 予約（同上）                                                |
|         true          |     false      |      true      |   false   |   false   |     **true**     | 予約（同上）                                                |
|         true          |     false      |   **false**    |     -     |     -     |        -         | Pullせずリセット（設定が不完全 → 初回Pull前の状態に戻す）   |
|         false         |      true      |      true      |   false   |   false   |      false       | Pull実行（インポート後のデータ同期）                        |
|         false         |      true      |      true      | **true**  |   false   |      false       | 予約（pendingRepoSync=true → 進行中同期の完了後に自動Pull） |
|         true          |      true      |      true      |   false   |   false   |      false       | Pull実行（両方trueでも1回のみ）                             |
|         false         |     false      |       -        |     -     |     -     |        -         | スキップ（テーマ等の変更のみ → Pullなし）                   |

**補足**:

- `githubSettingsChanged`も`importOccurred`も`false`の場合（テーマ変更のみ等）、外側のif文で弾かれるためPullは実行されない。これにより不要なAPI呼び出しとトースト通知を回避する。
- `hasValidConfig`は`!!(settings.value.token && settings.value.repoName)`で判定。`false`の場合はPullを実行せず、この分岐内で`isPullCompleted = false` / `pendingRepoSync = false` / `repoChangePending = false` / `pendingRehydrateRepo = null`を設定し、後続の`isPullCompleted`チェックでリセット処理に入る。
- Pull失敗時も`isPullCompleted = false`となるため、同様にリセット処理（`isFirstPriorityFetched = false` + `resetForRepoSwitch()` + `archiveLeafStatsStore.reset()`）が実行される。ただし`repoChangePending = false`は`!pendingRepoSync`のとき（＝予約されていないとき）のみ行う。予約中（`pendingRepoSync = true`）はここで落とさず、予約経由のPull入口（`git.ts`の`pullFromGitHub`）が`isRepoSwitchPull`として消費する。
- 表の`isPushing`列は`isPushing`と`isPushingBackground`を1列に畳んで表している。実コードでは`isPushing.value || isPushingBackground.value`として判定しており（#206: 背景Push中も実行中として扱う）、`isPushingBackground`が`true`の行も同じ「予約」結果になる。

---

### 図7: ガード変数の依存グラフ

`isPulling`, `isPushing`, `isPushingBackground`, `isArchiveLoading`, `isPullCompleted`, `isFirstPriorityFetched`, `canPull`, `canPush` の依存関係を示す。どの変数がどの変数に影響するかの全体図。

```mermaid
flowchart TB
    subgraph "ストア変数（stores/core-state.svelte.ts）"
        isPulling["isPulling<br/>($state rune)"]
        isPushing["isPushing<br/>($state rune)"]
        isPushingBackground["isPushingBackground<br/>($state rune)"]
    end

    subgraph "app-state.svelte.ts の $state（appState getter/setter経由）"
        isArchiveLoading["appState.isArchiveLoading<br/>($state)"]
        isFirstPriorityFetched["appState.isFirstPriorityFetched<br/>($state)"]
        isPullCompleted["appState.isPullCompleted<br/>($state)"]
    end

    subgraph "リアクティブ派生値（$derived、app-state.svelte.ts）"
        canPull["appState.canPull<br/>= !isPulling && !isPushing<br/>&& !isPushingBackground<br/>&& !isArchiveLoading"]
        canPush["appState.canPush<br/>= !isPulling && !isPushing<br/>&& !isPushingBackground<br/>&& !isArchiveLoading<br/>&& isFirstPriorityFetched"]
    end

    subgraph "UI制御"
        glassFX["ガラス効果（操作不可）<br/>isLoadingUI"]
        footerBtns["フッタボタン<br/>（作成/削除等）"]
        pushBtn["Pushボタン"]
        pullBtn["Pullボタン"]
        worldSW["ワールド切替"]
    end

    subgraph "関数レベルのガード"
        canSyncFn["canSync()<br/>isPulling || isPushing<br/>|| isPushingBackground<br/>→ canPull=false, canPush=false"]
        archiveGuard["isArchiveLoading<br/>個別チェック"]
        urlRestoreWait["restoreStateFromUrl()<br/>waitForSyncIdle()<br/>（#314 S1: signal通知で待機）"]
    end

    isPulling -->|入力| canPull
    isPulling -->|入力| canPush
    isPulling -->|入力| canSyncFn
    isPushing -->|入力| canPull
    isPushing -->|入力| canPush
    isPushing -->|入力| canSyncFn
    isPushingBackground -->|入力| canPull
    isPushingBackground -->|入力| canPush
    isPushingBackground -->|入力| canSyncFn
    isArchiveLoading -->|入力| canPull
    isArchiveLoading -->|入力| canPush
    isArchiveLoading -->|入力| archiveGuard
    isFirstPriorityFetched -->|入力| canPush
    isFirstPriorityFetched -->|制御| glassFX
    isFirstPriorityFetched -->|制御| footerBtns
    isPullCompleted -->|制御| footerBtns

    canPull -->|制御| pullBtn
    canPush -->|制御| pushBtn
    canSyncFn -->|ガード| pullBtn
    canSyncFn -->|ガード| pushBtn
    archiveGuard -->|ガード| worldSW

    isPulling -->|ガード| worldSW
    isPushing -->|ガード| worldSW
    isPushingBackground -->|ガード| worldSW

    isPulling -->|待機| urlRestoreWait
    isPushing -->|待機| urlRestoreWait
    isPushingBackground -->|待機| urlRestoreWait
    isArchiveLoading -->|待機| urlRestoreWait
```

#### 各ガード変数の書き込みタイミング

| 変数                     | trueにするタイミング                                                                                                                                                                                | falseにするタイミング                                                                                 |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `isPulling`              | `pullFromGitHub()` 冒頭（canSyncチェック直後）                                                                                                                                                      | `pullFromGitHub()` のfinally句                                                                        |
| `isPushing`              | `pushToGitHub()` 冒頭（canSyncチェック直後）                                                                                                                                                        | `pushToGitHub()` のfinally句                                                                          |
| `isArchiveLoading`       | `performArchiveLoad()` 冒頭（IndexedDB 読み出し前・同期。呼び出し元 `handleWorldChange()` / `restoreStateFromUrl()`）。`moveNoteToWorld()` / `moveLeafToWorld()` はアーカイブ事前Pull時に自前で取得 | `performArchiveLoad()` のfinally句。`moveNoteToWorld()` / `moveLeafToWorld()` は各関数自身のfinally句 |
| `isFirstPriorityFetched` | `pullFromGitHub()` の`onPriorityComplete`コールバック                                                                                                                                               | リポ切替時（`handleSettingsChange`）、Pull開始時                                                      |
| `isPullCompleted`        | `pullFromGitHub()` のPull成功後                                                                                                                                                                     | リポ切替時（`handleSettingsChange`）、Pull開始時、Pull失敗時                                          |

#### canPull / canPush の算出式

```typescript
// app-state.svelte.ts（$derived。appState.canPull / appState.canPush として公開）
let _canPull = $derived(
  !isPulling.value && !isPushing.value && !isPushingBackground.value && !_isArchiveLoading
)
let _canPush = $derived(
  !isPulling.value &&
    !isPushing.value &&
    !isPushingBackground.value &&
    !_isArchiveLoading &&
    _isFirstPriorityFetched
)
```

**canPull と canPush の違い**: `canPush`は`isFirstPriorityFetched`を追加で要求する。これにより、Pull完了前（データが不完全な状態）でのPushを防止する。canPullにこの条件がないのは、Pullはいつでも実行可能であるべきため（データが不完全でもPullで最新化できる）。

---

### resetForRepoSwitch() のコード（参照用）

正本は `src/lib/stores/repo-switch-reset.ts` の `resetForRepoSwitch()`。乖離時はソースを優先。

```typescript
// src/lib/stores/repo-switch-reset.ts（#300でstores.svelte.tsから分割）
export function resetForRepoSwitch(): void {
  // メモリ上のアーカイブをクリア（IndexedDB のキャッシュは消さない。#332 C）
  resetArchive()

  // Pushスナップショットをクリア（旧リポのスナップショットで誤検出しないように）
  resetPushedSnapshots()

  // ダーティフラグをクリア
  clearAllChanges()

  // Git参照をクリア（旧リポのSHAで誤判定しないように）
  // lastKnownCommitSha は per-repo slot から rehydrateForRepo で復元するため、
  // ここでは触らない（null で上書きすると新リポ slot に null が書き込まれて
  // 復元できなくなる — persistence-effects.svelte.ts の $effect が検知してしまう）。
  // lastPulledPushCount も同様に per-repo slot から復元するため触らない。
  isStale.value = false
  lastPushTime.value = 0
  lastStaleCheckTime.value = 0

  // ワールドをホームに戻す（旧リポのアーカイブ表示を防止）
  leftWorld.value = 'home'
  rightWorld.value = 'home'

  // 旧リポのノート/リーフを開いたまま残さない
  // pullFromGitHub 側でも pane クリアしているが、以下の経路ではそこに到達しない:
  // 1. 設定確定〜pullFromGitHub 開始までの非同期ギャップ
  // 2. 同期中 repo 切替による予約pull 待機中（#134）
  // 3. token/repoName 未設定で pull が走らない無効経路
  // view も 'home' に戻すことで、null leaf を edit しようとする reactive effect を防止
  leftNote.value = null
  rightNote.value = null
  leftLeaf.value = null
  rightLeaf.value = null
  leftView.value = 'home'
  rightView.value = 'home'
}
```

`archiveLeafStatsStore.reset()` はこの関数には含まれない。呼び出し元の`handleSettingsChange()`が`resetForRepoSwitch()`とは別に、`updateSettings(next)`の後で呼ぶ（図2参照）。同様に`lastKnownCommitSha` / `lastPulledPushCount`もこの関数では触らず、`rehydrateForRepo()`側でper-repoスロットから復元する。

---

## #206: 2 段階 Push（preflight + background）

`pushToGitHub()` は 2 つのフェーズに分かれている。**stale check を通過した時点で UI ロックを解除し、HTTP 送信は裏で続ける**。これにより、日常的な中間セーブ Push でも編集が止まらない。

### Phase 1 — preflight（同期的・UI ロック）

`isPushing.value = true` の状態で実行する。PaneView のガラス効果オーバーレイで編集不可。

1. `flushAllEditors()` → `tick()` → `flushPendingSaves()`（IME / 自動保存の確定）
2. `executeStaleCheck()` でリモート差分を確認（`check_failed` なら中止。自動は黙って、手動はエラーを出す。#235・#360 T37）
3. stale ならまず push-in-flight 救済（`tryRescueStalePush`）を試し、不成立なら 3 択ダイアログ（push / pull / cancel）（#235）
4. **送信用 snapshot を JSON deep clone（`JSON.parse(JSON.stringify(...))`）で固定** — `notes` / `leaves` / `metadata` / archive 系すべて（`structuredClone` を使わない理由は `git.ts` のコメント参照: Svelte 5 の `$state` proxy が DataCloneError を投げる経路がある）
5. `setPushInFlightAt(Date.now())`（設定した stamp を控えておく。#235）
6. `isPushing.value = false` / `isPushingBackground.value = true` に切替

cancel / pull-first / 例外で抜けた場合は `snapshot === null` のままで終了し、finally で `isPushing.value = false` に戻す。

### Phase 2 — background（編集再開可・送信は裏で継続）

`isPushingBackground.value = true` の間は:

- PaneView のガラス効果オーバーレイは出ない（`isPushing` だけを見ているため） → **編集再開可**
- `canSync(isPulling, isPushing, isPushingBackground)` で別の Push / Pull は禁止される
- Push ボタンには小さなスピナーバッジを表示（`PushButton#isPushingBackground`）
- **#224: 自動消滅しない sticky トースト（`toast.pushInProgress`）を表示**し、送信完了前にアプリを切り替え／終了しないよう促す（`showStickyPushToast()`）。編集は続行できるが「もう保存完了」と誤解してバックグラウンド化・終了されると Push が宙に浮くため。Agasteer 内のペイン／ノート切替は止めないので、文言は「アプリの切り替えや終了」に限定。完了トースト（成功/失敗/タイムアウト）が後勝ちで差し替える。想定外の throw 経路だけは完了トーストが出ないので `clearPushToast()` で明示的に消す
- **#238: sticky トーストの2行目に FF 風カウントダウン（残りステージ数 5→1）を表示**する。`executePush` → `pushAllWithTreeAPI` の `onProgress` コールバックが各ステージ開始時に残数を通知する（ステージ対応表は `sync/push-stages.ts`。5=repo/ref 取得・4=base commit/tree 取得・3=新 tree 作成=本文アップロード・2=commit 作成・1=ref 更新。空リポジトリ初期化経路は「5」に含める）。表示は `setPushToastCountdown()` の**単調減少ガード**で絶対に増えない。orphan Push の遅延 `onProgress` は世代カウンタ（`pushProgressGeneration`）で弾き、タイムアウト経路では世代を進めて以降のコールバックを無効化する。表示層（`ui/ui.svelte.ts`）には**ペーシング**があり、各数字は最低 400ms（`PUSH_COUNTDOWN_MIN_HOLD_MS`）保持してキューで順に表示する。遅延対象は Push 完了専用入口 `showPushCompletionToast()`（通常完了・タイムアウト・orphan 遅延成功が使用）の success だけで、最後の数字の保持完了まで遅延する（最悪ケース: キュー4件+保持中で +2秒弱）。error は遅延せず即時表示・キュー破棄。汎用 `showPushToast()`（crud / move / share 等）は常に即時表示で、割り込んだ場合はキューだけ破棄し、遅延中の完了トーストは汎用トーストの2秒消滅時に必ず表示される（新しい Push の開始・clearPushToast・完了 error で上書きされた場合を除く）。git.ts / github.ts 側の通知タイミングは変えず、表示層だけの関心事とする

送信処理:

1. `Promise.race([executePush(snapshot), 30s timeout])`（#204 の救済機構と同じ）。タイムアウト時は、着地の手順の前なら打ち切り（#433）、入っていたら `executePush` の Promise に `observeOrphanPush()` を接続し、遅延結果を観測する（#235）
2. 成功時: `setLastPushedSnapshot(snapshot.notes, snapshot.leaves, ...)` で **snapshot をベースラインに反映** → `refreshDirtyState()` で **Push 中の追記を dirty として再検出**
3. `clearAllChanges()` は **使わない** — Push 中の追記が clean に吸収されてしまうため
4. finally で `isPushingBackground.value = false`、`runPendingRepoSyncIfIdle()` で予約 pull を消化

### snapshot を deep copy する理由

live state を直接渡すと、Push 中にユーザーが編集した内容が executePush 内部で読まれて送信内容に混入する（参照同一性のため）。JSON deep clone で構造的変更（追加・削除・並べ替え・rename）からも保護する。

### 救済機構との整合（#204）

visibility resume 時の hang 検出は `isPushing.value || isPushingBackground.value` の両方を見るように更新済み。`pushInFlightAt` は両フェーズを通じて 1 つの「現在飛んでいる Push」を示す。

---

## まとめ

- **Push処理**: `pushToGitHub()` - 1つの統合関数
- **Pull処理**: `pullFromGitHub()` - 1つの統合関数
- **ロック管理**: 最初に取得、finally句で解放、Promise版ダイアログでロック保持
- **アーカイブロード保護**: `isArchiveLoading`中はPull/Push/ワールド切替/ノート移動を全てブロック
- **データ損失**: 排他制御の強化により撲滅
- **第一優先Pull**: 段階的ローディングで早期編集開始
- **編集保護**: Pull中の編集内容を保持
- **リポ切替保護**: `resetForRepoSwitch()`で全リポ固有状態を一括リセット（20変数）、旧リポのデータ混入を防止。図1〜図7で全容を文書化
- **不完全Pull保護**: リーフ取得失敗時はUIをロックしてデータ消失を防止
