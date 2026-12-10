# 回帰テストの棚卸し（機能 × 既存テスト、競合の決定表、作るべきテスト）

Issue #360（GitLab 対応）の計画ステップ1。**コードは変えず、現状のテストが守っている振る舞いと穴を文書にする。** ここで挙げた「作るべきテスト」は、ステップ2（偽のリモート）・ステップ3（網羅テスト）で実装する。

- 調べ方: `src/**/*.test.ts`・`tests/e2e/` を grep と読解で実装と突き合わせた（2026-12-10 時点の main = `efc1887`）。テストを実行して緑を確かめてはいない。
- 評価はテスト数でなく**守れている振る舞い**で付ける。読み取れなかった箇所は「未確認」と書き、推測で埋めていない。
- 評価記号: ◎ 層をまたいで守る／○ 単体〜モック越しに守る／△ 一部だけ／× 無い／? 未確認。
- 参考値: テストファイル 121 本、`it`/`test` 呼び出し約 1,600 行（`it.each` は展開前）。CI（`.github/workflows/ci.yml`）は `npm run lint` と `npm test` のみ。実 GitHub の e2e は環境変数が無いと丸ごと skip なので、CI では一度も走らない。

## 0. 全体所見（先に結論）

1. **同期の層を貫く結合テストが無い。** 競合まわりのテストは、`conflict-resolve.test.ts` が `conflict-merge` を、`conflict-merge.test.ts` が `fetchCommitSnapshot` とストアを、`git.test.ts`・`git-push-diagnostics.test.ts`・`safety.integration.test.ts` が `conflict-merge` と `../api` と `../stores` を、それぞれ `vi.mock` で差し替えている。「リモートの状態遷移 → stale 判定 → 比較 → 反映 → Push → リモートの結果」を一本で確かめるテストは存在しない。各層は厚く守られているが、**層の継ぎ目（特に実リモートの応答と比較・Push の組み合わせ）は誰も見ていない**。
2. **実リモートを使うテストは push→pull の往復（3 ケース）だけ**（`tests/e2e/github-sync.e2e.test.ts`）。競合・アーカイブ・メディア・空リポジトリは対象外で、CI でも走らない。
3. **中心の判定 `checkStaleStatus`（`src/lib/api/sync.ts`）を直接検証するテストが無い。** 呼び出し側は常にモックしている。`lastKnownCommitSha` が null のとき「リモートが空でなくても `up_to_date`」になる境界（初回・キャッシュ消失後）も直接は検証されていない。
4. **Push は `force: true`（#237 で維持と決定）。** 「stale 判定 → Push」の間に別端末が Push する競合（確認時点と更新時点のずれ）には、検知する仕組みが無い。決定済みの仕様だが、その結果（先着の変更が ref から外れる／履歴には残る）を固定するテストが無い。
5. **競合のロジック本体（3 方向マージ）は純関数としてよく守られている。** 弱いのは「組み合わせ（改名＋本文編集、移動＋編集など）」「境界値」「結合」。
6. **#316（Push 直後の ref の古い値）は原因未確定で、再発防止のテストが無い。** 診断ログ（ref-verify）のテストがあるだけ。

## 1. 機能 × 既存テストの対応表

### 1.1 同期の中核

| ID  | 機能（主な実装）                                                                   | 守っている既存テスト（ファイル・ケース）                                                                                                                                                                                                                      | 評価 | 穴・薄い点（G 番号は 1.3 で集計）                                                                                                                                               |
| --- | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F01 | Pull（`git-pull.ts`、`api/github/pull-*.ts`）                                      | `github-pull.characterization`（正常・Unicode・優先順・blob SHA キャッシュ・空リポ 404/409・E-2001〜2009）、`pull-map`、`git.test` の #207 部分キャッシュ・#152 dirty 判定の順序・#147 リポ切替、`git-pull-pending-save`、`git-pull-restore-deadlock`（#314） | ○    | G01 手動 Pull の連打・自動 Pull との同時起動の排他（`isPulling`）を直接検証するケースは未確認。G02 実状態を持つリモート上の Pull→編集→増分 Pull の結合は無い                    |
| F02 | Pull の厳格化（取得失敗を成功扱いにしない、#332 A）                                | `github-pull-strict`（18）、`git-pull-strict-failure`、`github-pull-archive`                                                                                                                                                                                  | ○    | G03 「tree だけ 404/409」「metadata.json の 500」を実 GitHub が返すかは Issue 本文で未確認とされており、モックのみ                                                              |
| F03 | Pull 中の編集・保留保存・「手元が欠けうる」記録（#321/#332 E）                     | `git-pull-pending-save`（8）、`git.test`「Pull 中の欠けうる記録」、`app-state-startup-preload`、`cache-record`・`cache-save-failure`                                                                                                                          | ○    | 他タブが Pull 中に書く場合は F32 を参照                                                                                                                                         |
| F04 | Push 本体（tree → commit → ref、noChanges、blob 再利用、`.gitkeep`、空リポ初期化） | `github-push.characterization`（約 70 ケース: 正常・noChanges・差分 blob 再利用・空リポ・各 E-10xx・アーカイブ保持・進捗・診断連携）、`push-tree.test`、`create-tree.test`                                                                                    | ○    | G04 ref 更新が 409/422（別端末が先に更新）で失敗した後の再 Push で、ローカルの未 Push 内容が残り成功することを一本で確かめるテストは未確認（E-1016 が返ることだけ固定）         |
| F05 | Push の失敗系（422 再送、truncated 中止、レート制限）                              | `github-push.characterization` の #326 部分（422 再試行 5 ケース、30 秒境界、truncated、空 tree）、`tree-error.test`、`rate-limit.test`                                                                                                                       | ○    | G05 #326「たまに最初の Push だけ Tree 作成失敗」の原因は実機で未確定（Issue open）。再現条件のテストは無い                                                                      |
| F06 | Push 前処理（メディア挿入待ち #254、IME flush #186、保留保存、排他ロック）         | `git.test`（#186・#254・#222）、`insert-phase.test`、`editor-registry.test`、`media-attach.test`                                                                                                                                                              | ○    | G06 Push ボタン連打・Ctrl+S 連打・自動 Push と手動 Push の同時発火を 1 本に絞る検証は未確認                                                                                     |
| F07 | Push の 2 段階・進捗（#206/#238）                                                  | `git.test`「background phase」「Push 進捗カウントダウンの世代ガード」、`push-stages.test`                                                                                                                                                                     | ○    | なし                                                                                                                                                                            |
| F08 | タイムアウトと orphan 観測（#204/#235/#346）                                       | `git.test`（タイムアウト解除・observeOrphanPush・孤立 Push 後の自動 Push）、`git-orphan-diagnostics`、`safety.integration`                                                                                                                                    | ◎    | G07 orphan の遅延成功と、直後の別端末 Push が重なる場合（親が食い違う兄弟コミット）は結合で未検証                                                                               |
| F09 | stale 判定（`checkStaleStatus`、`fetchRemoteHeadSha`、ref-verify）                 | `github-status.characterization`（`fetchRemoteHeadSha`・`fetchRemotePushCount`・`fetchCurrentSha`）、`ref-verify.test`、`stale-extras.test`                                                                                                                   | △    | **G08 `checkStaleStatus` の真理値表（null／一致／不一致／空リポ／認証・通信・設定エラー）を直接検証するテストが無い。** G09 ref の古い値（#316）の再発防止は無い（診断だけ）    |
| F10 | stale 救済（`tryRescueStalePush`、`applyStaleResult`）                             | `stale-checker.test`（境界 EXPIRY-1/ちょうど/+1 を含む 9 ケース）                                                                                                                                                                                             | ○    | なし                                                                                                                                                                            |
| F11 | 定期チェック・間隔・自動 Pull/自動 Push                                            | `remote-check-interval.dom`、`auto-push-interval.dom`、`intervals.test`、`GitHubSettings-intervals(.dom)`、`GitHubSettings-interval-steppers.dom`                                                                                                             | ○    | G10 stale＋クリーンで `shouldAutoPull` が立ち、実際に Pull が走るまでの結線（`app-state` の購読側）は未確認                                                                     |
| F12 | 起動時（キャッシュ起動、先読み、startup-dirty、全 Pull 省略 #158）                 | `app-state-startup-preload`（#321 欠けうるキャッシュ・先読み・キャンセル）、`app-state-startup-metadata`、`startup-cache.test`、`git.test` の startup-dirty 3 ケース                                                                                          | ○    | G11 リモートが起動間に進んでいて、かつローカルが dirty の起動を実リモートで流す結合は無い                                                                                       |
| F13 | ハング復旧（visibility 復帰・長時間背景・push-hang #204/#205）                     | `app-state-heartbeat`（閾値・サスペンド判定）、`app-state-startup-preload` の push-hang 5 ケース（ロック・再入・例外）、`git.test` の #204 タイムアウト解除、`conflict-dialog.test`                                                                           | ○    | G12 `PUSH_HANG_THRESHOLD_MS`（60 秒）の境界（59/60/61 秒）で `pushHangRecovered` が立つ判定は、時刻をモックした経路でしか見ておらず直接の境界テストは未確認                     |
| F14 | online 復帰・resume リトライ（#203）                                               | `resume-retry.test`（8）                                                                                                                                                                                                                                      | △    | **G13 `handleOnline`（連続発火のデバウンス `onlineStaleCheckInFlight`、`isPullCompleted` 後だけ動く条件）を検証するテストが無い**（`'online'` を発火するテストは grep で 0 件） |

### 1.2 競合の解決

| ID  | 機能                                                              | 守っている既存テスト                                                                                                                                                                                                        | 評価                        | 穴・薄い点                                                                                                                                                                                                                                                                                                                                                                                                                         |
| --- | ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F15 | 自動マージ（`conflict-merge.ts`、`three-way-merge.ts`）とトースト | `three-way-merge.test`（行・ファイル・名前・同名衝突・乱数性質、約 40）、`conflict-merge.test`（analyze 約 40・apply・保存順・IME・アーカイブ）、`git.test`「競合時の自動マージ」14、`conflict-resolve.test`（13、全 kind） | ○（層別は厚い。結合は無し） | G14 実リモートの状態遷移上の結合が無い（0 章）。G15 改名＋本文編集、移動＋編集を同一リーフで組み合わせたケース、双方が同時に別プロパティを変えるケースは未確認。G16 CRLF・巨大ファイル（`MAX_EDIT_DISTANCE`=2000 の前後）・絵文字（サロゲートペア）の境界は未確認。G17 `order` を双方が変えたときは競合にせずリモートを採る（`three-way-merge.ts` の `order.conflict ? r.order`）。現在の挙動が仕様。特性化テストで固定する（T13） |
| F16 | 手動競合解決（3 択ダイアログ、`conflict-dialog.ts`）              | `conflict-dialog.test`（約 25: 4 kind、診断表示、選択の記録、2 択、競合一覧の整形）                                                                                                                                         | ○                           | G18 ダイアログで「Push」を選んだ後、`pushToGitHub()` が再度 stale を見て同じダイアログを出さないか（push-hang・pull-dirty の `push` 分岐）は未確認。#235 の auto-push では二重ダイアログが過去にあった                                                                                                                                                                                                                             |
| F17 | ダイアログ診断表示（SHA / pushCount、#125/#293/#317）             | `git.test`（#293 pushCount 追従 6 ケース）、`conflict-dialog.test`（#317）、`git-push-diagnostics`（26）                                                                                                                    | ○                           | なし                                                                                                                                                                                                                                                                                                                                                                                                                               |
| F18 | アーカイブへの移動（`move.ts`）                                   | `move-rehydrate.test`（10: rehydrate 待機、キャッシュ保存の順序・失敗）                                                                                                                                                     | △                           | G19 移動の結果そのもの（子リーフごと移動、order、移動後の dirty、Push 後のリモート tree）を確かめるテストは未確認                                                                                                                                                                                                                                                                                                                  |
| F19 | アーカイブの読み込み・ロック（#314/#332 D）                       | `archive-load.test`、`archive-pinned.dom`、`pane-navigation-restore-archive-lock`（882 行）、`github-pull-archive`、`git-pull-restore-deadlock`                                                                             | ○                           | なし                                                                                                                                                                                                                                                                                                                                                                                                                               |
| F20 | アーカイブのキャッシュ・Push 時の保持                             | `git.test`「Pull・Push とアーカイブ」、`conflict-merge.test`「手元の削除と、欠けた内容」、`repo-switch-archive-cache.dom`、`github-push.characterization`（アーカイブ保持）                                                 | ○                           | G20 他端末がアーカイブに追加した内容を、アーカイブ未ロードの端末の Push が消さないことを実リモートで確かめる結合は無い                                                                                                                                                                                                                                                                                                             |

