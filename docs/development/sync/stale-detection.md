## Stale編集警告機能

### 概要

PCとスマホなど複数デバイスで同時に編集している場合、他のデバイスでPushされた変更を上書きしてしまう危険があります。この機能は、リモートに新しい変更があることを検出し、Push前に警告を表示します。

### 仕組み

リモートのHEAD commit SHA（Refs API）とローカルで保持している`lastKnownCommitSha`を比較します。
従来の`pushCount`比較ではアプリを経由しない直接git pushを検出できませんでしたが、commit SHA比較により全ての変更を検出可能になりました。

#### lastKnownCommitShaストア

最後にリモートと同期した時点のHEAD commit SHAを保持するストア。
Pull成功後およびPush成功後に更新される。

**永続化:** LocalStorageの **リポジトリ単位スロット**（`byRepo[<owner>/<repo>].lastKnownCommitSha`）に保存される（#131以降）。ページリロードや再起動後も値が復元されるため、リロード直後のstaleチェックでも正しく判定できる。リポジトリ切替時も**`null`にはリセットされず**、新リポのスロットから復元される。これにより、以前開いたリポに戻ってきたときに差分Pullを再利用できる。まだ一度も開いていないリポではスロットが存在しないため `null` となり、初回フルPullが走る。

#### stale検出ロジック

`fetchRemoteHeadSha()`でリモートのHEAD commit SHAを取得し、`lastKnownCommitSha`と比較します。

**判定ロジック:**

- `lastKnownCommitSha === null`（`''` も同じ扱い）で、リモートに中身がある → まだ一度も同期していない → **stale**（`localCommitSha: null`）。Push の前にまず Pull（#360 T38）。リモートが空なら下の「空リポジトリの扱い」で up_to_date
- `remoteCommitSha !== lastKnownCommitSha` → stale（リモートに新しい変更がある）
- `remoteCommitSha === lastKnownCommitSha` → 最新（Pushして問題なし）

**チェック不可の場合:**

設定が無効、認証エラー、ネットワークエラーなどでリモートの状態を確認できない場合、`check_failed`を返します。Pull は従来どおり処理を続行し、下流が適切なエラーメッセージを出します。**Push は中止します**（#360 T37）。手元の全体でリモートを置き換えるため、リモートの状態が分からないまま送ると他の端末の変更を消しかねないからです。手動 Push は、判定結果に添えた HTTP ステータスと失敗した段階（リポ取得／ブランチ取得）から、これまで送信側が同じ原因で出していた文言・エラーコード・HTTP ステータスをそのまま表示します（レート制限は E-1001／E-1003、リポ取得の失敗は E-1002、ブランチ取得の失敗は E-1005、設定不正は E-1018、通信例外は E-1017。一覧は github-api.md）。GitLab の権限不足の 403（`insufficient_granular_scope`）は、同じ E コード（リポ取得 E-1002／ブランチ取得 E-1005）のまま文言だけ固定文言 `settings.gitlab.scopeMissing`（トークンの権限の案内）にします（#384）。判定結果が想定外の形で原因を特定できないときだけ、新しい文言「リモートの状態を確認できないため、Pushを中止しました」を E-5003 つきで表示します。人がもう一度押します。空のリポジトリは `check_failed` ではなく `up_to_date` なので、初回 Push には影響しません。

**ref 追従遅れの再確認（#316）:**

Push 成功直後、GitHub の ref 読み取りがしばらく更新前の HEAD を返し続けることがある（実機確認 2026-12-21: Push 成功から約 26 秒後の stale 判定でも、ref は直前の親コミットを返し、自分の変更しかないのに衝突ダイアログが出た）。stale 判定（Push preflight と定期チェックの共通経路 `checkStaleStatus`）は、リモート SHA が「自分の Push 成功 SHA の親」など既知列に一致する場合に限り、競合と即断せず次の順で再確認する（`src/lib/sync/stale-ref-lag.ts`）。