### 1.3 メディア

| ID  | 機能                                             | 守っている既存テスト                                                                                                                                                               | 評価 | 穴・薄い点                                                                     |
| --- | ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- | ------------------------------------------------------------------------------ |
| F21 | アップロード（別リポ lazy 作成、pending キュー） | `media.characterization`（`uploadMedia`・`ensureMediaRepo`・`retryPendingUploads`・直列性 #247 など約 80）、`media-timeout`、`media-idb-timeout`、`naming.test`、`validation.test` | ○    | G21 同時に 2 端末が同じ画像を上げる／片方が履歴畳み込み中の race は未確認      |
| F22 | 取得・キャッシュ（LRU）                          | `media.characterization`（`resolveMedia`・`fetchMedia`・LRU）、`lru.test`、`media-storage.test`、`media-resolve(.dom)`                                                             | ○    | なし                                                                           |
| F23 | 削除・ライブラリ・孤児検出                       | `media-library.characterization`、`library.test`（#250）、`MediaLibraryView.dom`                                                                                                   | ○    | G22 本文が参照しているメディアを別端末が消したときの挙動は未確認               |
| F24 | 履歴の畳み込み（親なしスナップショット＋force）  | `media.characterization`「履歴を残さないコミット方式（#250）」、`history.ts` 経由                                                                                                  | ○    | G23 畳み込み中に別端末が追加した画像が消えないか（force による後勝ち）は未確認 |
| F25 | online リトライ・直列化                          | `media.characterization`（`initMediaOnlineRetry`・#247・#269）                                                                                                                     | ○    | なし                                                                           |

### 1.4 状態・永続化・複数タブ

| ID  | 機能                                                                                | 守っている既存テスト                                                                                                                                                           | 評価 | 穴・薄い点                                                                                                                                                                                                                                                                                             |
| --- | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| F26 | オフライン（オフラインリーフ、BroadcastChannel）                                    | `offline-storage.test`、`offline-migration.test`、`offline-leaf-tabs.dom`、`pane-navigation-offline`、`crud-offline-sync`                                                      | ○    | なし                                                                                                                                                                                                                                                                                                   |
| F27 | リポ切替（rehydrate #297、同期予約）                                                | `rehydrate-serialize`（717 行、T1〜T12）、`repo-sync-queue`、`rehydrate-diagnostics`、`rehydrate-discard`、`git.test`（#297）                                                  | ◎    | なし                                                                                                                                                                                                                                                                                                   |
| F28 | metadata.json の整合（ID・pushCount・順序・差分）                                   | `metadata.test`（`normalizeMetadata`・`detectChanges`）、`push-tree.test`（`buildPushMetadata`）、`metadata-storage*.test`、`snapshot.test`                                    | ○    | G24 2 端末が同時に新規リーフを作り、ID の衝突・`pushCount` の食い違いがマージ後にどうなるかの結合は未確認                                                                                                                                                                                              |
| F29 | dirty 検出（`stores/dirty-tracking.ts`）                                            | 直接のテストは無い（`git.test` などが間接に通る。`MarkdownEditor-offline-dirty-marker.dom`、`leaf-mutators.test`）                                                             | △    | **G25 `updateHomeDirtyIds`・`isNoteDirty`・`addLeafToBaseline`・`setLastPushedSnapshot` を直接検証するテストが無い**（grep で、これらを名指しで検証するテストファイルは 0）                                                                                                                            |
| F30 | ローカル完全性（`local-completeness.ts`、#321/#332 B）                              | `git.test`（#332 B 5 describe）、`conflict-merge.test`、`app-state-startup-preload`、`startup-cache.test`                                                                      | ○    | G26 状態遷移（complete / incomplete / unknown × Pull 開始・成功・失敗・Push 成功・タブ間）を表にして網羅したテストは未確認（間接のみ）                                                                                                                                                                 |
| F31 | 設定・認証（トークン伏せ、接続テスト、間隔設定）                                    | `GitHubSettings.dom`、`github-status.characterization`（`testGitHubConnection`）、`GitHubSettings-intervals(.dom)`                                                             | ○    | G27 トークン失効・権限不足・存在しないブランチを、Pull / Push / stale check の各入口で確かめる横断テストは未確認（個別の E コードのみ）                                                                                                                                                                |
| F32 | PWA とブラウザの複数タブ（IndexedDB 共有、`cache-commit-sha` #332 F、`pulledOnce`） | `cache-commit-sha.dom`（7）、`persistence-commit-sha.dom`、`app-state-startup-preload`（「他のタブが立てても complete にしない」）、`offline-storage.test`（BroadcastChannel） | △    | **G28 タブ A が Push して SHA が進んだ後、タブ B が dirty のまま stale を検知してマージする流れを確かめるテストが無い。** G29 Push を排他する仕組み（`navigator.locks` 等）は src に存在しない（grep）。2 タブからの同時 Push は SHA 比較だけが頼り。PWA とブラウザの 2 コンテキストでの実挙動は未確認 |

### 1.5 周辺

| ID  | 機能                                                     | 守っている既存テスト                                                                                              | 評価 | 穴・薄い点                                                                                                      |
| --- | -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ---- | --------------------------------------------------------------------------------------------------------------- |
| F33 | 診断・バグレポート                                       | `diagnostics/*.test`（log-store・schema・format・record・safety.integration）、`BugReportSection(.dom)`           | ◎    | なし                                                                                                            |
| F34 | インポート／エクスポート（`io.ts`）                      | `importers.test`（Cosense・Keep・SimpleNote・#249）、`pane-actions-factory.dom`                                   | △    | G30 `exportNotesAsZip`・`downloadLeafAsMarkdown/Image` は未確認（grep で名指しのテストなし）                    |
| F35 | ホスティング層（`HostingProvider`）                      | `github-provider.test`（URL・ヘッダの組み立て）                                                                   | ○    | G31 応答 JSON の形（`object.sha`・`truncated` 等）は未抽象のため GitLab 形式を流す入口が無い（ステップ2の課題） |
| F36 | エディタ連携（マージ後の undo、左右同期 #223、Priority） | `MarkdownEditor-merge-undo.dom`、`editor-registry.test`、`media-attach.test`                                      | ○    | なし                                                                                                            |
| F37 | i18n の同期系文言                                        | `bug-report-locales.test`、`git.test`「i18n locales (#235)」、`library.test`（キー整合）、`docs-schema-sync.test` | △    | G32 同期先名を差し込む文言（#360 の追加要件）に対する網羅テストは未整備。現状ロケールは `en`・`ja` の 2 つ      |
| F38 | トースト・UI 状態（#302/#308）                           | `ui.svelte.test`（537 行）                                                                                        | ○    | なし                                                                                                            |
| F39 | ブラウザ越しの end-to-end（Playwright 等）               | 無い。`package.json` に該当依存なし、`tests/e2e` は API 往復のみ                                                  | ×    | G33 画面操作（ダイアログのボタン、トースト、赤バッジ）を通した確認は実機の手動のみ                              |

**穴の件数（機能別）**（1 章の表。7・9 章で追加した機能 F40〜F47・M01〜M12 の穴 G34〜G51 は各章に記載。総数は G01〜G51 の 51 件）: F01=2、F02=1、F04=1、F05=1、F06=1、F08=1、F09=2、F11=1、F12=1、F13=1、F14=1、F15=4（G14〜G17）、F16=1、F18=1、F20=1、F21=1、F23=1、F24=1、F28=1、F29=1、F30=1、F31=1、F32=2、F34=1、F35=1、F37=1、F39=1。合計 G01〜G33（欠番なし、33 件）。穴の無い機能は F03・F07・F10・F17・F19・F22・F25・F26・F27・F33・F36・F38。

## 2. 競合（コンフリクト）解決

### 2.1 競合が起きうる全経路

**検知する経路**（実装の呼び出し元を grep で確認）:

| 経路                       | きっかけ                         | 検知する所                                                                              | 解決する所                                                                                                      | 共有している処理                                                                         |
| -------------------------- | -------------------------------- | --------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| R1 手動 Push（stale-push） | Push ボタン・Ctrl+S・Vim `:w`    | `git-push.ts` の preflight（`executeStaleCheck`）                                       | `resolveConflict({kind:'stale-push'})`                                                                          | `resolveConflict` → `analyzeConflictMerge` → `applyConflictMerge` → `showConflictDialog` |
| R2 自動 Push（無人）       | 自動 Push タイマー               | R1 と同じ（`unattended: true`）                                                         | R1 と同じ。`check_failed` なら中止、同じ反映失敗の通知は繰り返さない                                            | 同上。分岐は `unattended` だけ                                                           |
| R3 手動 Push の欠け確認    | 端末の内容が完全か不明（#332 B） | `getLocalCompleteness() !== 'complete'`（stale でなくても）                             | R1 と同じ                                                                                                       | 同上。`up_to_date` でも比較に入る                                                        |
| R4 Pull（pull-dirty）      | Pull ボタン・予約 Pull           | `git-pull.ts`（`isDirty` か永続 dirty フラグ）                                          | `resolveConflict({kind:'pull-dirty'})`。`merged` なら Pull 完了扱い（Push しない）                              | 同上                                                                                     |
| R5 起動時（startup-dirty） | dirty なキャッシュのまま起動     | `git-pull.ts`（`isInitialStartup`）                                                     | `resolveConflict({kind:'startup-dirty', disablePush:true})`。`merged` なら `restoreStateFromUrl`                | 同上。分岐は「Push を出さない」と「URL 復元」                                            |
| R6 ハング復旧（push-hang） | 復帰時に Push が固まっていた     | `app-state.svelte.ts` の `handleVisibilityChange` → `applyStaleResult` が `stale-dirty` | `promptPushHangRecovery` → `resolveConflict({kind:'push-hang'})`。`merged` は `pushToGitHub({unattended:true})` | 同上。分岐は再入ガードと、`merged` 後の Push が常に無人扱い                              |

**検知するが解決しない経路**（赤バッジ・自動 Pull で済ませる）:

| 経路                   | きっかけ                         | 挙動                                                                         |
| ---------------------- | -------------------------------- | ---------------------------------------------------------------------------- |
| R7 定期チェッカー      | N 分ごと（既定 5 分）            | `applyStaleResult`: 救済→SHA 揃え／dirty→赤バッジ／クリーン→自動 Pull        |
| R8 online 復帰・resume | `online`、visibility、長時間背景 | 同じ `applyStaleResult` ＋ `check_failed` なら短期リトライ（`resume-retry`） |

**検知しない経路（既知の穴として仕様化されているもの）**:

| 経路                                                     | 状況                           | 現状                                                                                                              |
| -------------------------------------------------------- | ------------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| R9 stale 判定と ref 更新の間（確認時点と更新時点のずれ） | 2 端末がほぼ同時に Push        | `force: true`（#237 で維持と決定）。後着が勝ち、先着のコミットは ref から外れる（履歴には残る）。検知も通知も無い |
| R10 手動 Push で `check_failed`                          | オフラインから復帰した直後など | 手動は「押した意思を尊重」して続行（`git-push.ts`）。リモートが進んでいても force で上書きされうる                |
| R11 `lastKnownCommitSha` が null                         | 初回・キャッシュ消失後         | `checkStaleStatus` は `up_to_date` を返す。リモートが非空でも stale にならない                                    |
| R12 同一端末の複数タブ・PWA とブラウザ                   | 同じ IndexedDB を共有          | Push 側の排他は無し。SHA 比較だけが頼り（F32）                                                                    |

**特例分岐の確認**: `resolveConflict` の手順（比較→反映→上限→ダイアログ）は 4 kind で同一で、kind による分岐は `conflict-dialog.ts` の本文キーとボタン構成だけ。`disablePush`（起動時）と `unattended`（自動 Push）は呼び出し側から渡される明示オプションで、特例の if は見当たらなかった。経路ごとの続き（`merged` の後）は呼び出し側にあり、ここが経路間で揃っているかは**テストで固定されていない**: 手動 Push は元の手動／無人の別を引き継いで再 Push、push-hang は常に無人で再 Push、Pull 系は Push しない。現在の挙動が仕様なので、この差は T44 で特性化して固定する。

### 2.2 過去の競合まわりの不具合

Issue・PR（`gh issue list --state all`、`gh pr list --state all`）とコードコメントから拾った。「再発防止テスト」は、テスト名・コメントの `#番号` と実装の突き合わせで判定した。

| #                | 症状                                                                                                         | 原因 → 直した所                                                                                       | 再発防止テスト                                                                                                                              | 判定              |
| ---------------- | ------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ----------------- |
| #3/#40           | 古い端末からの Push で上書き／pushCount 比較の誤り                                                           | commit SHA 比較へ変更（`checkStaleStatus`）                                                           | `checkStaleStatus` 自体のテストは無い。`stale-checker.test` は結果の扱いだけ                                                                | △ 直接なし        |
| #83/#79/#88/#124 | バッジ・並び替えの変更が dirty にならず消える／赤丸が消えない                                                | `detectChanges`、dirty 検出の拡張                                                                     | `metadata.test`（`detectChanges`）、`git.test`（赤丸）。dirty-tracking 本体は直接テスト無し（G25）                                          | △                 |
| #125             | noChanges で SHA が進まずドリフト／GET のキャッシュ                                                          | `lastKnownCommitSha` 更新、`cache: 'no-store'`                                                        | `git.test`（noChanges でも SHA 更新）、`github-pull.characterization`（`cache:no-store`）                                                   | ○                 |
| #152             | インポート直後の誤 stale 警告                                                                                | Pull の stale チェック順序                                                                            | `git.test` の「dirty-check order (#152)」                                                                                                   | ○                 |
| #164/#203        | 長時間復帰後に自動 Pull/Push が走らない／stale check 失敗で 5 分沈黙                                         | `applyStaleResult` に一本化、`resume-retry`、online でも再起動                                        | `resume-retry.test`、`stale-checker.test`。`handleOnline` と visibility の結線は無し（G13）                                                 | △                 |
| #186             | IME 確定前の Push で古い本文が送られる                                                                       | `flushAllEditors`                                                                                     | `git.test`、`editor-registry.test`                                                                                                          | ○                 |
| #200〜#202       | ダイアログが経路ごとに別物                                                                                   | `showConflictDialog` に統一                                                                           | `conflict-dialog.test`（4 kind）                                                                                                            | ○                 |
| #204/#205        | Push 中スリープで `isPushing` が戻らない／復旧後の判断                                                       | `Promise.race` タイムアウト、push-hang ダイアログ                                                     | `git.test`（解除）、`app-state-startup-preload`（ロック・再入）。60 秒閾値の判定自体は未確認（G12）                                         | ○                 |
| #235             | オフライン→復旧後に衝突ダイアログが繰り返す／二重ダイアログ                                                  | `tryRescueStalePush`、`observeOrphanPush`                                                             | `stale-checker.test`、`git.test`、`git-orphan-diagnostics`                                                                                  | ◎                 |
| #237             | force 更新で別端末の更新が消えうる                                                                           | **方針決定: force 維持**（non-force 化は見送り）                                                      | 決定の結果（先着が ref から外れる、履歴には残る）を固定するテストは無い                                                                     | ×                 |
| #254             | 添付直後の Push が「変更なし」で参照だけ失われる                                                             | 挿入フェーズ待ち                                                                                      | `git.test`、`insert-phase.test`、`media-attach.test`                                                                                        | ○                 |
| #293             | 衝突ダイアログのローカル pushCount が古いまま                                                                | Push 成功時に `metadata.pushCount` 追従                                                               | `git.test`「#293」6 ケース                                                                                                                  | ○                 |
| #297             | rehydrate 中の再切替で notes 混線・ガード早期解除                                                            | 直列化・世代管理                                                                                      | `rehydrate-serialize`（T1〜T12）                                                                                                            | ◎                 |
| #314             | `restoreStateFromUrl` と Pull のデッドロック                                                                 | 先にロック解放してから `onCancel`                                                                     | `git-pull-restore-deadlock`、`archive-load.test`                                                                                            | ○                 |
| #316（open）     | Push 直後の再 Push で pushCount が同じなのに衝突ダイアログ                                                   | 未確定。候補: orphan による兄弟コミット／ref の古い値（12/1 ログに `ref-verify match=false` が 1 件） | `ref-verify.test`（診断のみ）。再現・防止のテストは無い                                                                                     | ×                 |
| #321             | Pull/Push の競合で両方の変更を残したい                                                                       | 3 方向マージ＋全経路共通 `resolveConflict`                                                            | `conflict-merge`・`conflict-resolve`・`conflict-dialog`・`three-way-merge`・`git.test`。ただし全層モックで結合は無し（G14）                 | ○（結合は×）      |
| #326（open）     | Push で時々「Tree 作成に失敗」                                                                               | 422 を同じ内容で 1 回再送、truncated は中止                                                           | `github-push.characterization` の #326 部分。実機の原因は未確定                                                                             | △                 |
| #332（open）A〜F | アーカイブを読めていないのに読めた扱い／tree 404・metadata 500 を成功扱い／欠けた端末の Push／複数タブの記録 | strict loading、`getLocalCompleteness`、アーカイブのキャッシュ読込、基準コミットの記録                | `github-pull-strict`・`github-pull-archive`・`git.test`・`conflict-merge.test`・`cache-commit-sha.dom` ほか多数。実 GitHub での再現は未確認 | ○（実機は未確認） |

**件数**: 拾った競合まわりの不具合は 19 件（行ごとに数えた。#3/#40、#83/#79/#88/#124、#164/#203、#200〜#202、#204/#205 はまとめて 1 件、#332 の A〜F も 1 件）。このうち**再発防止テストが無い（×）は #237・#316 の 2 件**、**直接のテストが薄い（△）のは #3/#40、#83 系、#164/#203、#326 の 4 件**。

### 2.3 デシジョンテーブル（条件 × 結果）

結果の凡例: **A** = 聞かずに自動マージして反映（変わったときはトースト `modal.mergeDone`）／**D** = ダイアログ（3 択。起動時は 2 択）／**X** = 何も変えず中止／**N** = 通知・赤バッジのみ／**=** 競合ではない。「データ損失なし」の列は、その結果でユーザーの未 Push の内容がどの経路でも失われないか（失われうる場合は理由）。表の「既存テスト」は、純関数・モック越しの検証の有無。

#### (a) 内容の食い違い（`mergeWorld`／`mergeText`）

| ID  | ローカル                                    | リモート                                     | 結果                                                    | データ損失なし                | 既存テスト                              |
| --- | ------------------------------------------- | -------------------------------------------- | ------------------------------------------------------- | ----------------------------- | --------------------------------------- |
| C01 | 別ファイルを編集                            | 別ファイルを編集                             | A                                                       | ○                             | ○                                       |
| C02 | 同じファイルの離れた行を編集                | 同じファイルの別の離れた行を編集             | A（diff3）                                              | ○                             | ○                                       |
| C03 | 同じ行（隣接行を含む）を別の内容に編集      | 同じ行を編集                                 | D（content、行を表示）                                  | ○（選ぶまで何も変えない）     | ○                                       |
| C04 | 同じ位置に別々の挿入                        | 同上                                         | D                                                       | ○                             | ○                                       |
| C05 | 双方が同じ変更                              | 同じ変更                                     | A（1 つにまとめる）                                     | ○                             | ○                                       |
| C06 | 本文だけ編集                                | 未変更                                       | A（通知なし）                                           | ○                             | ○                                       |
| C07 | 未変更                                      | 本文を編集                                   | A（取り込み＋トースト）                                 | ○                             | ○                                       |
| C08 | 削除                                        | 同じファイルを編集                           | D（deleteEdit、削除側 = local）                         | ○                             | ○                                       |
| C09 | 編集                                        | 同じファイルを削除                           | D（deleteEdit、削除側 = remote）                        | ○                             | ○                                       |
| C10 | 削除                                        | 未変更                                       | A（削除を採る）                                         | ○（意図した削除）             | ○                                       |
| C11 | 未変更                                      | 削除                                         | A（削除を取り込み＋トースト）                           | ○                             | ○                                       |
| C12 | 双方が削除                                  | 削除                                         | =（競合にしない）                                       | ○                             | ○                                       |
| C13 | 改名                                        | 未変更                                       | A                                                       | ○                             | ○                                       |
| C14 | 改名                                        | 別の名前に改名                               | D（attribute / name）                                   | ○                             | ○                                       |
| C15 | 改名                                        | **同じファイルの本文を編集**                 | A（予想。名前と本文は独立に pick）                      | ○                             | **? 組み合わせの直接テストなし（G15）** |
| C16 | 別ノートへ移動                              | 未変更／別ノートへ移動                       | A／D（attribute / location）                            | ○                             | ○（移動×編集は未確認）                  |
| C17 | バッジ変更                                  | 同じバッジを別の値に変更                     | D（attribute / badge）。片側だけなら A                  | ○                             | ○                                       |
| C18 | `order` だけ変更                            | `order` を別に変更                           | A（**競合にせずリモートを採る**。並べ替えは失われうる） | △（意図したものが失われうる） | ○（現在の挙動が仕様。T13 で固定）       |
| C19 | 新規ファイル                                | 別 ID の同名新規ファイル                     | D（pathCollision）                                      | ○                             | ○                                       |
| C20 | 新規（`TODO: x`）                           | 新規（`TODO- x`）。Push 時のサニタイズで同名 | D（pathCollision）                                      | ○                             | ○（79/80/81 文字の境界は未確認）        |
| C21 | 新規ノートにリーフを追加                    | 同じノートを削除                             | D（structure）                                          | ○                             | ○                                       |
| C22 | 3 階層以上になる移動                        | —                                            | D（structure）                                          | ○                             | ○                                       |
| C23 | Priority バッジを変更                       | 同じバッジを別に変更／未変更                 | D／A                                                    | ○                             | ○                                       |
| C24 | CRLF 混在・巨大書き換え（編集距離 2000 超） | 離れた編集                                   | D になりうる（安全側）                                  | ○                             | ○（境界は未確認、G16）                  |

#### (b) 比較ができない／できても反映できない（`MergeUnavailableReason`、`ApplyMergeResult`）

| ID  | 状況                                                                               | 結果                                                                 | 既存テスト                           |
| --- | ---------------------------------------------------------------------------------- | -------------------------------------------------------------------- | ------------------------------------ |
| U01 | stale 判定が `check_failed`（リモートの状態不明）                                  | D（理由つき）。無人の自動 Push は X                                  | ○                                    |
| U02 | ローカルが Pull 途中（`localIncomplete`）／欠けの記録なし（`completenessUnknown`） | D（理由つき）                                                        | ○                                    |
| U03 | ローカルのノート／リーフが丸ごと空で base にはある（`localEmpty`）                 | D                                                                    | ○                                    |
| U04 | base のコミットが取れない／リモート HEAD の内容が取れない                          | D                                                                    | ○                                    |
| U05 | metadata.json に ID の無いファイル（`untracked`）／壊れている（`metadataInvalid`） | D                                                                    | ○                                    |
| U06 | アーカイブのベースラインが base と別の時点（`archiveOutOfDate`）                   | D                                                                    | ○                                    |
| U07 | tree が大きすぎる／レート制限／通信が 20 秒以内に終わらない／予期しないエラー      | D（理由別）                                                          | ○                                    |
| U08 | 比較後にリモートが進んだ／ローカルが変わった（`changed`）                          | stale 判定からやり直す（上限 3 回）                                  | ○                                    |
| U09 | やり直しが上限（`MERGE_MAX_AUTO_ATTEMPTS` = 3）に到達                              | D（keepsChanging）                                                   | ○（2/3/4 回の境界は T22 で確認する） |
| U10 | 反映前のリモート確認が失敗／IndexedDB の保存が失敗                                 | X（`mergeFailed`、ストア・SHA は不変）。無人は同じ通知を繰り返さない | ○                                    |
| U11 | 反映する本文のリーフを IME 変換中                                                  | 反映しない（保留）                                                   | ○                                    |
| U12 | アーカイブのキャッシュを読めない（リポ切替の保留中など）                           | 比較しない（D または X）                                             | ○                                    |

#### (c) 状況（経路・時間・並行）

| ID  | 状況                                                                                             | 期待する結果                                                                                             | 既存テスト                                     |
| --- | ------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| S01 | リモートが先行・ローカルがクリーン                                                               | 自動 Pull（`shouldAutoPull`）。ダイアログなし                                                            | ○（購読側の結線は G10）                        |
| S02 | リモートが先行・ローカルが dirty・手動 Push                                                      | R1。マージ可能なら A して再 Push、競合なら D                                                             | ○（結合なし）                                  |
| S03 | 同上・自動 Push                                                                                  | R2。A なら無人のまま再 Push。D なら有人化して選択                                                        | ○                                              |
| S04 | ローカルが先行（`up_to_date`）・内容が完全                                                       | 競合なしで Push                                                                                          | ○                                              |
| S05 | ローカルが先行・手動・内容が完全か不明（#332 B）                                                 | R3: D                                                                                                    | ○                                              |
| S06 | **同時 Push（R9）**: A・B が同じ親から Push、force                                               | 後着が勝つ。先着のコミットは履歴に残るが ref から外れる。敗者は次の stale で気づく。現在の挙動を固定する | **×（T31。現在の挙動を固定するテストが無い）** |
| S07 | **Push 直後の GET ref が古い値（#316）**                                                         | 現在の挙動を観測して固定する（ダイアログで押し切っても壊れないこと、親が直前のコミットになること）       | **× （T32/T33）**                              |
| S08 | Push タイムアウト後に orphan が遅れて成功                                                        | 救済で SHA だけ揃え、ダイアログなし。次の Push の親は orphan のコミット                                  | ○（兄弟コミットは結合で未検証、G07）           |
| S09 | Push タイムアウト後に orphan が失敗                                                              | 通常の stale 経路。`pushInFlightAt` は 1 時間で期限切れ                                                  | ○                                              |
| S10 | オフラインで編集 → 復帰。自動 Push                                                               | `check_failed` の間は中止（エラー連発なし）。復帰後は stale 判定 → R1/R2                                 | ○（`handleOnline` は G13）                     |
| S11 | オフラインで編集 → 復帰。手動 Push                                                               | `check_failed` でも続行（R10）。リモートが進んでいれば force で上書き                                    | ○（現在の挙動が仕様。T37 で固定）              |
| S12 | 空リポジトリ（ref 409/404）に初回 Push                                                           | `.gitkeep` を Contents で作成→親なしコミット。stale でない                                               | ○                                              |
| S13 | `lastKnownCommitSha` が null で、リモートは非空（R11）                                           | `up_to_date` 扱い。手動 Push は force で上書きされうる                                                   | **×（G08）**                                   |
| S14 | ダイアログで「Pull first」                                                                       | Pull → 再 Push（手動扱い）。ローカルの変更はリモートで置き換わる                                         | ○（結果の結合なし）                            |
| S15 | ダイアログで「Push」（上書き）                                                                   | 続行。再度 stale を見て二重ダイアログにならないこと                                                      | △（G18）                                       |
| S16 | ダイアログで Cancel／モーダル外クリック                                                          | 何も変えない。Pull 側は `onCancel`、ロックを先に解放（#314）                                             | ○                                              |
| S17 | リポ切替の途中で Push/Pull                                                                       | 予約して idle で実行、別リポのキャッシュを使わない                                                       | ◎                                              |
| S18 | 2 タブ（または PWA とブラウザ）: A が Push 済み、B が dirty                                      | B の stale → R1 でマージ。IndexedDB は共有                                                               | **×（G28）**                                   |
| S19 | 画像・メディア: 本文の参照行は通常のテキストとして A/D。メディア本体は別リポ・ハッシュ名で非衝突 | 競合しない。他端末が消した参照は孤児化                                                                   | △（G22）                                       |

## 3. テスト観点の分類

適用 = このリポで効く／非適用 = 理由あり／要確認 = 実装を読んで挙動を確かめてから適用の可否を決める（挙動を変える提案はしない）。

| 観点                            | 判定                   | 内容・理由                                                                                                                                                                                                                                                                                             |
| ------------------------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------- |
| 正常系                          | 適用                   | Pull→編集→Push→別端末 Pull の往復。C01〜C07、S04                                                                                                                                                                                                                                                       |
| 異常系                          | 適用                   | U01〜U12、各 E コード、認証・権限・存在しないリポ/ブランチ                                                                                                                                                                                                                                             |
| 同値分割                        | 適用                   | 編集の種類（追加・編集・削除・改名・移動・バッジ・順序）× 片側/双方 × 本文/構造。C 表がその分割                                                                                                                                                                                                        |
| 境界値（境界-1/境界/境界+1）    | 適用                   | 30 秒タイムアウト（29/30/31）、`PUSH_HANG_THRESHOLD_MS` 60 秒、`PUSH_IN_FLIGHT_EXPIRY_MS` 1 時間、`MERGE_MAX_AUTO_ATTEMPTS` 3、名前 80 文字、`MAX_EDIT_DISTANCE` 2000、自動 Push 間隔 15 秒〜10 分、`MEDIA_INSERT` 10/60 秒。既存は EXPIRY・30 秒・60 秒 stale で境界あり。その他は G16・T48・T49・T65 |
| 空・未設定                      | 適用                   | 空リポジトリ、`lastKnownCommitSha` null、トークン未設定、ノート 0 件、metadata.json 無し                                                                                                                                                                                                               |
| 条件の組み合わせ                | 適用                   | 改名＋編集、移動＋編集、アーカイブ＋home、無人＋check_failed など。**直交する軸が多いのでペアワイズで足りる**（全組み合わせは爆発する）                                                                                                                                                                |
| 状態遷移                        | 適用                   | local-completeness（complete/incomplete/unknown）、`isPushing`・`isPushingBackground`・`isPulling`・`isResolvingConflict` のロック、`pushInFlightAt`、`pushHangRecovered`                                                                                                                              |
| API 失敗・通信失敗              | 適用                   | 各 HTTP 状態（401/403/404/409/422/429/5xx）、タイムアウト、途中で切れる、不正 JSON                                                                                                                                                                                                                     |
| 二重送信・再実行                | 適用                   | Push/Pull 連打、Ctrl+S 連打、自動と手動の同時、ダイアログ後の再 Push（G06・G18）                                                                                                                                                                                                                       |
| 並行・race                      | 適用                   | 同時 Push（S06）、ref の遅延（S07）、orphan（S08）、2 タブ（S18）、リポ切替（S17）、メディアの同時アップロードと履歴畳み込み                                                                                                                                                                           |
| 文字種・i18n                    | 適用                   | 日本語・絵文字・結合文字・サロゲートペア（80 文字切り）、CRLF、禁止文字 `\/:\*?"<>                                                                                                                                                                                                                     | #`、文言の同期先名差し替え、en/ja |
| 過去に壊れやすい事故パターン    | 適用                   | 2.2 の表。特に「ロック解放漏れ」「ダイアログの二重表示」「SHA のドリフト」「キャッシュと基準コミットのずれ」                                                                                                                                                                                           |
| セキュリティ（トークンの混入）  | 適用（既存で守られる） | `safety.integration` がログへの秘匿値の混入を検証。新規は同期先ごとに同じ検証を回す                                                                                                                                                                                                                    |
| 性能・大規模                    | 要確認                 | `truncated` の閾値（GitHub は 100,000 件か 7MB 超）に近い実リポは作れない。偽リモートでのみ検証。実時間の性能テストは非適用（CI で不安定）                                                                                                                                                             |
| アクセシビリティ・見た目        | 非適用                 | この文書は同期の回帰が対象。見た目は DESIGN.md と画面確認の領分                                                                                                                                                                                                                                        |
| 互換（旧形式・移行）            | 要確認                 | `offline-migration`・`storage-shared-db-migration` は既存で守る。GitLab 対応で保存形式が変わるなら追加                                                                                                                                                                                                 |
| 実機（PWA・モバイルのスリープ） | 要確認                 | スリープ復帰・Push 中断は fetch の pending でしか再現できない。偽リモートで「応答を返さない」を作れば決定的に再現できるが、OS のスリープ自体は手動                                                                                                                                                     |

## 4. 作るべきテスト一覧（1 テスト 1 観点）

**全テストの位置づけ（kako-jun 決定）**: GitHub で動いている現在の挙動が仕様。したがって T01 以降はすべて、現在の挙動をそのまま固定する**特性化テスト**として書く（挙動を変える提案はしない）。偽リモートのテストはまず GitHub 形式で固定し、GitLab 形式でも同じ結果になることは後で確かめる。

**層**: `F` = 偽リモート上の自動テスト（`npm test`、実ネットワーク無し、両プロバイダ形式で流す）／`U` = 純関数・モック越しの単体（既存流儀）／`C` = 実機の契約テスト（GitHub・GitLab の専用ブランチ、環境変数で token を渡す）／`M` = 手動の実機確認。
**優先度**: P0 = 競合とデータ損失の防止／P1 = 同期の中核／P2 = 周辺・保険。

### 4.1 競合（P0）

| ID  | 層  | 優先度 | 観点（検証すること）                                                                                                                                | 対応          |
| --- | --- | ------ | --------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- |
| T01 | F   | P0     | 別ファイルを双方が編集 → 自動マージ。Push 後のリモート tree に双方の変更、親はリモート HEAD、トースト 1 回                                          | C01、S02      |
| T02 | F   | P0     | 同じファイルの離れた行を双方が編集 → 自動マージ（本文に双方が残る）                                                                                 | C02           |
| T03 | F   | P0     | 同じ行の編集 → ダイアログ。ストア・リモート・IndexedDB が選択前に不変                                                                               | C03           |
| T04 | F   | P0     | ローカル削除×リモート編集 → deleteEdit。「Pull」を選ぶと編集が戻り、「Push」を選ぶと削除が通る（履歴に残る）                                        | C08           |
| T05 | F   | P0     | リモート削除×ローカル編集 → deleteEdit。同上                                                                                                        | C09           |
| T06 | F   | P0     | ローカル削除のみ → 削除がリモートに反映される                                                                                                       | C10           |
| T07 | F   | P0     | リモート削除のみ → 取り込み＋トースト、ローカルの別編集は残る                                                                                       | C11           |
| T08 | F   | P0     | 同一リーフで改名（片側）＋本文編集（他方）→ 両方残る                                                                                                | C15（G15）    |
| T09 | F   | P0     | 同一リーフで移動（片側）＋本文編集（他方）→ 両方残る                                                                                                | C16（G15）    |
| T10 | F   | P0     | 双方が別の名前に改名 → attribute / name、どちらも失われない                                                                                         | C14           |
| T11 | F   | P0     | 別ノートへの移動が双方で食い違う → attribute / location                                                                                             | C16           |
| T12 | F   | P0     | 別 ID の同名新規ファイル → pathCollision。サニタイズ後の同名（`TODO: x` と `TODO- x`）も同様                                                        | C19・C20      |
| T13 | F   | P0     | `order` だけが食い違う → リモート順で自動マージ。本文が失われない。（現在の挙動を固定）                                                             | C18（G17）    |
| T14 | F   | P0     | Priority バッジが双方で別 → 競合、片側のみ → 採用                                                                                                   | C23           |
| T15 | F   | P0     | 未 Push のアーカイブ移動×リモートの home 編集 → 両立、アーカイブの内容が消えない                                                                    | #332 D        |
| T16 | F   | P0     | アーカイブ使用端末で、他端末が追加したアーカイブの内容が Push で巻き戻らない                                                                        | #332 D（G20） |
| T17 | F   | P0     | アーカイブ未使用端末の Push は、リモートのアーカイブを残す                                                                                          | G20           |
| T18 | F   | P0     | metadata.json の ID 欠落（untracked）→ 判定不能のダイアログ                                                                                         | U05           |
| T19 | F   | P0     | metadata.json が壊れている → metadataInvalid。Pull 側は既定値で成功にしない                                                                         | U05、#332     |
| T20 | F   | P0     | 比較の途中でリモートが進む → changed → やり直して反映（リモートの状態遷移を実際に起こす）                                                           | U08           |
| T21 | F   | P0     | 反映前の HEAD 確認が失敗（5xx・タイムアウト）→ mergeFailed、ストアも Push も不変                                                                    | U10           |
| T22 | F   | P0     | 変化し続けるリモート → 試行 2/3/4 回目の境界で keepsChanging のダイアログに戻る                                                                     | U09           |
| T23 | F   | P0     | マージ後の Push 成功で、リモート tree＝マージ結果、親＝比較時のリモート HEAD、pushCount が +1                                                       | S02           |
| T24 | F   | P0     | 「Pull first」→ Pull → 再 Push の結果がリモートと一致する                                                                                           | S14           |
| T25 | F   | P0     | 「Push」（上書き）を選ぶと、同じダイアログが 2 回出ない。先行コミットは履歴に残る                                                                   | S15（G18）    |
| T26 | F   | P0     | pull-dirty でマージ → Pull 完了扱い。Push は走らず、ローカルの変更は dirty のまま                                                                   | R4            |
| T27 | F   | P0     | pull-dirty で「Pull」を選ぶ → ローカルの変更が破棄される範囲と、バックアップが残るかを固定する                                                      | R4            |
| T28 | F   | P0     | startup-dirty: dirty キャッシュで起動 → マージ／競合時は 2 択／Cancel でローカル保持。URL 復元                                                      | R5            |
| T29 | F   | P0     | push-hang: 応答を返さない Push のあと、実は成功していた → 救済でダイアログなし                                                                      | R6、S08       |
| T30 | F   | P0     | push-hang: 実は失敗＋リモート先行 → 比較 → merged なら無人で再 Push                                                                                 | R6            |
| T31 | F   | P0     | **同時 Push（R9）**: 同じ親から 2 端末が Push → 後着が勝ち、先着のコミットは履歴に残り、敗者は次の stale でマージして回収できる                     | S06           |
| T32 | F   | P0     | **ref の遅延（#316）**: PATCH 直後の GET が古い値を N 回返す → 次の Push が兄弟コミットを作らない／stale 誤検出時にダイアログで押し切っても壊れない | S07           |
| T33 | F   | P0     | ref の遅延中に連続 Push（Ctrl+S 連打）→ 各 Push の親が直前のコミット                                                                                | S07           |
| T34 | F   | P0     | orphan: 30 秒超の応答遅延のあと成功 → SHA が追従、次の Push の親＝orphan のコミット                                                                 | S08           |
| T35 | F   | P0     | orphan が残ったまま次の自動 Push → 兄弟コミットを作らない（#346）                                                                                   | S08           |
| T36 | F   | P0     | オフライン編集→復帰: 自動 Push は `check_failed` の間は中止、復帰後は stale 判定→R1/R2                                                              | S10           |
| T37 | F   | P0     | オフライン編集→復帰: 手動 Push は続行し、リモートが進んでいれば上書きされる。（現在の挙動を固定）                                                   | S11（R10）    |
| T38 | F   | P0     | `lastKnownCommitSha` null×リモート非空 → `up_to_date`。手動 Push の結果（上書き）を固定                                                             | S13（R11）    |
| T39 | F   | P0     | 2 タブ: A が Push → B（dirty）が stale を検知しマージ。IndexedDB 共有（`fake-indexeddb`、BroadcastChannel）                                         | S18（G28）    |
| T40 | F   | P0     | tree が truncated・大規模 → tooLarge、何も書かない                                                                                                  | U07           |
| T41 | F   | P0     | レート制限（403 残量 0／429）を各段階（stale・比較・Push）で → 理由つきで中止し、解除後に成功                                                       | U07           |
| T42 | F   | P0     | IndexedDB 保存失敗中のマージ → failed(save)、ストア・SHA・ベースライン不変                                                                          | U10           |
| T43 | F   | P0     | IME 変換中のリーフにマージ結果を反映しない                                                                                                          | U11           |
| T44 | F   | P0     | `merged` の後続の経路間差（手動は手動のまま再 Push／push-hang は無人／Pull は Push しない）を 1 表で固定                                            | 2.1           |
| T45 | U   | P0     | `checkStaleStatus` の真理値表: lastKnown null/一致/不一致 × 成功/空リポ/認証/通信/設定エラー（全 12 組）                                            | G08           |
| T46 | U   | P0     | `mergeWorld` の組み合わせ（ペアワイズ）: 改名・移動・バッジ・順序・本文・削除 × 片側/双方                                                           | G15           |
| T47 | U   | P0     | `mergeText` の境界: 0/1/2 行、末尾改行、CRLF、同一変更、編集距離 1999/2000/2001、絵文字・結合文字                                                   | G16           |
| T48 | U   | P0     | 名前サニタイズの境界: 79/80/81 文字、サロゲートペアの切断位置、禁止文字、全角空白                                                                   | C20           |
| T49 | U   | P0     | `applyConflictMerge` の `changed` の 2 方向（remote/local）と、Priority バッジ・IME・保存割り込みの 3 つの保護の組み合わせ                          | U08           |

### 4.2 同期の中核・状態（P1）

| ID  | 層  | 優先度 | 観点                                                                                                        | 対応     |
| --- | --- | ------ | ----------------------------------------------------------------------------------------------------------- | -------- |
| T50 | F   | P1     | Pull の往復: 日本語・絵文字のファイル名・本文が Push→別端末 Pull で一致                                     | F01      |
| T51 | F   | P1     | Pull 増分: 変更したリーフだけを取得する（blob SHA キャッシュ）。取得回数を数える                            | F01      |
| T52 | F   | P1     | Pull の一部失敗（1 リーフ取得失敗）→ ローカルのキャッシュは保持される（strict）                             | F02      |
| T53 | F   | P1     | Pull 中にローカル編集 → マージまたは保持。編集が失われない                                                  | F03      |
| T54 | F   | P1     | Push の差分のみ送信: 変更なし／改名のみ／順序のみ／本文のみ                                                 | F04      |
| T55 | F   | P1     | Push の原子性: tree 作成後・commit 後に失敗 → ref 不変、ローカル dirty 維持、再試行で成功                   | F04・F05 |
| T56 | F   | P1     | ref 更新が 409/422 で失敗 → ローカルの未 Push が残り、再 Push で成功                                        | G04      |
| T57 | F   | P1     | tree POST 422 の再送（同内容 1 回）、30 秒境界（29/30/31）                                                  | F05      |
| T58 | F   | P1     | 空リポジトリ: 初回 Push、ref 404/409 の差、Pull の空成功                                                    | S12      |
| T59 | F   | P1     | Push/Pull 連打・自動と手動の同時発火 → 実行は 1 本、ロックは必ず解放                                        | G01・G06 |
| T60 | F   | P1     | リポ切替中の Push/Pull → 予約して idle で 1 回、別リポのキャッシュを使わない                                | S17      |
| T61 | F   | P1     | メディア: 別リポの lazy 作成、pending キュー、online での再送、同じ画像の重複                               | F21      |
| T62 | F   | P1     | メディア: 履歴の畳み込み中に別端末が画像を追加 → 追加分が消えない／消える条件を固定                         | G23      |
| T63 | F   | P1     | メディア: 本文が参照する画像を別端末が削除 → 孤児化の扱い                                                   | G22      |
| T64 | U   | P1     | `dirty-tracking` を直接検証: ベースライン更新、順序のみ変更、IME 保留、Priority バッジ                      | G25      |
| T65 | U   | P1     | `local-completeness` の状態遷移表（complete/incomplete/unknown × Pull 開始・成功・失敗・Push 成功・他タブ） | G26      |
| T66 | U   | P1     | `handleOnline`: 連続発火のデバウンス、`isPullCompleted` 前は動かない、`check_failed` でリトライ             | G13      |
| T67 | U   | P1     | ハング検出の境界: inFlight 経過 59/60/61 秒で `pushHangRecovered`                                           | G12      |
| T68 | U   | P1     | ダイアログ 3 選択 × 4 kind（12 組）の戻り値と後続処理（Pull/Push/Cancel）                                   | F16      |
| T69 | U   | P1     | `shouldAutoPull` が立ってから Pull が 1 回だけ走る結線                                                      | G10      |
| T70 | U   | P1     | 認証・権限・存在しないリポ/ブランチ × Pull/Push/stale の入口（9 組）でエラーコードと通知                    | G27      |

### 4.3 実機の契約テスト（P1。GitHub・GitLab の両方に同じシナリオ）

| ID  | 層  | 優先度 | 観点                                                                                   | 備考                                                                                                                                       |
| --- | --- | ------ | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| T71 | C   | P1     | Pull→編集→Push→別端末で Pull（往復一致）                                               | 既存 e2e を引数化して両方に                                                                                                                |
| T72 | C   | P1     | 競合: 別ファイル／同じ行／削除×編集（3 シナリオ）                                      | 2 端末分の状態を 1 プロセスで作る                                                                                                          |
| T73 | C   | P1     | アーカイブ移動→別端末で Pull→アーカイブを開く                                          |                                                                                                                                            |
| T74 | C   | P1     | 画像添付→別端末で表示→削除→履歴の畳み込み                                              | 別リポの作成権限が要る                                                                                                                     |
| T75 | C   | P1     | 空リポジトリの初期化                                                                   | **リポの作り直しが要る。毎回は重い**。作成・削除の権限を持つテスト専用アカウントがあれば毎回、無ければ偽リモートのみ（パリティ表で決める） |
| T76 | C   | P1     | 認証失敗（失効トークン）・存在しないリポ → エラーコード                                |                                                                                                                                            |
| T77 | C   | P1     | PATCH 直後の GET ref を N 回読み、古い値が返る頻度を観測してログに出す（失敗にしない） | #316 の手がかり。実機でしか見えない                                                                                                        |

### 4.4 周辺・保険（P2）

| ID  | 層  | 優先度 | 観点                                                                                            | 対応     |
| --- | --- | ------ | ----------------------------------------------------------------------------------------------- | -------- |
| T78 | U   | P2     | `exportNotesAsZip`・`downloadLeafAsMarkdown` の出力（構造・文字化け）                           | G30      |
| T79 | U   | P2     | 同期先名を差し込む文言のキー整合（en/ja）と、「GitHub」固定の文言が残っていないこと             | G32      |
| T80 | U   | P2     | `HostingProvider` の GitLab 実装の URL・ヘッダ・ページネーション（実装後）                      | G31      |
| T81 | M   | P2     | PWA とブラウザの 2 コンテキストで同時に開いて編集・Push（画面の赤バッジ・ダイアログ・トースト） | G28・G33 |
| T82 | M   | P2     | モバイル実機: Push 中のスリープ→復帰、機内モード→復帰                                           | G12・G13 |
| T83 | M   | P2     | 競合ダイアログの 3 択・文言が GitHub／GitLab それぞれの名前で表示される                         | G32      |

**総数と内訳**: 全 117 件（T01〜T117）。T01〜T83 は 1〜4.4 章、T84〜T117 は 4.5 節（アーカイブ・Push 時の読み込み・メディア・設定画面）。

|              | P0（競合・データ損失） | P1（同期の中核） | P2（周辺） | 計  |
| ------------ | ---------------------- | ---------------- | ---------- | --- |
| F 偽リモート | 57                     | 23               | 0          | 80  |
| U 単体       | 5                      | 14               | 5          | 24  |
| C 実機の契約 | 0                      | 10               | 0          | 10  |
| M 手動       | 0                      | 0                | 3          | 3   |
| 計           | 62                     | 47               | 8          | 117 |

（数は `| T.. |` 行を awk で数えた値。表を足したら数え直す。）

### 4.5 アーカイブ・Push 時の読み込み・メディア・設定画面（7〜10 章から）

| ID   | 層  | 優先度 | 観点（現在の挙動を固定する）                                                                                                                                                  | 対応        |
| ---- | --- | ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| T84  | F   | P0     | A0（未使用・キャッシュ空）の Push: リモートのアーカイブの全ファイルが新 tree に残る                                                                                           | A0、G44     |
| T85  | F   | P0     | A1（未ロード・キャッシュあり）の Push: キャッシュをメモリへ読み（通信なし）、その内容を送る。他端末が足したアーカイブはこの Push では取り込まれない                           | A1、D2      |
| T86  | F   | P0     | A1 で他端末がアーカイブを変更し、自端末は home を編集 → Push の競合でアーカイブも含めてマージされる                                                                           | A1、R1      |
| T87  | F   | P0     | A0 でアーカイブを開く: 最後に同期したコミットで `pullArchive`（最新 HEAD ではない）。キャッシュにも保存                                                                       | A0、D1      |
| T88  | F   | P0     | A1 でアーカイブを開く: 通信しない。リモートが進んでいてもキャッシュの内容を出す                                                                                               | A1、D1      |
| T89  | F   | P0     | 通常 Pull: A1 は IndexedDB のアーカイブが新コミットに更新され、A0 はアーカイブを取得しない（取得回数を数える）                                                                | D3          |
| T90  | F   | P0     | A0 で未ロードのままノートをアーカイブへ移動 → `pullArchive`（最後に同期したコミット）→ 移動 → Push → リモート tree に結果                                                     | G44         |
| T91  | F   | P0     | A1 で移動: 通信せずキャッシュを使う。移動結果が Push で届く                                                                                                                   | G44         |
| T92  | F   | P0     | 移動時にアーカイブを読めない → 移動は中止、ストア・キャッシュ不変、失敗を通知                                                                                                 | G44         |
| T93  | F   | P0     | アーカイブ内の編集・削除 → Push → リモートのアーカイブのパスだけが変わり、home は不変                                                                                         | G47         |
| T94  | F   | P0     | A4（アーカイブに未 Push の変更）で pull-dirty → マージまたはダイアログ。アーカイブの変更が失われない                                                                          | A4、R4      |
| T95  | U   | P1     | アーカイブの状態遷移表（A0〜A6 × 開く・編集・移動・Push 成功・Pull 成功・リポ切替・再起動・失敗）を表駆動で固定                                                               | G45         |
| T96  | F   | P1     | 空のアーカイブを開いた端末（キャッシュ空＝A0 扱い）で、他端末がアーカイブを足した後の Pull は取り込まず、開き直すと最後に同期したコミットで読む                               | G46         |
| T97  | U   | P1     | `handleAgasteerImport`（アーカイブ付き）: ロード済みになり dirty になる。再起動後の見え方                                                                                     | G48         |
| T98  | F   | P1     | `blocked`（リポ切替の保留中）の扱いを、手動 Push・自動 Push・比較・Pull・移動の 5 経路で固定（通知の有無・文言）                                                              | D2 の経路差 |
| T99  | F   | P0     | Push 前のアーカイブ読み込み（`loadArchiveCacheIntoMemory`）を、手動 Push・自動 Push・ハング復旧の 3 経路で同じシナリオに流し、結果が一致する                                  | 8 章、G49   |
| T100 | F   | P0     | 起動時（startup-dirty）: アーカイブのキャッシュを読んで比較に含める                                                                                                           | 8 章        |
| T101 | F   | P1     | ダイアログで「Push」を選んだ後に同じダイアログが再び出るかを、pull-dirty・push-hang・stale-push の 3 経路で**現在の回数を記録して固定**する（疑い Q1）                        | G18、Q1     |
| T102 | F   | P1     | `loadArchiveForMove` の最中に予約 Pull が走ったときの移動結果を**現在の挙動で固定**する（疑い Q2）                                                                            | Q2          |
| T103 | U   | P1     | `goSettings` は設定画面を出すだけで、Push も Pull も呼ばない                                                                                                                  | G50         |
| T104 | U   | P1     | `handleCloseSettings` の Pull 条件表: 変更なし・テーマのみ → Pull なし／リポ変更・トークン変更・インポート → Pull／設定が無効 → リセット／Pull 失敗 → リセット／同期中 → 予約 | G51         |
| T105 | F   | P1     | メディアの往復: アップロード → ライブラリ → 削除 → リモートが常に 1 コミット                                                                                                  | M01〜M07    |
| T106 | F   | P1     | pending: オフラインで積み、online で再送。リポ切替後も宛先は `item.url` のリポ                                                                                                | M02、G35    |
| T107 | F   | P1     | 同一リポへの並行 PUT が 409 → pending に残り、再送で回収される                                                                                                                | M02         |
| T108 | F   | P1     | 履歴の畳み込み: HEAD が動いていたらスキップし、自ファイルの存在を確認してから dequeue（偽リモートで実状態遷移を作る）                                                         | M07、G40    |
| T109 | F   | P1     | 削除時に sha が古い（409）→ `fetch_failed`、キャッシュは evict しない                                                                                                         | M04、G37    |
| T110 | U   | P1     | アーカイブ内の本文の画像参照が、プレビューで解決される。未ロードでは孤児判定が保留される                                                                                      | M06、G39    |
| T111 | U   | P1     | リポ名・owner が変わった後の既存参照 URL の扱い（現在の挙動）                                                                                                                 | M05、G38    |
| T112 | U   | P1     | オフラインで未キャッシュの画像を開いたときの表示（現在の挙動）                                                                                                                | M03、G36    |
| T113 | U   | P2     | 100MB の境界（境界-1/境界/境界+1）と、PUT タイムアウト計算の境界                                                                                                              | M01、G34    |
| T114 | U   | P2     | メディアは Pull/Push の tree に含まれない（別リポ）ことの固定                                                                                                                 | M11、G42    |
| T115 | C   | P1     | 実機: 1MB 超・上限付近の PUT が通るかを観測してログに出す（失敗にしない）                                                                                                     | M01、G34    |
| T116 | C   | P1     | 実機: メディアリポの作成権限が無いトークンでの `ensureMediaRepo` の結果                                                                                                       | M08、G41    |
| T117 | C   | P1     | 実機: メディアの履歴の畳み込み（親なしコミット＋ref 更新）が GitHub・GitLab で同じ結果になる                                                                                  | M07、G43    |

## 5. 偽のリモート（ステップ2）の設計案

**位置づけ**: 偽リモートのテストは、まず GitHub 形式で現在の挙動を固定する。GitLab 形式でも同じ結果になることは、固定した後で同じシナリオを流して確かめる（GitHub との体感差を出さないことが最優先）。

**目的**: 実ネットワーク無しで、競合・並行 Push・ref の遅延・応答の遅延を**決定的に**再現し、同じシナリオを GitHub 形式と GitLab 形式の両方の応答で流す。

### 5.1 構成（2 層に分ける）

1. **モデル層 `FakeRemote`（形式に依存しない）**: ブランチ → コミット → tree → blob（SHA 付き）、コミットは親を持つ有向グラフ。ファイルの集合から tree の SHA を決定的に計算する。操作は「ref を読む」「コミットを作る」「ref を動かす（force／非 force）」「tree を読む（再帰・ページ）」「blob を読む」「ファイルを作る（Contents）」「リポジトリを作る／消す」。
2. **ワイヤ層（形式ごとのアダプタ）**: `fetch` を差し替え、URL と method を見て上のモデル操作に翻訳し、その形式の応答 JSON に直す。
   - `GitHubWire`: `/repos/{repo}`、`/git/ref/heads/{b}`・`PATCH /git/refs/heads/{b}`、`/git/commits`、`/git/trees`（`recursive`、`truncated`）、`/git/blobs/{sha}`（Base64）、`/contents/{path}`（`.gitkeep` 初期化、raw Accept）。空リポは ref が 409／404、レート制限は `x-ratelimit-remaining: 0` の 403。
   - `GitLabWire`（第2段階で `HostingProvider` が GitLab を話せるようになってから）: `repository/commits`（actions で複数ファイルを 1 コミット）、`repository/tree`（ページネーション、`truncated` 無し）、`repository/files`、`repository/branches`。ref 更新が無い代わりにコミットが直接ブランチを進める点を、モデル層の「コミット作成と同時に ref が動く」操作に写す。
   - 現状の `HostingProvider` はリクエストの組み立てだけで応答の形は GitHub のまま（`types.ts` の注記）。**第2段階で応答の正規化を入れるまで、アダプタは GitHub 形式だけ先に作れる。** モデル層を先に作れば、GitLab 形式は後から足すだけで既存のシナリオを再利用できる。

### 5.2 時間と並行の制御

- 既存の `fetch-mock.ts`（URL＋method のキュー、`gate`・`delay` あり）の考え方を引き継ぐ。ただし**キューではなく状態**で応答する（同じ URL でも直前の操作で答えが変わる）。
- 時間は `vi.useFakeTimers()` と仮想クロックで進める。応答の遅延は `delay` でなく**明示のゲート**（`remote.hold('PATCH ref')` で止め、`remote.release()` で解放）にして、2 端末の Push を決定的にインターリーブする（同時 Push の再現、30 秒超の orphan、比較中にリモートが進む）。
- 故障注入: `failNext(op, status)`、`failAlways(op)`、`dropResponse(op)`（リクエストは反映し、応答は返さない＝orphan の再現）、`refReadLag(n)`（ref の更新後、次の n 回の GET ref は更新前の SHA を返す＝#316）、`rateLimit(op)`。
- 端末は `Device` で表す: 独立した IndexedDB（`fake-indexeddb` のインスタンス）、ストア、`lastKnownCommitSha` を持ち、同じ `FakeRemote` に繋ぐ。2 タブは「同じ IndexedDB を共有する 2 つの `Device` 文脈」で表す。

### 5.3 既存テストとの関係・注意

- 既存の `vi.mock('../stores')` 系の単体テストは残す（層別の守りは厚い）。偽リモートのテストは、**実物のストア・実物の `resolveConflict` を通す**ので、`app-state`・ストアのモジュール読み込み（`localStorage` のスタブ、`svelte` の `tick`）は e2e と同じ流儀で整える。
- 検証は常に 3 点: ①リモートの最終 tree、②ローカルの最終状態、③通知（ダイアログ・トースト）の種類と回数。「データ損失なし」の判定は、全シナリオの共通アサーション（各側の編集が、どちらかに残るか履歴から回収できる）にまとめる。
- 偽リモートの正しさ自体を守る: 実リモートと同じ応答になるかは、T71〜T77 の契約テストで同じシナリオを実機にも流して突き合わせる（偽と実機の食い違いが出たら偽を直す）。

## 6. 次の手順

1. この文書へのレビュー。**GitHub で動いている現在の挙動が仕様**（kako-jun 決定）なので、仕様の決め直しは無い。T13・T27・T32・T37・T38 も含め、全テストは現在の挙動を固定する特性化テストとして書く。
2. ステップ2: 偽リモート（`FakeRemote` ＋ `GitHubWire`）を実装し、既存の push→pull 往復を載せて偽と実機の一致を確かめる。
3. ステップ3: P0 を T01 から順に、1 テスト 1 コミット（テスト先行）で追加する。穴が見つかった修正は別コミット。

## 7. アーカイブ（状態・遷移・説明と実装の差）

**方針（kako-jun 決定）**: GitHub で動いている現在の挙動が仕様。説明と実装がずれていたら、文書の側を実装に合わせる。ここでは差を「食い違い」として記録するだけで、コードは変えない。

### 7.1 状態の一覧（コードに実在するもの）

状態はフラグの組み合わせで決まる。`isArchiveLoaded`（メモリに載っているか、`core-state.svelte.ts`）、`appState.isArchiveLoading`（読み込み中のロック）、端末のキャッシュ（リポごとの IndexedDB。`archive-cache.ts` の `hasArchiveCacheContent`）、アーカイブの dirty（`dirty-tracking.ts`）、`appState.pendingRehydrateRepo`（リポ切替の保留）。

| 状態                        | メモリ                                  | キャッシュ | 備考                                                                                 |
| --------------------------- | --------------------------------------- | ---------- | ------------------------------------------------------------------------------------ |
| A0 未使用                   | 未ロード                                | 空         | 一度も開いていない、または空のアーカイブを開いた端末                                 |
| A1 未ロード・キャッシュあり | 未ロード                                | あり       | 開いたことがある端末の再起動後・リポ切替後（rehydrate はアーカイブをロードしない）   |
| A2 ロード中                 | 読み込み中（`isArchiveLoading` が立つ） | —          | 他の同期は待つ。再入は同じ Promise を返す（#314）                                    |
| A3 ロード済み・クリーン     | あり                                    | あり       | ベースラインは `exact`（読んだ内容そのもの）かキャッシュ由来（`exact` でない）       |
| A4 ロード済み・変更あり     | あり                                    | あり       | アーカイブ内の編集・削除・アーカイブへの移動の後。キャッシュには未 Push の編集が入る |
| A5 ブロック                 | 読まない                                | 読まない   | `pendingRehydrateRepo` が立つ間。`readArchiveCache` は null を返し、結果は `blocked` |
| A6 読み込み失敗             | 未ロードのまま                          | 変えない   | トーストで知らせる。キャッシュへ黙って戻らない（#332 D）                             |

### 7.2 遷移表

| きっかけ                                           | 遷移                                                                                                                                              | 実装の根拠                                          |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| アーカイブへ切替（ブレッドクラム）・URL からの復元 | A0/A1 → A2 → A3。キャッシュがあれば通信せず読む。無ければ最後に同期したコミット（`lastKnownCommitSha`）で `pullArchive`。失敗は A6                | `archive-load.svelte.ts` の `loadArchiveIntoStores` |
| `lastKnownCommitSha` が無い                        | 同期が完了済みなら空のアーカイブとして A3（通信しない）。未完了なら失敗（A6）                                                                     | 同上                                                |
| アーカイブ内の編集・削除・移動                     | A3 → A4                                                                                                                                           | `crud.ts`、`move.ts`                                |
| Push（アーカイブが A1 でキャッシュが空でない）     | A1 → A3/A4（UI を開かなくても、キャッシュをメモリへ読む）                                                                                         | `git-push.ts` 手順 5b、`loadArchiveCacheIntoMemory` |
| Push 成功                                          | A4 → A3（`setLastPushedSnapshot` でベースラインを更新）                                                                                           | `git-push.ts`                                       |
| 通常 Pull                                          | アーカイブを使っている端末（A1・A3・A4）はアーカイブも同じコミットから読み直す。A3/A4 ならメモリも差し替え、A1 は IndexedDB だけ。A0 は取得しない | `git-pull.ts`（`archiveInUse`）                     |
| 競合の比較（`analyzeConflictMerge`）               | A1 → A3/A4（キャッシュを読む）                                                                                                                    | `conflict-merge.ts`                                 |
| リポ切替                                           | 全状態 → A0/A1（新リポのキャッシュで判定）。保留中は A5                                                                                           | `repo-switch-reset.ts`、`rehydrate.svelte.ts`       |
| 再起動                                             | メモリは消えるので A1（キャッシュあり）か A0。URL がアーカイブなら開く                                                                            | `rehydrate`、`restoreStateFromUrl`                  |
| ノート・リーフをアーカイブへ移動（未ロード）       | A0/A1 → A2 → A3/A4（移動の前に `loadArchiveForMove`。キャッシュ、無ければ最後に同期したコミット）。読めなければ移動を中止                         | `move.ts`                                           |
| アーカイブ付きインポート                           | 任意 → A3（変更あり扱い）                                                                                                                         | `io.ts` `handleAgasteerImport`                      |

### 7.3 状態ごとの Pull・Push・競合・移動・削除・再起動

| 状態 | Pull                                                                 | Push                                                                                             | 競合                                                                            | 移動                                           | 削除                        | 再起動                                                                     |
| ---- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------- | ---------------------------------------------- | --------------------------- | -------------------------------------------------------------------------- |
| A0   | アーカイブは取得しない（Home のみ）                                  | リモートのアーカイブは送らず、既存の tree をそのまま残す                                         | 比較は Home のみ                                                                | 移動前に最後に同期したコミットで `pullArchive` | UI から到達しない（未確認） | A0 のまま                                                                  |
| A1   | IndexedDB のアーカイブを新コミットの内容に更新（メモリには載せない） | キャッシュをメモリに読み、その内容を送る（通信なし。リモートの最新のアーカイブは取りに行かない） | キャッシュを読んで、アーカイブも含めて 3 方向マージ                             | キャッシュを使う（通信なし）                   | UI から到達しない（未確認） | A1 のまま                                                                  |
| A2   | 待つ（排他）                                                         | 待つ（排他）                                                                                     | 待つ                                                                            | 禁止（`isArchiveLoading`）                     | —                           | —                                                                          |
| A3   | メモリも新コミットの内容に差し替え                                   | アーカイブも送る（変更が無ければ tree は同じ）                                                   | 含める。ベースラインが `exact` なら base と一致を確かめる（`archiveOutOfDate`） | 通常どおり                                     | アーカイブ内を削除すると A4 | A1 になり、開くとキャッシュから出る                                        |
| A4   | dirty として pull-dirty の経路（比較→マージまたはダイアログ）        | アーカイブも送る。成功で A3                                                                      | 含める。ベースラインはキャッシュ由来（`exact` でない）なので一致確認は省く      | 通常どおり                                     | 通常どおり                  | 未 Push の変更は dirty キャッシュとして残り、起動時の startup-dirty を通る |
| A5   | 取りやめてトースト（`pullBlockedRepoSwitch`）                        | 何も送らずに中止（手動のみトースト）                                                             | 比較しない（判定不能）                                                          | 読めず中止                                     | —                           | —                                                                          |
| A6   | 影響なし                                                             | 影響なし（未ロード扱い）                                                                         | 影響なし                                                                        | 読めず中止                                     | —                           | —                                                                          |

### 7.4 kako-jun の説明と実装の食い違い（文書を実装に合わせる）

kako-jun の説明（Issue #360 のコメント）: 「アーカイブは一度でも開くまで Pull しない。開いたら Pull される。ただし Push が必要なタイミングでは、まだ Pull していなくても自動で Pull してから Push する。」

| ID  | 説明・文書                                                                                                     | 実装                                                                                                                                                                                                                                                                                                      | 扱い                 |
| --- | -------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------- |
| D1  | 開いたら Pull される                                                                                           | キャッシュがあれば通信せずそれを出す。無いときだけ、**最新の HEAD ではなく最後に同期したコミット**で読む（`archive-load.svelte.ts`、`archive-pinned.dom.test`）。最新は次の通常 Pull で入る                                                                                                               | 文書を実装に合わせる |
| D2  | Push が必要なとき、未 Pull でも自動で Pull してから Push する                                                  | **Push はアーカイブを Pull しない。** キャッシュが空でない端末はキャッシュをメモリへ読んで（通信なし）送り、空の端末はアーカイブを送らずリモートの既存を残す。アーカイブの読み込みが通信を伴うのは「開く」と「アーカイブへ移動」だけ。リモートが先行していれば、Push の競合比較（3 方向マージ）が取り込む | 文書を実装に合わせる |
| D3  | 一度でも開くまで Pull しない                                                                                   | 一度開いてキャッシュが空でなければ、以降の通常 Pull はアーカイブも読み直す（#332 D）。空のアーカイブを開いただけの端末は「使っていない」扱い（A0）のまま                                                                                                                                                  | 文書を実装に合わせる |
| D4  | `adr/0003-archive-world-lazy-load.md` 本文: 通常の Pull（起動時・Pull ボタン・設定画面クローズ時）は Home のみ | #332 D の追記（同文書の末尾）と食い違う。アーカイブを使っている端末の Pull は読み直す。本文は古い記述                                                                                                                                                                                                     | 文書側が古い         |
| D5  | `data-model.md` の Push タイミング: 設定ボタンを押したとき（設定画面を開くとき）に全リーフを Push              | #41 で廃止済み（`goSettings` は `showSettings = true` だけ）。`push-pull.md` の「設定画面を開くとき」と矛盾                                                                                                                                                                                               | 文書側が古い         |
| D6  | `data-model.md` の Pull タイミング: 「Pullテストボタンを押したとき」                                           | src に該当ボタン・文言は無い（grep 0）                                                                                                                                                                                                                                                                    | 文書側が古い         |

食い違いは 6 件（D1〜D3 は説明、D4〜D6 は文書）。D5・D6 は 10 章の残骸と重なる。

### 7.5 既存テストと穴（アーカイブ）

| ID  | 機能                                                                 | 守っている既存テスト                                                                                                                                                     | 評価 | 穴・薄い点                                                                                                                                   |
| --- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| F40 | アーカイブを開く（キャッシュ・最後に同期したコミット・ロック・再入） | `archive-pinned.dom`（13、キャッシュ優先・失敗・空リポ・リポ切替・A→B→A）、`archive-load.test`（#314 M3）、`pane-navigation-restore-archive-lock`、`github-pull-archive` | ◎    | なし                                                                                                                                         |
| F41 | 通常 Pull でのアーカイブの読み直し（#332 D）                         | `github-pull-archive`、`git.test`「Pull・Push とアーカイブ」、`git-pull-restore-deadlock`                                                                                | ○    | G46 空のアーカイブを開いた端末（A0 扱い）の取りこぼしを固定するテストは無い                                                                  |
| F42 | Push 時のアーカイブの扱い（A0 は残す、A1 はキャッシュを送る）        | `git.test`（3 ケース）、`github-push.characterization`（アーカイブ保持）、`push-tree.test`、`conflict-merge.test`「手元の削除と、欠けた内容」                            | ○    | G44・G49 実リモートの tree で確かめる結合、経路ごとの一致は無い                                                                              |
| F43 | アーカイブへの移動（`move.ts`）                                      | `move-rehydrate`（`loadArchiveIntoStores` をモック）、F18                                                                                                                | △    | G44 未ロードで移動する場合の読み込み（`loadArchiveForMove` 自体は名指しのテスト無し）と、移動後の Push 結果                                  |
| F44 | アーカイブ内の編集・削除と Push（`crud.ts` のアーカイブ側）          | `leaf-mutators.test`、`push-tree.test`                                                                                                                                   | △    | G47 リモートのアーカイブのパスへ届くことを一本で確かめるテストは無い                                                                         |
| F45 | 状態遷移全体（A0〜A6）                                               | 個別のテストのみ                                                                                                                                                         | △    | G45 遷移を表にして網羅したテストは無い                                                                                                       |
| F46 | アーカイブ付きインポート                                             | `importers.test`（Cosense 等）。`handleAgasteerImport` は名指しのテスト無し                                                                                              | ×    | G48                                                                                                                                          |
| F47 | 設定画面の開閉と Pull（現行）                                        | `pane-actions-factory.dom`（`handleCloseSettings` の予約・フラグ退避・rehydrate 待ち）                                                                                   | △    | G50 `goSettings` が何も同期しないことの固定は無い。G51 無変更・テーマだけの変更で Pull しない条件、無効設定・Pull 失敗のリセットの表は未確認 |

## 8. Push 時のアーカイブ読み込みは、全経路で同じ処理か

kako-jun の言う「Push 時の自動 Pull」は、実装では**通信を伴わないキャッシュ読み込み**（`loadArchiveCacheIntoMemory`）にあたる（D2）。同じ入口を全経路が通るかを、呼び出し元を grep で追って確かめた。

| 経路                                     | アーカイブの読み込み                                                                                                                                                | 共有している処理                          | 経路ごとの差（特例）                                                                              |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------- |
| 手動 Push                                | `git-push.ts` 手順 5b `loadArchiveCacheIntoMemory`。`blocked` なら何も送らず中止し、手動だけトースト（`toast.pushFailed`）                                          | `loadArchiveCacheIntoMemory`              | 無人（自動 Push）は同じ判定だが、トーストを出さない                                               |
| 自動 Push                                | 同上（`pushToGitHub({unattended:true})`）                                                                                                                           | 同上                                      | `blocked` のトーストを出さない                                                                    |
| 起動時（startup-dirty）                  | `git-pull.ts` が `readArchiveCache` でキャッシュの有無を見る。競合の比較は `analyzeConflictMerge` が `loadArchiveCacheIntoMemory` を呼ぶ                            | 同上                                      | `blocked` は Pull を取りやめてトースト（`pullBlockedRepoSwitch`）、比較では「判定不能（failed）」 |
| ハング復旧（push-hang）                  | `resolveConflict` → `analyzeConflictMerge` が同じ関数を呼ぶ。その後の `pushToGitHub` が手順 5b をもう一度通る                                                       | 同上                                      | `merged` 後の Push は無人扱い                                                                     |
| pull-dirty（Pull first / Push first）    | Pull は `readArchiveCache`。「Push first」は `pushToGitHub` の手順 5b                                                                                               | 同上                                      | なし                                                                                              |
| アーカイブ移動                           | `move.ts` の `loadArchiveForMove` → `loadArchiveIntoStores`。キャッシュ優先、無ければ最後に同期したコミットで `pullArchive`（**通信を伴うのはここと「開く」だけ**） | `loadArchiveIntoStores`（開く経路と同じ） | `blocked` はトースト（`archiveOpenBlocked`）。移動を中止                                          |
| 競合のマージ反映（`applyConflictMerge`） | 比較時に読んだ内容を使う（再読み込みなし）                                                                                                                          | —                                         | —                                                                                                 |

結論: 比較と送信が使う入口は 1 つ（`loadArchiveCacheIntoMemory`）で、特例の分岐は見当たらない。違いは `blocked` のときの通知（手動のみ・Pull・移動・比較で文言や有無が異なる）だけで、挙動は同じ（読まない・何も変えない）。通信を伴う読み込みは「開く」と「移動」で共有する `loadArchiveIntoStores` 1 本。経路ごとの結果を同じシナリオで突き合わせるテストは無い（G49、T99・T100・T98 で固定する）。

## 9. メディア（アーカイブと同じ深さで）

メディアは本文と別のリポ（`{リポ名}-media`、`naming.ts`）に、Contents API で保存する。本文には `raw.githubusercontent.com` 形式の URL を書く。Pull・Push の tree には含まれない。

| ID  | 機能（実装）                                                                            | 守っている既存テスト                                                                                                                                              | 評価 | 穴・薄い点                                                                                                                           |
| --- | --------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- | ------------------------------------------------------------------------------------------------------------------------------------ |
| M01 | アップロード（検証・enqueue・内容ハッシュで重複排除・PUT。`media.ts`、`validation.ts`） | `media.characterization`（`uploadMedia` ほか、#247・#269 を含む多数）、`validation.test`（100MB の境界あり）、`naming.test`、`media-timeout`、`media-idb-timeout` | ◎    | G34 100MB 付近（Base64 で約 4/3 倍）の PUT が実 API で通るかは未確認                                                                 |
| M02 | pending キューと online リトライ、直列化（#247）                                        | `media.characterization`（`retryPendingUploads`、`initMediaOnlineRetry`、#247）、`insert-phase.test`                                                              | ○    | G35 pending が残ったままのトークン失効・リポ切替後の再送先（`item.url` 由来）は未確認                                                |
| M03 | 取得・解決・キャッシュ（LRU、認証つき取得）                                             | `media.characterization`（`resolveMedia`・`fetchMedia`・LRU）、`media-resolve(.dom)`、`lru.test`、`media-storage.test`                                            | ○    | G36 オフラインで未キャッシュの画像を開いたときの表示は未確認                                                                         |
| M04 | ライブラリの一覧・削除（`media-library.ts`）                                            | `media-library.characterization`（一覧 10・削除 9）、`MediaLibraryView.dom`、`library-controller.dom`                                                             | ○    | G37 削除時の sha 不一致（409）と、本文が参照している画像を消した後の表示は未確認                                                     |
| M05 | 参照 URL（`buildRawMediaUrl` / `parseRawMediaUrl`）                                     | `naming.test`（往復・`_` `.` を含むリポ名・パストラバーサル拒否）                                                                                                 | ○    | G38 リポ名・owner が変わった後の既存 URL の扱いは未確認                                                                              |
| M06 | アーカイブ内の画像（孤児判定にアーカイブを含める。未ロードは判定保留）                  | `library.test`（`collectMediaReferenceUrls`）、`library-controller.dom`（未ロードで保留）                                                                         | △    | G39 アーカイブ内の本文の画像が解決・表示されること、移動で参照が保たれることは未確認                                                 |
| M07 | 履歴の畳み込み（親なしコミット＋ force。HEAD が動いていたらスキップ）                   | `media.characterization`（7 ケース: 畳み・スキップ・clobber・バッチ最適化・失敗・応答に commit 無し・branch 追従）、`media-library.characterization`（削除時）    | ○    | G40 実状態を持つリモート上での並行（畳み込み中に他端末が追加）は結合で未検証。窓が残ることは `history.ts` のコメントに明記されている |
| M08 | メディアリポの lazy 作成（`ensureMediaRepo`）                                           | `media.characterization`（`ensureMediaRepo`）                                                                                                                     | ○    | G41 作成権限が無いトークンの結果は未確認                                                                                             |
| M09 | 添付（最適化 → ハッシュ → enqueue → 記法挿入）                                          | `media-attach.test`（803 行）、`image-optimize.test`、`insert-phase.test`、`git.test`（#254）                                                                     | ◎    | なし                                                                                                                                 |
| M10 | インポート添付（#249）                                                                  | `importers.test`（Keep・同階層優先）                                                                                                                              | ○    | なし                                                                                                                                 |
| M11 | 同期との関係（メディアは tree に含まれない、Push 前の挿入待ち）                         | `git.test`（#254）                                                                                                                                                | △    | G42 「メディアは Pull/Push の対象外」を固定するテストは無い                                                                          |
| M12 | GitLab での等価（履歴の畳み込みは Git Database API を使う）                             | `github-provider.test`（URL のみ）                                                                                                                                | ×    | G43 第2段階の設計課題。GitHub 形式で現在の挙動を固定した後に、同じシナリオで確かめる                                                 |

メディアの穴は 10 件（G34〜G43）。アーカイブと同じ深さで見て、**層ごとの単体テストは厚い**。弱いのは、実状態を持つリモート上の往復・並行（T105〜T108）と、アーカイブ内の画像（M06）。

## 10. 設定画面の前後の自動 Push/Pull の残骸

**経緯（Issue #41、コミット `39864c1`）**: 設定画面を開くたびの強制 Push は廃止した。設定画面を**閉じたときの Pull は残っている**（`handleCloseSettings`）。ただし条件つき: リポまたはトークンを変更した、またはインポートした場合だけ。テーマ・ツール名だけの変更では Pull しない。`push-pull.md` の「設定画面でのPush/Pull」節が現行の正本。以下は残骸の一覧で、**消さない・直さない**。

| #   | 種別                                 | 場所                                                                                                                                                                                                                                                                      | 内容                                                                                                                                                                          |
| --- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Z1  | docs（古い）                         | `docs/development/data-model.md` 282〜284 行                                                                                                                                                                                                                              | Push タイミングに「設定ボタンを押したとき（設定画面を開くとき）全リーフを Push」が残る。#41 で廃止済み（D5）                                                                  |
| Z2  | docs（古い）                         | `docs/development/data-model.md` 294 行                                                                                                                                                                                                                                   | 「設定画面を閉じたとき」の Pull が無条件に読める。実際は変更・インポートがあったときだけ                                                                                      |
| Z3  | docs（古い）                         | `docs/development/data-model.md` 292〜293 行                                                                                                                                                                                                                              | 「Pullテストボタンを押したとき」。該当ボタンは src に無い（D6）                                                                                                               |
| Z4  | docs（古い）                         | `docs/development/adr/0003-archive-world-lazy-load.md` 20 行                                                                                                                                                                                                              | 「通常の Pull（起動時・Pull ボタン・設定画面クローズ時）は Home のみ」。#332 D の追記と食い違う（D4）。「設定画面クローズ時」の無条件さも古い                                 |
| Z5  | docs（履歴）                         | `docs/development/history/refactoring.md` 184〜190 行                                                                                                                                                                                                                     | 「設定ボタン押下時（設定画面を開く前）」の Push と「Pullテスト」ボタン。履歴文書なので当時の記録としては正しい（現行ではない旨の注記は無い）                                  |
| Z6  | docs（正確だが条件の書き方が揺れる） | `docs/user-guide/ja/github-setup.md` 159 行、`ja/basics/sync.md` 176 行、`en/basics/sync.md` 180 行                                                                                                                                                                       | 「設定画面を閉じた時に新しいリポジトリから自動取得」。リポ変更時の説明としては正しい。トークン変更・インポートでも Pull する点は書かれていない                                |
| Z7  | ファイル                             | `src/App.svelte.backup`（git 管理下、1,372 行）                                                                                                                                                                                                                           | 旧 `App.svelte` のバックアップ。`saveToGitHub`・旧 Push の実装が含まれる。どこからも import されない                                                                          |
| Z8  | コード                               | `src/lib/api/github.ts` の `saveToGitHub`・`fetchCurrentSha`・`SaveResult`                                                                                                                                                                                                | 単一ファイルを Contents API で保存する旧方式。本体からの呼び出しは無く、`github-status.characterization.test.ts` だけが使う（grep）。`architecture.md` 639 行にも関数名が載る |
| Z9  | i18n                                 | `ja.json`・`en.json` の未使用キー 11 個: `settings.github.repoHelp.title`・`.description`、`tokenHelp.title`・`.description`、`username`・`usernamePlaceholder`、`email`・`emailPlaceholder`、`repoHistoryEmpty`、`loading.pulling`（ほか `guide.saveToGitHub` は使用中） | src・docs で参照が 0（grep）。設定画面の旧 UI の文言と推測できるが、消えた機能そのものとの関係は未確認                                                                        |
| Z10 | テスト                               | `GitHubSettings.dom.test.ts` ほかに「設定を開いたとき Push しない」ことを固定するテストは無い                                                                                                                                                                             | 残骸ではなく**欠け**（G50）                                                                                                                                                   |
| Z11 | Issue                                | #41 の検証項目 5 件のうち、`npm run build` 以外が未チェックのまま close                                                                                                                                                                                                   | 記録の欠け（コードではない）                                                                                                                                                  |
| Z12 | コメント                             | `src/lib/actions/git-pull.ts` 173 行付近「インポート直後の設定クローズなど」、`pane-actions-factory.svelte.ts` の #297・#147 のコメント                                                                                                                                   | 現行の `handleCloseSettings` の説明で、残骸ではない（確認済み）                                                                                                               |

残骸は **Z1〜Z9 の 9 件**（Z10 は欠け、Z11・Z12 は記録・確認のみで除く）。CHANGELOG には、設定画面の Push/Pull を扱った記述は見つからなかった（grep）。使われなくなったフラグ・設定キー・イベントは見つからなかった: `githubSettingsChangedInSettings`・`importOccurredInSettings`・`repoChangePending`・`pendingRepoSync` はいずれも現行の `handleCloseSettings` が使っている。死んだ関数の網羅的な検出（ts-prune 等）は実行していない。

## 11. コードを読んで不具合に見える所（疑い。変更しない）

仕様は「GitHub で動いている現在の挙動」なので、ここは**仕様に反する指摘ではなく、挙動を観測して固定するための疑い**。

| ID  | 疑い                                                                                                                                                                | 根拠                                                                                                                                                                                                                                                         | 確かめ方                      |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------- |
| Q1  | ダイアログで「Push」（または push-hang・pull-dirty の `push`）を選んだ後、`pushToGitHub()` が再び stale を見て、同じダイアログが 2 回出る可能性                     | `app-state.svelte.ts` の `promptPushHangRecovery`（`resolution === 'push'` → `deps.pushToGitHub()`）、`git-pull.ts`（Push first → `pushToGitHub()`）。#235 の auto-push では過去に 2 連続が起きていた。stale-push 自身の「Push」は再帰せず続行するので対象外 | T101（現在の回数を記録）、T25 |
| Q2  | `loadArchiveForMove` の `finally` で `runPendingRepoSyncIfIdle()` を await する間に予約 Pull が走ると、移動が掴んだアーカイブの内容と Pull 後のストアがずれる可能性 | `move.ts` の `loadArchiveForMove`。移動は読み込み直後の配列（`freshArchiveNotes`）を使い続ける。予約同期がある場面は限られる（リポ切替直後など）。未確認                                                                                                     | T102                          |

疑いは 2 件。G18 は Q1 と同じものを指す。