1. **別経路の確認**: コミット取得（`SyncRemote.getCommitInfo`）で Push 成功 SHA が実在し、その親が古く見えているリモート SHA であることを確認できたら、stale ではないものとして続行する。これは実在と親関係の確認にすぎず、そのコミットが先端であることの証明ではない。先端性は後段の fast-forward チェックが担保する: 続行後に本当に先端がさらに進んでいれば（遅れの読みに隠れて先端が進んでいた場合も同じ）、Push の ref 更新は fast-forward のみなので 422 になり、既存の再取得・再実行（#387）に流れる。同様に、リモートが巻き戻されていた場合もこの確認は通って無言で続行しうるが、巻き戻し先への Push は fast-forward でなければ 422 になるため上書きにはならない。ref 読みが遅れていてもコミット取得は ref を経由しないため、待ち時間なしで解決することが多い。
2. **上限付きポーリング**: 1 で確認できなければ、総予算 `STALE_REF_LAG_BUDGET_MS = 40_000`（実測約 26 秒を上回る値。`src/lib/sync/constants.ts` の 1 箇所が正本で、テストでは差し替え可能）の範囲で `STALE_REF_LAG_POLL_INTERVAL_MS = 2_000` 間隔で ref を読み直す。Push 成功 SHA に追いつけば続行し、別の未知コミットへ進んでいればその SHA で従来の stale（3 方向マージ／競合処理）に戻す。
3. **安全な中止**: 予算を超えても古い値・不明のままなら、競合ダイアログや上書きへは進まず `check_failed` として扱う。Push は従来の check_failed と同じく中止（手動はエラー表示、自動は黙って中止）し、定期チェックは現状維持のまま次の周期で再試行できる。

総予算は再確認全体（コミット取得を含む）の開始から起算し、各 fetch には残り時間を上限とするタイムアウト（signal の合成）を伝播させるため、1 回の読みが応答しなくても予算を超えて待ち続けることはない。手動 Push の preflight で再確認が走る間は、Push トーストで「リモートの状態を再確認しています…」と進行表示を出し、キャンセルボタンで止められる（キャンセルした Push は何も送らず静かに中止する）。定期チェック側では同じ再確認が非同期に走り、`executeStaleCheck` の in-flight 重複排除で二重実行を防ぐ。チェック中にリポが切り替わったら、旧リポ向けの結果は破棄して `check_failed` を返す（新リポの状態には適用しない）。

前提として、`lastKnownCommitSha` の**由来**（Push 成功 / Pull / 復元）を `src/lib/sync/last-known-origin.ts` に保持し、由来が Push 成功で、その SHA と Push 開始時に読んだ親 SHA が記録されている場合にだけこの再確認を有効にする。Pull 由来・復元由来の SHA には広げない。なお `github.noChanges` で揃えた HEAD は、自分の送ったコミットとは限らないため Push 成功由来にはしない（Pull 由来として記録する）。リモートが既知列以外の未知のコミットへ進んでいる場合は再確認自体を行わず、従来の stale 処理へ即座に流す（実競合で確認が省かれることはない）。遅れ候補になった場合の結果は診断ログ `stale-ref-lag`（outcome と両 SHA）に記録する（候補にならなかった場合は記録しない）。

**空リポジトリの扱い:**

Refs APIが404/409を返す場合は`empty_repository`として`up_to_date`を返します。空リポジトリの場合は初回Pullで正常に処理されます。

**一度も同期していない（SHA が null）端末の扱い（#360 T38）:**

SHA が null のまま Push まで届くのは、空のリポジトリを Pull しただけで、まだ一度も Push していない端末だけです（初回接続・リポ切替・旧版からの移行は、Pull が先に走って SHA が入ります）。この端末は「空と同期済み」なので、次のように扱います。

- リモートが空のまま: `up_to_date`。最初の Push は今までどおり通る
- リモートに中身がある（他の端末が先に Push した）: `stale`（`localCommitSha: null`）。定期判定・Pull・Push のどれでも見落とさない。手元がきれいなら自動 Pull、変更があれば赤バッジ
- 手動 Push で stale になったとき: 手元が完全（`complete`）なら、**空を基準にした3方向比較**で自動マージする（双方が足したものは両方残り、同じ名前のノートだけが競合）。完全でない、または自動マージできないときは、ダイアログに「Push で上書き」を出さず、Pull かキャンセルだけ（本文は `modal.neverSynced`）
- 突然 Push できなくなる端末は無い（空のリモートへの最初の Push は変わらない。完全でない端末は元から確認を経てからしか送れない）

### Push時の確認フロー

1. 交通整理（Push不可なら何もしない）
2. stale編集かどうかチェック（`check_failed` のときは手動・自動とも中止。自動は黙って（#235）、手動はエラーを出す（#360 T37）。[`push-pull.md`](./push-pull.md) 参照）
3. staleの場合はまず push-in-flight 救済（`tryRescueStalePush()`、後述）を試す。成立すれば stale は誤検出なので、ダイアログを出さずにPushを続行（#235）
4. 救済不成立なら`isStale`を`true`にしてPullボタンに赤丸を表示
5. 共通の基準・ローカル・リモートを3方向比較し（#321、[push-pull.md](./push-pull.md#競合時の3方向マージ321)）、重ならなければ聞かずにマージして通知し、Push をやり直す。競合・判定不能なら3択ダイアログを表示（Pull first / Push上書き / Cancel）
6. Cancelした場合も赤丸を維持し、ユーザーがPullすべき状態を見失わないようにする
7. staleでなければそのままPush

**衝突ダイアログの単一系統化（#200 / #201 / #202）:**

手動 Push / auto-push / pull-dirty / 起動時 dirty の各経路で個別に `choiceAsync` /
`confirmAsync` を呼んでいた実装を、共通ヘルパー `src/lib/actions/conflict-dialog.ts`
の `showConflictDialog({ kind, ... })` に集約した。`kind` は以下の4種類（`push-hang` は後述）:

- `stale-push`: 手動 Push / auto-push 共通の stale 警告
- `pull-dirty`: 通常時の Pull 直前 dirty 警告（3択）。「Pull でローカルを上書き」は衝突した項目（と連動する項目）だけをリモートにする（#360 T27、[push-pull.md](./push-pull.md#pull-で上書きは衝突した範囲だけをリモートに360-t27)）
- `startup-dirty`: 起動時の Pull 直前 dirty 警告（`disablePush: true` で push first を無効化した2択）

#321 以降、4種類すべてが共通の入口 `resolveConflict()`（`conflict-resolve.ts`）を通り、重ならなければ聞かずにマージし、3択ダイアログを出すときは競合の一覧か判定できない理由を同じ形で出す（[push-pull.md](./push-pull.md#競合時の3方向マージ321)）。
ヘルパー内部で `fetchRemotePushCount` を必ず呼び、ローカル/リモートの SHA と
pushCount を `modal.staleEditDiagnostic` 形式で本文末尾に常時付与する。これに
より「auto-push 経路だけ pushCount が出ない」といった経路差による表示揺れが
解消され、文言・ボタン順を変えるときも 1 箇所の修正で済む。

**API コスト**: 衝突ダイアログを表示するたびに `fetchRemotePushCount` を呼ぶ。
pull-dirty / startup-dirty 経路では本変更で新たに発生する API 呼び出しとなる。
pull → push first → さらに stale-push のように再帰 hop でダイアログが連続する
ケースでは、1 ダイアログにつき 1 回の追加呼び出しがそれぞれ発生する。
認証済みなら 5000 req/h の枠に対して衝突確認頻度では実害なし。
rate-limit やネットワークエラー時は `?` 表示にフォールバックする。

**診断ログ（#317）**: stale 検出時は、判定の SHA（`stale-detected`）、直後のリモート HEAD 再取得（`stale-recheck`）、リモート HEAD コミットの親と日時（`stale-remote-commit`）を記録専用で診断ログに残す（判定には使わない）。衝突ダイアログの表示も `conflict-dialog` として記録し、本文末尾に「設定 > バグレポート」への案内を1行付ける。詳細は [../bug-report.md](../bug-report.md)。

### Push成功後のcommit SHA更新

Push成功後は、Push APIの戻り値から新しいcommit SHAを取得して`lastKnownCommitSha`を更新。これにより、連続Pushでstale警告が出ることを防ぎます。

併せて`fetchRemotePushCount`でリモートの最新pushCountを取得し、`lastPulledPushCount.value`と`metadata.value.pushCount`の両方をこの値に追従させます（noChangesのときは行いません）。`metadata.value.pushCount`は前述の`staleEditDiagnostic`（衝突ダイアログのローカルpushCount表示）が参照する値のため、ここを更新しないとPull済み時点の値のまま凍結され、実際の乖離より大きく誇張されて表示されます（#293。経緯は`git-push.ts`のコード内コメント参照）。

**noChangesケースでも更新する:** Push対象の差分がなく`github.noChanges`が返った場合でも、戻り値の`commitSha`（現在のリモートHEAD）で`lastKnownCommitSha`を更新する。これを怠るとSHAがドリフトし、次回のstaleチェックで誤検出（pull/push選択ダイアログの誤表示）を引き起こす。併せて、固定 snapshot（live state ではない）でベースラインを揃えて dirty を再計算する（#400）。noChanges は「snapshot がリモートと同じ内容」なので、救済で SHA だけ揃えた orphan のあとでも dirty が残らない。`pushCount`の取得は行わない。

### 動作フロー

1. **Pull実行** → `lastKnownCommitSha`にリモートのHEAD commit SHAを保存
2. **別デバイスでPush（または直接git push）** → リモートのHEAD commit SHAが変化
3. **このデバイスでPush** → `fetchRemoteHeadSha`でリモートのHEAD commit SHAを取得
4. **比較** → `remoteCommitSha !== lastKnownCommitSha`ならstale
5. **赤丸表示** → `isStale = true`でPullボタンに通知
6. **重ならない変更なら**聞かずにマージして通知し、再Push（#321）。競合・判定不能なら**3択ダイアログ** → Pull first（リモート取得後に再Push）/ Push上書き / キャンセル
7. **Push成功** → 新しいcommit SHAで`lastKnownCommitSha`を更新し、`isStale = false`に戻す

### 定期的なstaleチェック

バックグラウンドで定期的にリモートの状態をチェックし、他のデバイスでPushされた変更を検出します。

#### 仕組み

- **チェック間隔**: 設定した間隔（`Settings.remoteCheckIntervalMin`。1〜60分、既定5分。#346）。範囲と既定値の正本は `src/lib/sync/constants.ts` の `REMOTE_CHECK_INTERVAL_{MIN,MAX,DEFAULT}_MIN`。端末ごとの設定でGitHubには同期しない。自動Pushの間隔とは独立。増減ボタンの幅は `REMOTE_CHECK_INTERVAL_STEP_MIN`（1分。#348）。
- **条件**: 前回のチェックから設定した間隔が経過後にチェック。1秒ごとの判定のたびに `remoteCheckIntervalMs(settings.value)` で読むので、保存した次の判定から再起動なしで反映される（短くすると次の判定ですぐ、長くすると進捗が新しい間隔に対する割合に戻る）
- **通信量**: 1回のチェックは REST 2回（リポ情報・ブランチの ref）。最短1分間隔でも 1時間あたり 120回（5,000回/時の制限の約2.4%）。`fetchRemoteHeadSha`（`GET /repos/{repo}` と `GET /repos/{repo}/git/ref/heads/{branch}`）の実コードの通信量と一致する。Push や手動 Pull の確認でも `lastStaleCheckTime` が更新されて次の定期チェックが延びるので、実際はこれ以下。stale 検出後の自動 Pull はこれとは別（他の端末の Push があったときだけ）。自動 Push 側の通信量は [`dirty-tracking.md`](./dirty-tracking.md) の「最短 15 秒のときの Push の重なりと通信量」を参照
- **タブがアクティブ時のみ**: `document.visibilityState === 'visible'`
- **Pull/Push中はスキップ**: 操作中は干渉しない
- **サイレント実行**: UIブロックなし、通知なし

#### lastStaleCheckTimeストア

最後にstaleチェックを実行した時刻を保持するストア。

この時刻は以下のタイミングで更新される：

- Pullボタン押下時のstaleチェック
- Push時のstaleチェック（手動 / 自動Push共通。#235で`pushToGitHub()`のpreflightに一本化）
- 定期チェック実行時

これにより、手動操作でチェックが行われた場合は定期チェックが設定した間隔分だけ延長される。

#### チェック実行条件

1. GitHub設定済み
2. タブがアクティブ
3. Pull/Push中でない
4. 初回Pull完了済み

#### 進捗バー表示

ヘッダー左上に、次のチェックまでの残り時間を示す進捗バーを表示。

- **位置**: ヘッダー左端、上から下に伸びる
- **幅**: 2px
- **色**: アクセントカラー（opacity: 0.5）
- **高さ**: ヘッダー高さ × 進捗（0〜1）

1ドット（1px）あたりの時間 = 設定した間隔 ÷ ヘッダー高さ（約48px）。既定の5分なら ≈ 6.25秒

**バーの表示条件:**

- GitHub設定済み
- タブがアクティブ
- Pull/Push中でない
- 初回Pull完了済み

条件を満たさない場合、バーは表示されない（progress = 0）。

**チェック実行とリセット:**

- 進捗が100%（設定した間隔が経過）に達するとチェックを実行
- チェック実行で`lastStaleCheckTime`が更新され、バーは0にリセット
- 再び0から伸び始める

#### stale検出時の動作

定期チェックでstaleを検出した場合、ローカルの状態に応じて動作が分岐します：

**ローカルがクリーン（`isDirty === false`）の場合：**

1. `shouldAutoPull`ストアを`true`に設定
2. app-state.svelte.tsで購読し、自動的にPullを実行
3. ユーザー操作不要で最新状態に同期

**ローカルがダーティ（`isDirty === true`）の場合：**

1. `isStale`ストアを`true`に設定
2. Pullボタンに赤い丸印（notification badge）を表示
3. ユーザーがPullボタンを押すまで待機

#### up_to_date時のisStale解除

staleチェックが`up_to_date`を返した場合、`isStale`を`false`に戻す。これにより、一度staleと判定された後にリモート側の状態が解消された場合（例: 別デバイスで元に戻した等）や、誤判定があった場合に赤バッジが自動的に消える。`check_failed`の場合は判定不能のため現状を維持する。

**設計意図:**

一定時間（既定5分）無操作だったユーザーがその瞬間に編集を始める確率は低い。ローカルに未保存の変更がなければ、ユーザーに確認を求めずに自動でPullしても問題ない。これにより、複数デバイス間の同期がよりシームレスになる。

**競合状態の考慮:**

stale-checkerが`isDirty`をチェックしてから実際のPull実行までの間にユーザーが編集を開始した場合、`pullFromGitHub()`内で stale 判定されたあとのダーティチェック（#152 以降は stale のときだけ進む）で確認ダイアログが表示される。これにより安全性が保たれる。

### 長時間バックグラウンド復帰時の動作（実サスペンド検出・#191）

`initApp` はハートビート interval（`setInterval`、約 30 秒間隔 = `HEARTBEAT_INTERVAL_MS`）で「プロセスが生きていた最終時刻」`lastHeartbeatTime` を刻み続ける。マシンが起きていればタブが hidden でも背景タイマーは走る（Chrome のスロットルでも最長〜60 秒で止まらない）ため、タブ切替・最小化では gap は〜30 秒に保たれる。`visibilitychange` で `visible` に復帰したとき `gap = now - lastHeartbeatTime` を計算し、`isLongSuspendGap(gap, 5 分)`（= `gap > 閾値`）が `true` のときだけ「長時間バックグラウンドにいました」モーダルを表示する。gap が閾値を超えるのは、interval が刻めないほどプロセスが凍結していたとき（OS スリープ / 長時間 frozen tab）だけで、単にタブを隠しただけでは発火しない。モーダルを閉じると stale チェックが走り、結果は周期 stale チェックと**完全に同じ共通関数 `applyStaleResult()`** で処理される（push-in-flight フラグの取り扱い含めて分岐は共通）。

以前は hidden だった実時間そのものを代理指標にしており、タブを 5 分以上隠しただけでも誤発火していた（#191 で gap ベースに修正）。ハートビート interval が閾値より十分短い間隔で gap を詰め続けるので、マシンが起きている限りどれだけ長くタブを隠してもモーダルは出ない。

過去はこの経路だけ「stale なら一律 `isStale = true`」と非対称になっており、復帰直後に自動 Pull が走らない問題があった（#164）。周期チェックと同じロジックに統一して解消。

#### 復帰直後の `check_failed` 短期リトライ（#203）

スマホで久しぶりにアプリを開き直した直後は、OS / PWA / 回線復帰タイミングの都合で 1 回目の stale check が `network_error` に倒れ、`applyStaleResult` 上は `check_failed` outcome（=「現状維持」）として扱われがちだった。`executeStaleCheck` は失敗時にも `lastStaleCheckTime` を更新するため、そのまま放置すると次の周期チェック（設定した間隔。既定 5 分）まで沈黙し、ユーザーから見ると Pull / Push が灰色のまま自動同期が止まったように見えていた（過去はこの状態が再現していた）。

これを救うため、`handleVisibilityChange` の長時間バックグラウンド復帰経路と push-hang 復帰経路の両方で、最初の stale check の outcome が `check-failed` だった場合に短期リトライを 1 回呼ぶ。

- 待ち時間: `RESUME_RETRY_BACKOFFS_MS = [2_000, 5_000]`（`src/lib/sync/constants.ts`）
- 最大 2 回まで再試行。`check-failed` 以外の outcome（`rescued` / `stale-auto-pull` / `stale-dirty` / `up-to-date`）を得た時点で早期 return
- 各リトライ前に `document.visibilityState === 'visible'` を再確認し、再び hidden に戻ったら諦める（バックグラウンドで API を打ち続けない）
- push-hang ダイアログとの整合のため、リトライは `consumePushHangFlag` のクロージャを引き継がない（ハング判定は 1 回目で消費済み）

リトライロジックは `src/lib/sync/resume-retry.ts` の純粋関数 `runResumeStaleCheckRetry` に切り出してある。Svelte ストアや `document` への依存は呼び出し側が引数として注入する形にしてあり、`src/lib/sync/resume-retry.test.ts` で単体テスト可能。

> 余地: 将来 `pageshow` / `focus` も補助トリガーとして追加する案がある（#203 改善案 C）。現時点では `visibilitychange` + `online` でカバー範囲は十分と判断している。

#### online 復帰時の stale check 再起動（#203）

`handleOnline` も拡張済み。これまでは `!isFirstPriorityFetched` のときだけ初回 Pull をリトライしていたが、初回 Pull 済みのタブで long-offline → online 復帰しただけ（visibilitychange は発火していないが回線だけ復帰したケース）でも、`visible` / `!isPulling` / `!isPushing` / `!isArchiveLoading` / `githubConfigured` を全て満たす場合に `executeStaleCheck` → `applyStaleResult` を一発走らせる。visibility が hidden の場合は走らせず、後続の visibilitychange 側に任せる。

### Push飛行中フラグ（pushInFlightAt）

スマホでPushのAPIリクエストが送信された後、レスポンスが届く前に端末がスリープに入ると、GitHub側ではPushが成功しているのにローカルの`lastKnownCommitSha`が更新されない。復帰時のstaleチェックで「リモートに新しい変更がある」と誤判定される問題を防止する。

**仕組み:**

1. Push APIリクエスト送信直前に`pushInFlightAt`タイムスタンプをLocalStorageに設定（#235: 設定した値=stampを`pushToGitHub`内で控えておく）
2. レスポンス受信後（成功・失敗問わず）にクリア。タイムアウト時は、着地の手順（tree・コミット・ref 更新）に入る前なら通信を打ち切ってクリアし（#433。着地していないので救済の対象にしない。残すと 1 時間以内に別の端末が進めた先端を自分の着地と誤認し、その変更を上書きした）、入っていたら意図的に**残し**、後述の orphan Push 観測に引き継ぐ。orphan 側の遅延クリアは「自分が設定した stamp と一致する場合のみ」の **guarded clear**（後続 Push が新しい値を設定していたら、それはその Push の救済マーカーなので触らない。#235）
3. staleチェックでstale検出時にフラグが残っていれば、スリープ等によるレスポンス消失と判断

**救済ヘルパー `tryRescueStalePush()`（#235）:**

stale検出時の救済判定は、`src/lib/stores/stale-checker.svelte.ts` の共通ヘルパー
`tryRescueStalePush(result, logContext): boolean` に切り出されている。呼び出し経路は4つ:

1. 定期staleチェック（`applyStaleResult()` 経由）
2. visibility復帰時のstaleチェック（同上）
3. online復帰時のstaleチェック（同上）
4. **Push preflight（`pushToGitHub()` 自身）** — 救済成立時は stale は誤検出（リモートHEADは自分が送ったコミット）なので、衝突ダイアログを出さずにPushを続行する

preflight から `applyStaleResult()` を丸ごと呼ばないのは、stale + clean のとき
`shouldAutoPull` が立ち、Push中にPullが予約されてしまう副作用があるため。救済判定
だけをヘルパーに切り出しているのはそのため。

**stale検出時の分岐:**

| 条件                            | 判定                     | 処理                                                                 |
| ------------------------------- | ------------------------ | -------------------------------------------------------------------- |
| pushInFlightAt あり & 1時間以内 | Pushは成功していた       | SHA更新のみ + フラグクリア（スナップショット・ダーティは変更しない） |
| pushInFlightAt あり & 1時間超過 | フラグが古すぎる（異常） | フラグクリア、通常のstale処理                                        |
| pushInFlightAt なし             | 通常のstale              | 従来通りの処理                                                       |

**なぜSHA更新のみでスナップショットを更新しないか:**

Push API呼び出し後〜スリープ前にユーザーが追加編集した場合を考慮。スナップショットを現在の状態で更新すると、push時点で送信されていない編集がベースラインに吸収され、次回pushで送信されなくなる。SHA更新のみにすることで、追加編集がダーティとして残り、次回pushで正しく送信される。push済みの内容との差分がなければno-op pushになるため安全。

**up_to_date時の処理:**

Staleチェックがup_to_dateを返した場合（PushがGitHubに届かなかった場合）、pushInFlightAtフラグがあれば安全にクリアする。

**フラグの有効期限:**

1時間。クラッシュやバグでフラグが永続化されても、1時間後には無視される。

### Pushハング検出（visibility 復帰時）

#204/#205: スマホで Push 中にスリープすると、`fetch` の Promise が pending のまま戻らず、`pushToGitHub` の `finally` まで到達できず `isPushing` が `true` のまま固まることがある。これを 2 段で救う。

1. **Phase A: `pushToGitHub` 内で `Promise.race` による 30 秒タイムアウト**（`PUSH_TIMEOUT_MS`）
   - タイムアウト時は warning トースト（`toast.pushTimeout`, E-5101）を出して `return`
   - `isPushing` は `finally` で `false` に戻り UI ロックは解除される
   - `pushInFlightAt` は意図的に**残し**、`observeOrphanPush()` で遅延結果を観測する（#235、次節）。ページリロード等で観測が消えた場合も、次回 stale check の `tryRescueStalePush` が保険として救済する

2. **Phase B: `visibilitychange` 復帰時のハング検出**（`PUSH_HANG_THRESHOLD_MS = 60s`）
   - `isPushing === true` かつ `pushInFlightAt` の経過 > 60 秒なら、JS タイマーが
     バックグラウンド停止して Phase A タイムアウトすら発火しなかったケースとみなし、
     `isPushing` を強制 `false` にして `appState.pushHangRecovered = true` を立てる
   - `pushInFlightAt` は残す（次の stale check で救済 or push-hang ダイアログへ）

### タイムアウト後の orphan Push 観測（#235）

Phase A のタイムアウトが着地の手順（`commitTree`）に入ったあとなら、`executePush` の fetch チェーンは生きており（入る前なら #433 で打ち切るので orphan にならない）、遅れて完走するとリモート ref を更新する（orphan Push）。遅れて 422（#387。先に他の端末が着地していた）を受けた場合は、失敗として扱うだけで `lastKnownCommitSha` は動かさない（フラグだけ解除。次の Push の stale 判定が先着を取り込む）。従来はこの結果を誰も観測せず「次回 stale check での救済」だけに頼っていたため、

- **遅延成功**: リモート HEAD が orphan のコミットになったのに `lastKnownCommitSha` は更新されず、`pushInFlightAt` も後続 Push の応答時に消されるため、以降の stale check が毎回 stale になり衝突ダイアログが出続けた（#235 の主症状）
- **遅延失敗**: 誰も catch せず unhandledrejection

という2つの穴があった。現在は race に負けた `executePush` の Promise に `observeOrphanPush(pushPromise, stamp)`（`src/lib/actions/git.ts`）で continuation を接続し、settle した瞬間に結果を反映する:

- **遅延成功（スロット一致）**: `pushInFlightAt` スロットが自分の stamp のまま（= 後続 Push は挟まっていない通常ケース）なら、`lastKnownCommitSha` を戻り値の commitSha に追従・`isStale = false`・成功トースト（`toast.pushLateSuccess`、ja/en）でタイムアウト通知を上書き。この場合に追従してよいのは、settle した瞬間のリモート HEAD がこのコミットで確定しているから（fast-forward で着地済み。遅れて届いた場合に他の端末が先に進んでいれば 422 になり、この分岐ではなく失敗側に入る。ローカルは全リーフを保持しており Push は毎回全ツリーを送るため、次の Push でリモートの内容も復元される）。ただし別 Push が進行中（`isPushing || isPushingBackground`）ならトーストは出さない（進行中 Push の sticky トースト `toast.pushInProgress` を消さないため。SHA 反映は行う）
- **遅延成功（スロット不一致）**: 後続 Push が挟まった兆候。settle 順 ≠ ref 更新順があり得る（orphan の ref 更新 → 後続 Push B 成功 → orphan のレスポンス到着、の順だと盲目追従で `lastKnownCommitSha` が shaB → shaA に逆流し偽 stale が出る）ため盲目追従せず、`executeStaleCheck` を 1 回走らせて実リモート HEAD を確認する。stale かつ remoteCommitSha が orphan の commitSha と一致する（= リモート HEAD が自分の送ったコミットと確認できた）場合のみ `lastKnownCommitSha` を揃える。一致しない stale（第三者のコミットがリモート HEAD）は、揃えると真正な divergence を隠して次の Push が無警告上書きになるため何もせず、通常の stale フロー（次回チェック → ダイアログ）に委ねる。up_to_date なら何もしない。check_failed / 例外なら何もせず次回の定期チェックに委ねる
- **遅延失敗 / reject**: warn ログのみ（reject 経路は unhandledrejection の解消も兼ねる）
- いずれの場合も `pushInFlightAt` は「自分が設定した stamp と一致する場合のみ」クリアする（**guarded clear**。後続 Push が設定した救済マーカーを壊さないため）
- **リポ一致ガード**: `pushInFlightAt` / `lastKnownCommitSha` / `isStale` はいずれも「現在リポ」のスロットが対象のため、settle 時にリポが切り替わっていたら warn ログのみで全書き込み（SHA・isStale・トースト・フラグ）をスキップする（新リポの同期状態に旧リポの SHA を混入させない）。旧リポ側の `pushInFlightAt` は残るので、旧リポに戻ったときの `tryRescueStalePush`（下記の第2段）が救済する

救済は**2段構え**: 第一義はこの orphan 継続観測で、ページリロード等で continuation ごと消えた場合の保険として、従来どおり次回 stale check の `tryRescueStalePush` でも救済される。

### Pushハング復旧後のユーザー判断（push-hang ダイアログ）

`pushHangRecovered` が立った状態で stale check の結果に応じて分岐する:

- `up_to_date` → `applyStaleResult` が `pushInFlightAt` をクリア（裏で Push が成功していた、救済成功）
- `stale` → `resolveConflict({ kind: 'push-hang' })` 。他の経路と同じく3方向比較を通し、重ならなければ聞かずにマージして Push をやり直す。競合・判定不能なら 3 択 (`pull` / `push` / `cancel`)。解決の間は `isPushing` を立て、Push / Pull を呼ぶ前に finally で落とす（他の同期中・競合の解決中ならダイアログを出さない。解決中は visibility 復帰時のハング検出もしない。#321）
  - ボタン配置・並びは `stale-push` と同じ（pullFirst primary / pushOverwrite secondary / cancel）
  - 本文だけ `modal.pushHangRecovery`（「Push の応答が途切れたため状態が不明」）
  - 専用 UI を増やさず #200 の共通ヘルパーに乗せることで一貫性を保つ（#205）

### 設計思想

- **個人用アプリ**: 複数ユーザーの同時編集は想定しない
- **警告のみ**: ブロックせず、ユーザーの判断で上書き可能
- **ネットワークエラー時**: チェック失敗時はPushを続行（使い勝手優先）
- **fast-forward のみ（#387）**: ブランチ更新は `force` を使わない（#237 の force 維持を、先着の編集が黙って消えるため 2026-12-11 に覆した）。stale 判定と ref 更新の間に他の端末が着地した場合（ref 読み取りより後に着地したものに限る。それ以前の窓は残る。github-api.md）は、422（本文は `Update is not a fast forward` か `Reference cannot be updated`。#422）で拒否され、取得し直して stale と同じ流れ（自動マージ → 再 Push、できなければ 3 択ダイアログ）に回る
- **定期チェック**: 5分間隔でサイレントにチェック、stale時のみUI通知
- **Push飛行中検出**: スリープによるレスポンス消失を検出し、誤staleを防止
- **Pushハング復旧**: 30 秒タイムアウト + visibility 復帰時の強制解除 + 共通 3 択 (push-hang) で UI ロックを永続化させない
- **orphan Push 観測**: タイムアウト後の遅延結果を settle 時に反映し、誤stale の温床を塞ぐ（#235）

### #206: 2 段階 Push と pushInFlightAt の責務関係

`pushToGitHub()` は preflight phase（`isPushing=true`）と background phase（`isPushingBackground=true`）に分かれた。`pushInFlightAt` は **両フェーズを通じて 1 つの「現在飛んでいる Push」を示す共通フラグ**として機能する。

| フラグ                | 意味                                                                                                                                                                                                                                                                |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `isPushing`           | preflight phase（IME flush / stale check / 競合ダイアログ）。UI ロック・編集不可                                                                                                                                                                                    |
| `isPushingBackground` | background phase（HTTP 送信中）。編集再開可・別 Push/Pull はロック                                                                                                                                                                                                  |
| `pushInFlightAt`      | 「Push 開始時刻」。preflight phase 終端で `Date.now()` を立てる。background phase の正常終了で消費し、タイムアウト時は、着地の手順の前なら打ち切ってその場で消費（#433）、入っていたら残して orphan 観測（#235）の settle または次回 stale check の救済で消費される |

#### 救済機構との整合

- visibility resume 時の hang 検出（`handleVisibilityChange`）は **`isPushing.value || isPushingBackground.value`** の両方を見る
- 両フェーズいずれでハングしても `pushInFlightAt` の経過時間で検出 → 両フラグを `false` に戻し `pushHangRecovered = true` を立てる
- 直後の stale check で `applyStaleResult` が `up_to_date` を見れば「裏で Push が成功していた」として救済、`stale` なら push-hang ダイアログへ
- 30 秒タイムアウトは background phase の `Promise.race` 内で発火し、`isPushingBackground=false` で UI ロックを解除する（`pushInFlightAt` は意図的に残し、`observeOrphanPush` が遅延結果を観測する。#235）

詳細は [`push-pull.md`](./push-pull.md) の #206 節を参照。

---
