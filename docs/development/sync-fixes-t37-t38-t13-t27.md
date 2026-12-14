# 同期の不具合 4 件の調査と実装結果（T37・T38・T13・T27）

Refs #360。kako-jun の決定（#360 のコメント、2026-12-10）で、「GitHub で動いている今の動きが仕様」の例外として、次の 4 件を不具合として直した。T32（#316、Push 直後の ref が古い）は直さず、今の動きを固定するテストだけにする。

この文書は 2 層でできている。

1. **修正前の調査**（`efc1887` 時点の origin/main）: 4 件それぞれの「現状・決定した新しい挙動・修正案・テスト項目」。本文中の行番号・「今の動き」は、すべて**修正前（efc1887）の位置と挙動**である。修正後は行がずれており、挙動も下の「実装結果」のとおり変わっている。
2. **実装結果**（次節）: 4 件の PR（#366〜#369、すべて main にマージ済み）で実際に入った挙動と、調査書からの違い。

| 番号 | 修正前の動き                                                             | 決定した新しい動き                                 | 実装 PR |
| ---- | ------------------------------------------------------------------------ | -------------------------------------------------- | ------- |
| T37  | 手動 Push は、リモートの状態が取れなくても（`check_failed`）続ける       | エラーにして中止する。人がもう一度押す             | #367    |
| T38  | `lastKnownCommitSha` が null なら、リモートに中身があっても `up_to_date` | 一度も同期していなければ Push させない。まず Pull  | #369    |
| T13  | 並び順（order）を双方が変えたら、リモートの順を採る                      | リモートを取り込んだあとは、ローカルの順が常に勝つ | #366    |
| T27  | 「手元に未 Push の変更あり」で Pull を選ぶと、全部上書き                 | 衝突した最小範囲だけ上書き                         | #368    |

この文書自体はコードを変えない（調査と記録だけ）。元の所見は `docs/development/test-matrix.md`（PR #363）の C18・R4・R10・R11・S11・S13 と T13・T27・T37・T38 にある。GitLab 側の前提（HTTP ステータスの正規化・`empty_repository` の分類など）は `docs/development/sync/gitlab-parity.md`（PR #362）に統合してある。

## 実装結果

マージ順は T13（#366）→ T37（#367）→ T27（#368）→ T38（#369）。各 PR は ①今の挙動を固定する特性化テスト → ②新しい挙動のテスト → ③修正、の順にコミットした。

### T13（#366）: 並び順は手元優先

実装は調査書どおり。親（ノートなら親ノート、リーフなら所属ノート）ごとに、基準と手元の相対順を比べ、手元が並べ替えていればその順を採り、リモートで増えた・移された項目を末尾に足して 0 から振り直す。並べ替えていなければ従来どおり。

- 並べ替えのみの変更も dirty になる（自動マージの反映後、結果の並びがリモートと違えば `isStructureDirty` を立てる。home・アーカイブとも）。
- レビュー対応で追加した規則: 同順位は ID で決める（実行環境や入力の並びで結果が変わらないように）、入力（手元・リモートの配列）を書き換えない、移動で重複した order は振り直す。

### T37（#367）: 手動 Push も `check_failed` で中止

調査書からの違いが大きい。

- 調査書は、中止時の文言を「`invalidToken`／`repoNotFound` などから選ぶ」案だった。実装は**旧 `pushAllWithTreeAPI` の割り当てに揃えた**（旧 Push は 401・404 とも `repoFetchFailed`。GitHub の挙動が変わる範囲を最小にするため）。
- 中止トーストのコードは、リポ取得の失敗が E-1002、ブランチ取得の失敗が E-1005、レート制限が E-1001／E-1003、設定不正が E-1018、通信例外が E-1017。原因を特定できないときだけ新文言 `toast.pushAbortedCheckFailed`（E-5003）。
- `stale-check-failure.ts` を新規に作り、中止時の文言とコードを選ぶ。`fetchRemoteHeadSha` の失敗結果に HTTP ステータスとレート制限情報を添える（stale 判定そのものには使わない）。
- 旧送信側との一致を parity テスト（`stale-check-failure.parity.test.ts`）で固定した。
- `modal.pushNeedsNetwork` を「Pull もネットワークが要る」に直した。
- 自動 Push は従来どおり黙って中止（診断ログ `push-aborted-check-failed` を追加）。自動マージ反映前の再判定が `check_failed` になった stale-push のダイアログは、「Push で上書き」を外す（Pull かキャンセルのみ）。

### T27（#368）: 「Pull で上書き」は衝突した範囲だけ

調査書との違い。

- **再比較が判定不能なら、全上書きにせず、手元を残して中止する**（`modal.pullOverwriteUnavailable`）。調査書は「今どおり全部上書き」だった。衝突の件数を見せたのに黙って全部消すことを避けるため。
- 置き換わる範囲は「衝突した項目と、それに連動する項目」。件数は**最初の 1 巡の衝突数**。重なりが 0 件のときの通知は `modal.pullOverwriteNoOverlap`。
- 衝突を解くと別の衝突が出る反復には上限を付けた。リモート自身が構造不整合のときも、上限で解けなければ判定不能として中止する。
- 本文の衝突はリーフ単位（下の「決定済み」参照）。

### T38（#369）: 一度も同期していなければ Push させない

実装は調査書どおり。

- SHA が null（または空文字）で、リモートに中身があれば `stale`（`localCommitSha: null`）。リモートが空（`empty_repository`）なら `up_to_date` のまま（最初の Push は通る）。
- 手元が `complete` なら、基準を「空」として 3 方向比較する。それ以外で自動反映できないときは、全経路で「Push で上書き」を出さない（Pull かキャンセルのみ。本文は専用の `modal.neverSynced`）。

## 用語

- **stale 判定**: リモートの最新コミット（HEAD）と、手元が最後に同期したコミット（`lastKnownCommitSha`）を比べること。結果は `stale`（リモートが進んだ）・`up_to_date`・`check_failed`（取れなかった）の 3 つ。
- **3 方向比較（自動マージ）**: 最後に同期したコミット（基準）・手元・リモートの 3 つを比べて、両方の変更を取り込めるか調べること（`sync/three-way-merge.ts`）。
- **resolveConflict**: 競合の全経路の共通入口（`actions/conflict-resolve.ts`）。3 方向比較で取り込めれば聞かずに反映し、だめならダイアログを出す。
- **完全性（completeness）**: 手元の内容が Pull で全件そろったことがあるか（`stores/local-completeness.ts`）。`complete`／`incomplete`（欠けうる）／`unknown`（記録なし）。

---

## T37: 手動 Push がリモートの状態を取れなくても続く

> 以下 T37〜T27 の各節は「修正前の調査（efc1887 時点）」。行番号・「今」は修正前のもの。実際の挙動は上の「実装結果」を見る。

### 現状

- stale 判定は `actions/git-push.ts:254` の `executeStaleCheck`。中身は `api/sync.ts:208-236` の `checkStaleStatus` で、`api/github.ts:1108-1139` の `fetchRemoteHeadSha` が `settings_invalid`／`auth_error`（401・403）／`network_error`（その他の失敗・例外、リポの 404 もここ）を返すと `check_failed` になる。
- `git-push.ts:256-260`: `check_failed` で中止するのは無人の自動 Push（`unattended`）だけ。手動 Push は進む（`git-push.ts:332` のコメント「手動 Push は『押した』意思を尊重する」）。
- 手元が完全（`complete`）なら確認なしで `executePush` に入る。完全でなければ `git-push.ts:295-297` で確認に回り、3 方向比較は `remoteStateUnknown`（`conflict-merge.ts:242-244`）になってダイアログが出る。そこで「Push で上書き」を選ぶと続く（本文に `modal.pushNeedsNetwork` が添えられる、`docs/development/sync/push-pull.md:447`）。
- 送信側（`api/github.ts` の `pushAllWithTreeAPI`）は、送る直前に ref を読み直してそれを親にし（392-447 行）、全ファイルを明示した tree を作り（677 行、`base_tree` なし。#426 で送り方は `base_tree` ＋差分になったが、できる tree は同じ）、ref を更新する（759 行。当時は `force: true`。#387 で force なしの fast-forward のみに変更）。親を読み直すので履歴は残るが、**中身は手元の全体で置き換わる**。stale 判定が一時的に失敗して送信だけ通ると、他の端末の変更が消える。

**続ける理由（記録）**:

- `docs/development/sync/stale-detection.md:31`「`check_failed` を返すことで Pull/Push 処理が続行され、適切なエラーメッセージ（『トークンが無効です』『リポジトリが見つかりません』）が表示される」。つまり**具体的なエラー文を出すため**に下流へ流していた。
- #235（`git-push.ts:124-131` のコメント）で、無人の自動 Push だけを中止する形にした。手動は「押した意思を尊重」。
- 他の端末の変更を守る意図での「続ける」ではない。上書きの危険には触れていない。

### 決定した新しい挙動

リモートの状態が取れなければ、手動 Push もエラーにして中止する。人が再操作する。ネットが戻るまでの編集はオフラインノートに書く。

### 影響する経路

（修正前の入口。実装後の確認: どの経路も呼び直しを含め `git-push.ts` の stale 判定を通るので `check_failed` で中止になり、表の「修正後」の列のとおりになった。自動マージ前の再判定の穴は `conflict-resolve.ts` で塞いだ。）

| 経路                          | 入口                                              | 今                           | 修正後                     |
| ----------------------------- | ------------------------------------------------- | ---------------------------- | -------------------------- |
| 手動 Push                     | `pushToGitHub()`                                  | 続ける                       | 中止＋エラー文             |
| 自動 Push                     | `app-state.svelte.ts:1360`（`unattended`）        | 黙って中止（#235）           | 変えない                   |
| 自動マージ後の Push やり直し  | `git-push.ts:315`・`app-state.svelte.ts:1149`     | 呼び直した Push の判定に従う | 同じ（呼び直しの中で中止） |
| 「Pull を先に」→ Pull → Push  | `git-push.ts:319-325`                             | Pull 後の手動 Push が続く    | 中止（Pull 側は今のまま）  |
| pull-dirty の「Push を先に」  | `git-pull.ts:225-231`                             | 手動 Push が続く             | 中止                       |
| ハング復旧の「Push で上書き」 | `app-state.svelte.ts:1144-1146`                   | 手動 Push が続く             | 中止                       |
| 起動時                        | startup-dirty は Push を出さない（`disablePush`） | 関係なし                     | 関係なし                   |
| アーカイブ移動の後            | 移動は手元だけ。送るのは手動／自動 Push           | 上と同じ                     | 上と同じ                   |

もう 1 か所: `conflict-resolve.ts:102-104`。自動マージの反映前にリモートか手元が変わると stale 判定からやり直す。そこで `check_failed` になると `remoteStateUnknown` のダイアログが出て、stale-push では「Push で上書き」を選べ、`git-push.ts:330` からそのまま送信に進む（Push の入口の判定は通過済み）。ここも塞がないと T37 が残る。

### 中止で困る正しい使い方は無いか

| 場面                             | 今の判定                                                      | 修正後                                | 判断                                                                       |
| -------------------------------- | ------------------------------------------------------------- | ------------------------------------- | -------------------------------------------------------------------------- |
| 初回・空のリポ（ref が 404/409） | `empty_repository` → `up_to_date`（`sync.ts:226-228`）        | 変わらない（`check_failed` ではない） | 困らない                                                                   |
| リポを作った直後                 | ref 404/409 なら空と同じ。リポ自体が 404 なら `network_error` | 中止                                  | 今でも送信側がリポの読み取りで失敗する（同じ API）。困らない               |
| オフラインから戻った直後         | 1 回目の判定が失敗しがち（#203）                              | 中止                                  | 再操作で通る。決定どおり                                                   |
| トークン切れ・権限不足           | `auth_error`                                                  | 中止                                  | 今でも送信は失敗する。エラー文だけ保てばよい（下記）                       |
| レート制限（403）                | `auth_error` に混ざる                                         | 中止                                  | 今は送信側が「LIMIT BREAK!」を出す。文言が変わらないよう対応が要る（下記） |

中止で失うのは「判定だけが一時的に失敗し、送信は通った」場合だけ。これはまさに上書きの危険がある場合なので、決定どおり止めてよい。**正当な使い方で困るものは見つからない**。気をつけるのはエラー文だけ。

実装後の実測: 空のリポ（ref 409）の初回 Push は中止されず通ること、401・404・レート制限・設定不正・通信断で旧送信側と同じ文言・コードが出ることを、テスト（`stale-check-failure.parity.test.ts` ほか）で確認した。困る使い方は出なかった。

### 副作用・リスク

- エラー文: 今は下流の送信が「トークンが無効です」「リポジトリが見つかりません」「LIMIT BREAK!」を出していた。中止にするとこれが出なくなる。`FetchHeadShaResult` は 403 のレート制限を `auth_error` に、リポの 404 を `network_error` にまとめてしまうので、`fetchRemoteHeadSha` が HTTP ステータスを結果に添え、中止時に既存の文言（`github.invalidToken`／`github.repoNotFound`／`github.rateLimited*`／`github.networkError`、設定不正は `github.tokenNotSet`・`github.invalidRepoName`）を選ぶ。新しい文言は「リモートの状態を確認できないため Push を中止しました」の 1 つで足りる（ja/en）。
- `modal.pushNeedsNetwork` は stale-push では出なくなる。pull-dirty（Pull 上書き／Push を先に）では残る。docs の該当行（`push-pull.md:71`・`:447`、`stale-detection.md:31`・`:40`）は #367 で直した（実施済み）。
- GitLab でも同じ: 判定と中止は `git-push.ts`（プロバイダに依存しない層）で行う。GitLab のレート制限は 429 なので、ステータスから文言を選ぶ表に 429 を入れておく。

### 最小の修正案（実施済み。#367。ただし文言の選び方は旧送信側に揃えた）

1. `git-push.ts:256-260`: `options?.unattended` の条件を外し、`check_failed` なら常に中止。手動のときだけエラーのトーストを出す（自動は今どおり黙る）。`recordDiag('push-aborted-check-failed', …)` を足す。
2. `api/github.ts` `fetchRemoteHeadSha`: `auth_error`／`network_error` に `httpStatus?` を添える（型は `types.ts:144-149`）。中止時の文言の選び分けに使う。
3. `conflict-resolve.ts`: 最後に使った stale 判定が `check_failed` で、`kind` が `stale-push` のときは、ダイアログの「Push で上書き」を出さない（`disablePush`）。`showConflictDialog` の型の重ね定義（`conflict-dialog.ts:54-55`・`294-298`）を stale-push にも `disablePush: true` を許す形に広げる。push-hang は「Push」を選ぶと手動 Push を呼び直す（そこで 1. が効く）ので不要。

変える場所は `git-push.ts`・`api/github.ts`（`fetchRemoteHeadSha` のみ）・`types.ts`・`conflict-resolve.ts`・`conflict-dialog.ts`・i18n 2 ファイル・docs 3 ファイル。規模は小。

### テスト項目

1. 今の挙動を固定（修正前に通る。修正の PR で期待値を反転する）
   - 手動 Push・完全・`check_failed`（`network_error`）→ `executePush` が呼ばれる。
   - 自動 Push・`check_failed` → `executePush` は呼ばれず、トーストも出ない。
   - 手動 Push・`unknown`・`check_failed` → ダイアログに Push が出て、選ぶと送信される。
2. 新しい挙動の失敗テスト（修正前は落ちる）
   - 手動 Push・完全・`check_failed` → `executePush` は呼ばれない。エラーのトーストが 1 回。`isPushing`・`isPushingBackground` は false に戻る。
   - `auth_error`（401）→ `github.invalidToken`、403＋レート制限ヘッダ → `github.rateLimited*`、リポ 404 → `github.repoNotFound`、429 → レート制限の文言。
   - 「Pull を先に」→ Pull 成功 → 呼び直した Push の判定が `check_failed` → 送信しない。
   - pull-dirty の「Push を先に」→ `check_failed` → 送信しない。
   - resolveConflict のやり直しで `check_failed` になった stale-push のダイアログに Push が無い。
   - 空のリポ（ref 409）→ 送信する（中止しない）。
3. 修正後に 1 の反転と 2 がすべて通る。自動 Push の既存テスト（#235）は変えずに通る。

---

## T38: 一度も同期していないのに Push できる

> 修正前の調査（efc1887 時点）。実装結果は冒頭の「実装結果」を見る。

### 現状

- `api/sync.ts:216-224`: `lastKnownCommitSha` が null なら、リモートに中身があっても `up_to_date`（コメント「まだ一度も Pull/Push していない → stale とは言えない」）。`docs/development/sync/stale-detection.md:25` も同じ。
- Push（`git-push.ts:254-297`）: `up_to_date` なので、手元が完全なら確認なしで送る。`unknown` なら確認に回るが、3 方向比較は基準が無く `baseUnavailable`（`conflict-merge.ts:245-247`）でダイアログになり、「Push で上書き」を選べる。
- Pull（`git-pull.ts:182-190`）: `up_to_date` かつ Pull 完了済み・完全なら「リモートに変更なし」で何もしない。**リモートに中身が増えていても取り込まない**。
- 定期の stale 判定（`stale-checker.svelte.ts:150-174`）: `up_to_date` なので自動 Pull も赤バッジも出ない。

### null になる状況（全部）

`lastKnownCommitSha` に値を書くのは次の場所だけ（`grep` で確認）。null を書くのは 2 と 7 だけ。

| #   | 状況                                                  | 場所                                                                                    | null のまま Push に届くか                                                                                                                                                                  |
| --- | ----------------------------------------------------- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | 初めて接続した（その端末・そのリポのスロットが無い）  | `stores/core-state.svelte.ts:210`（`getPersistedCommitSha`、`data/storage.ts:584-588`） | 届かない。起動時は null なら必ず full Pull（`app-state.svelte.ts:904-909`）。Pull が終わるまで `isFirstPriorityFetched=false` で `executePush` が E-5001 で止まる（`api/sync.ts:100-108`） |
| 2   | リポを切り替えた（そのリポを一度も開いていない）      | `stores/rehydrate.svelte.ts:129-130`                                                    | 届かない。切替で Pull が走る。完全性は `unknown` なので自動 Push も止まる                                                                                                                  |
| 3   | Pull が成功した（中身のあるリポ）                     | `git-pull.ts:459-462`                                                                   | 値が入る                                                                                                                                                                                   |
| 4   | **Pull が成功した（空のリポ）**                       | `api/github.ts:892-906`（空は `commitSha` なしで成功、`pull-base.ts:108-109`）          | **届く**。null のまま、完全性は `complete`                                                                                                                                                 |
| 5   | Push が成功した                                       | `git-push.ts:526-529`                                                                   | 値が入る                                                                                                                                                                                   |
| 6   | 自動マージの反映・Push の救済・orphan の追従          | `conflict-merge.ts:520`・`stale-checker.svelte.ts:138`・`git-orphan.ts:91,129`          | 値が入る                                                                                                                                                                                   |
| 7   | 永続化の effect（値が変わったら localStorage に書く） | `stores/persistence-effects.svelte.ts:42-47`                                            | null を書くのは値が null に変わったときだけ（= 2 の rehydrate 中はガードで書かない）                                                                                                       |

ほかの候補も確認した:

- **データ消去**: `clearAllData`（`data/storage.ts:1068-1076`）は IndexedDB の notes/leaves を空にするだけで、SHA には触らない。呼ぶのは Pull の中だけ。設定画面に全消去の機能は無い（`grep` で確認）。
- **トークンの変更**: SHA はリポ名ごとのスロットなので変わらない。
- **インポート**: `actions/io.ts:95-98` は初回 Pull 済みでないと動かず、SHA に触らない。
- **旧版からの移行**: SHA は `PerRepoState` に入っている（`data/storage.ts:101-120`）。旧版で記録が無ければ 1 と同じ（起動時に full Pull して入る）。完全性の記録（`pulledGen`）が古いと `unknown` になるだけ。
- **IndexedDB だけ消えた**: SHA は残る（`app-state.svelte.ts:919-933` は full Pull に倒す）。null にはならない。

**結論**: 「null のまま Push まで届く」のは実質 **4（空のリポを Pull した端末が、まだ一度も Push していない）** だけ。その間に別の端末がリモートに書くと、この端末の Push・Pull・定期判定がそれを見落とし、Push すると別の端末の中身が消える（T38 の実害）。1・2 は Pull が先に走るので届かない。

### 決定した新しい挙動

一度も同期していない状態で Push させない。初回接続はまず Pull。

### 空のリモート（最初の Push が正しい）の扱い

- リモートが空のまま（ref 404/409）なら、今どおり `up_to_date` で Push できる。最初の Push はこれで通る。
- 4 の端末（空のリポを Pull 済み）は「空の状態と同期済み」。SHA は null でも、基準は「空」と分かっている。これを「未同期」と同じに扱うと、手元のノートを送る道が無くなる（Push は止められ、Pull で上書きすると手元が消える）。そこで、**null かつ手元が完全（`complete`）なら、基準を「空」として 3 方向比較する**。双方が足したものは両方残り、同じ名前だけが競合になる。
  - 根拠: null を保ったまま `complete` になるのは、空のリポの Pull 成功（4）だけ。Push の成功（5）と中身のある Pull（3）は SHA を入れる。`complete` はタブごとのメモリの値で、別のリポに切り替えると記録から読み直す（`rehydrate.svelte.ts:115`）。
- null かつ完全でない（`unknown`・`incomplete`）なら「未同期」。Push は出さず、Pull を先にさせる。

### リポ切替・既存の利用者のデータ

- リポ切替（2）: 新しいリポの Pull が走る。空なら 4 と同じ扱いで Push できる。中身があれば SHA が入る。修正で止まる場面は無い。
- 既存の利用者で null のまま残っているのは、4 の端末（空のリポで使い始めて、まだ Push していない）だけ。修正後: リモートがまだ空なら今どおり Push できる。リモートに中身があれば、今は黙って上書きしていたところが「空を基準にした自動マージ」になり、両方残る。**突然 Push できなくなる端末は無い**（完全でない端末は、今も確認を経てからしか送れない）。

### 影響する経路

stale 判定を使う全経路が変わる: 手動・自動 Push（`git-push.ts:254`）、Pull（`git-pull.ts:175-176`）、起動時（`git-pull.ts` 経由。null のときは起動時の先行判定を飛ばす `app-state.svelte.ts:906-909` は変えない）、定期・復帰・オンライン復帰の判定（`stale-checker.svelte.ts:182`、`app-state.svelte.ts:1083,1196,1292`）、自動マージのやり直し（`conflict-resolve.ts:103`）。どれも判定の結果を見て動くだけなので、判定を直せば揃う。

### 副作用・リスク

- 定期判定で `stale` になる → 手元がきれいなら自動 Pull、変更があれば赤バッジ。望ましい変化。
- `tryRescueStalePush`（`stale-checker.svelte.ts:129-148`）: 空のリポへの最初の Push が時間切れになった場合、今は次の判定が `up_to_date` でフラグを捨てていた（`:165-171`）。修正後は `stale` になり、救済で SHA が揃う。改善。
- `StaleCheckResult` の `localCommitSha` は型の上ですでに `string | null`（`types.ts:156`）。受け側は `conflict-dialog.ts:96`（短縮表示、null 可）と `conflict-merge.ts:245-247` だけ。
- ダイアログの型: stale-push・push-hang で「Push を出さない」を許す必要がある（T37 の 3. と同じ変更）。
- GitLab でも同じ: 判定は `api/sync.ts`、比較は `conflict-merge.ts` で、どちらもプロバイダに依存しない。前提は、GitLab の実装が「空のプロジェクト（ブランチ無し）」を `empty_repository` に分類すること（第 2 段階の設計書 `gitlab-design.md` で確認する項目）。

### 最小の修正案

1. `api/sync.ts:216-224`: `lastKnownCommitSha` が null でリモートが `success`（中身あり）なら `{ status: 'stale', remoteCommitSha, localCommitSha: null }` を返す。空（`empty_repository`）は今どおり `up_to_date`。
2. `conflict-merge.ts:245-247`: 基準の SHA が null のとき、完全性が `complete` なら基準を空（notes/leaves 空・既定の metadata、アーカイブも空）として比べる。それ以外は今どおり `baseUnavailable`。
3. `conflict-resolve.ts`: stale 判定が `stale` で `localCommitSha` が null、かつ自動マージできなかったときは、stale-push・push-hang のダイアログに「Push で上書き」を出さない（Pull を先に／キャンセル）。
4. docs: `stale-detection.md:17-25` の null の扱い、`push-pull.md` の該当表（#369 で実施済み）。

規模は小〜中（本体 40 行ほど＋テスト）。

### テスト項目

1. 今の挙動を固定
   - `checkStaleStatus(null)`＋リモート `success` → `up_to_date`。
   - 空のリポを Pull 済み（null・`complete`）→ 別の端末が Push 済み → 手動 Push で確認なしに `executePush`。
   - 同じ状態で Pull → 「リモートに変更なし」で取り込まない。
2. 新しい挙動の失敗テスト
   - `checkStaleStatus(null)`＋`success` → `stale`、`localCommitSha: null`。`empty_repository` → `up_to_date` のまま。
   - null・`complete`・リモートに別の端末のノート → 手動 Push は自動マージ（双方のノートが残る）してから送る。同じ名前のノートがあれば競合のダイアログ。
   - null・`unknown`・リモートに中身 → 手動 Push のダイアログに Push が無い。自動 Push は送らない。
   - 同じ状態で定期判定 → きれいなら自動 Pull、変更ありなら赤バッジ。
   - null・空のリポ → 手動 Push は今どおり送る（最初の Push）。
   - 空のリポへの最初の Push が時間切れ → 次の判定で救済され SHA が揃う。
3. 修正後に 1 の反転と 2 が通る。

---

## T13: 並び順を双方が変えると、リモートの順になる

> 修正前の調査（efc1887 時点）。実装結果は冒頭の「実装結果」を見る。

### 現状

- `sync/three-way-merge.ts:355,386`（ノート）・`:435,471`（リーフ）: 項目ごとに `pick3(base, local, remote)` で order を選び、双方が別の値に変えていたら `r.order`（リモート）を採る。競合にはしない（冒頭のコメント `:13-14`）。
- 最後に `order` で並べ直す（`:543-544`）。同じ値どうしは配列の順（`orderedIds`、`:552-564`。ローカル → リモート → 基準の出現順）。
- order の決まり（不変条件）は「同じ親の中での並び」（`docs/development/data-model.md:42,56`）。新規作成は末尾（`data/notes.ts:66`・`data/leaves.ts:68`、件数）、削除は詰め直し（`data/notes.ts:183-186`・`data/leaves.ts:209-211`）、ドラッグは 0 から振り直し（`navigation/drag-drop.ts:54-79`）、移動は最大値＋1（`actions/move.ts:169,257,425,475`）。重複や欠番は禁止されていない（並べ替えの鍵にすぎない）。
- Push の metadata.json の order は、送るノート・リーフの `order` から作る（`api/github/push-tree.ts:71,86`）。

**項目ごとの選び方の問題**（コードから導いた例）: 基準 A0 B1 C2、手元で A と B を入れ替え（B0 A1 C2）、リモートで B と C を入れ替え（A0 C1 B2）。A は手元だけが変更 → 1、B は双方 → リモートの 2、C はリモートだけ → 1。結果は A1 C1 B2 で、どちらの意図とも違う並びになり、値も重なる。

**もう 1 つの問題（調査で見つけた）**: 並び順だけの違いは「未 Push の変更（dirty）」として検出されない。`stores/dirty-tracking.ts` の `detectDirtyIds` は名前・場所・バッジ・本文・追加・削除しか見ず、並べ替えは `isStructureDirty`（`pane-actions-factory.svelte.ts:162,199`）で印を付ける。自動マージの反映（`conflict-merge.ts:523`）の `refreshDirtyState` は、ほかに dirty が無ければ `isStructureDirty` を下ろす（`dirty-tracking.ts:353-356`）。そのため、**手元の並べ替えをマージで残しても、ほかの変更が無いと dirty が消えて Push されず、次の自動 Pull でリモートの順に戻る**。リモートが並び順を触っていない場合（今でも手元の順が残る場合）にも起きる。T13 を直すには、ここも直す必要がある。

### 決定した新しい挙動

リモートを取り込んだあとは、手元の並び順が常に勝つ。リモートで増えたものは末尾に足す。

### 規則の案（親ごとにまとめて決める）

項目ごとではなく、**同じ親（ノートなら親ノート、リーフならノート）の並び全体**で決める。

1. マージ後のその親の中身について、基準と手元の両方にある項目の**相対順**（並べた ID の列）を比べる。違えば「手元が並べ替えた」。値の比較ではなく相対順にするのは、削除の詰め直しで値だけが変わったのを並べ替えと見なさないため。
2. 手元が並べ替えていない → 今どおり（`pick3`。リモートだけが並べ替えたらリモートの順）。
3. 手元が並べ替えた → 手元にもその親の中にある項目を手元の順で並べ、残り（リモートで足された・リモートでこの親へ移された項目）をリモートの順で末尾に足す。その親の order を 0 から振り直す（重なり・欠番が消える）。

他の規則との整合:

- 本文・名前・場所・バッジ: 今どおり（片側だけの変更はその側、双方が別の値なら競合）。並び順だけを手元優先にする。名前の表記は今も手元を採る（`pickName`、`:305-316`）ので方向が揃う。
- 追加・削除・移動: どの親に属するかは今の規則で決まり、並び順はその結果の親の中で決める。手元で削除した項目は並びに出ない。リモートで削除した項目も出ない。
- 競合がある場合は、並び順に関係なくマージしない（今どおり）。
- 他の経路: pull-dirty で「Pull 上書き」を選んだときは今は全部リモート（T27 の修正後は同じ `mergeWorld` を通るので、この規則が効く）。起動時（startup-dirty）・Push 前（stale-push）・ハング復旧も同じ `resolveConflict` → `mergeWorld` を通る。手元に変更が無い Pull は手元を持たないので、リモートの順のまま。アーカイブも同じ `mergeWorld`（`conflict-merge.ts:323-326`）。
- GitHub・GitLab: 純粋関数（`three-way-merge.ts`）と `conflict-merge.ts` だけの変更。プロバイダに依存しない。

### 副作用・リスク

- 手元の並べ替えが残るぶん、マージ後に dirty が残り、Push で手元の順がリモートに出る（狙いどおり）。
- 末尾に足す項目の順は「リモートの中での順」。リモートで先頭に足したノートも、手元が並べ替えていれば末尾に来る。決定どおり。
- 振り直しで、手元の他の項目の order 値も変わりうる（並びは変わらない）。Push の差分は metadata.json だけ。

### 最小の修正案

1. `three-way-merge.ts` `mergeWorld`: 項目を作った後・最後の並べ替えの前に、親ごとに上の規則で order を決め直す関数を 1 つ足す（ノート用・リーフ用に同じ関数を使う）。`pick3` による項目ごとの order はそのまま残し、「手元が並べ替えた親」だけ上書きする。冒頭のコメントと `:385`・`:471` のコメントを直す。
2. `conflict-merge.ts` `applyConflictMerge`: `refreshDirtyState()`（`:523`）の後で、反映した手元の並び（home・アーカイブ）がリモートの並びと違えば `isStructureDirty = true` にする（並べ替えの操作と同じ印）。
3. docs: `push-pull.md` の自動マージの表（#366 で実施済み）、`test-matrix.md`（PR #363）の C18・G17（#363 側で追従済み）。

規模は小〜中（本体 50 行ほど＋テスト）。

### テスト項目

1. 今の挙動を固定
   - 基準 A0 B1 C2、手元 B0 A1 C2、リモート A0 C1 B2 → 結果の order が A1 C1 B2（いまの項目ごとの選び方）。
   - 手元が並べ替えだけ、リモートが別のリーフの本文だけ → マージ後 `isDirty` が false になる（並べ替えが失われる今の不具合を固定）。
2. 新しい挙動の失敗テスト
   - 上の例 → B A C（手元の順）、order 0・1・2。
   - 手元が並べ替え、リモートが同じ親にノート D を追加 → 手元の順の末尾に D。
   - 手元は削除だけ（詰め直しで値が変わる）、リモートが並べ替え → リモートの順（手元は並べ替えていない扱い）。
   - リモートでこの親に移されたリーフ → 末尾。手元でこの親から出したリーフ → 並びに出ない。
   - アーカイブでも同じ。
   - 手元が並べ替えだけ → マージ後も `isDirty` が true、Push で手元の順が送られる。
3. 修正後に 1 の反転と 2 が通る。名前・本文・競合の既存テスト（`three-way-merge.test.ts`・`conflict-merge.test.ts`）は変えずに通る。

---

## T27: 「手元に変更あり」で Pull を選ぶと全部上書き

> 修正前の調査（efc1887 時点）。比較できなかったときの扱いは実装で変わった（冒頭の「実装結果」を見る）。

### 現状

- 入口: `git-pull.ts:192-246`。手元に未 Push の変更があると `resolveConflict({ kind: 'pull-dirty' | 'startup-dirty' })` を呼ぶ。自動マージできればそれで終わる。できなければダイアログ（「Pull で上書き」／「Push を先に」／キャンセル。起動時は Push なし、`conflict-dialog.ts:263-277`）。
- 「Pull で上書き」（`resolution === 'pull'`、`:246`）を選ぶと、普通の Pull と同じ道に入る: `createBackup()`（`:303`）→ `clearAllData()`（`:324`）でキャッシュを空に → メモリを空に（`:325-336`）→ リモートから全件読み直し → ベースラインもリモートに（`:465`）。
- **上書きの範囲は全部**。衝突したリーフだけでなく、衝突していない手元の編集・手元で足したノートとリーフ・手元の削除・並べ替え、アーカイブを使っている端末では手元のアーカイブの変更（`:267-282` で同じコミットから読み直す）も消える。オフラインノートは別の保存場所なので消えない（ADR-0004）。
- **バックアップ**: `createBackup`（`data/storage.ts:1309-1327`）は IndexedDB の home の notes/leaves をメモリに写すだけ。Pull が**失敗したとき**だけ書き戻す（`git-pull.ts:536-570`）。成功したら捨てる。アーカイブは写さない。成功後に手元の変更を取り戻す手段は無い。
- 経路: pull-dirty（Pull ボタン・予約 Pull）・startup-dirty（起動時）のほか、stale-push と push-hang の「Pull を先に」も `pullFromGitHub` を呼ぶので、2 回目のダイアログ（pull-dirty）を経て同じ道に入る（`git.test.ts:3304-3316` がこの 2 回のダイアログを固定している）。

### 全部上書きになっている理由

- ADR-0001（GitHub を唯一の正とする）: 「Pull 成功時は毎回、IndexedDB を全削除してから GitHub 由来のデータで全再構築する」。Pull は「キャッシュを捨てて作り直す」操作として作られ、手元の変更を一部残す道がそもそも無かった。
- ダイアログの「Pull で上書き」は、その全部捨てる Pull に入る入口として足された（`conflict-dialog.ts:239-242` のコメント「pull すると失う」）。
- 衝突した範囲を知る手段（3 方向比較、#321・#333）は後から入った。その時点で「Pull で上書き」の中身は変えなかった。**意図して全部にしたという記録は無い**（Issue・ADR・コメントを見た範囲）。最小範囲にする技術的な障害も書かれていない。

### 衝突した最小範囲だけ上書きにできるか

**できる場合が多い。難しくない**。ただし、3 方向比較ができた場合（ダイアログが「競合 N 件」を出している場合）に限る。

- 3 方向比較が `conflicts` を返した場合: どの項目が衝突したかが分かっている。衝突した項目だけをリモートの状態にし、他は今の自動マージと同じに取り込めばよい。反映は既存の `applyConflictMerge`（リモートが変わっていないか・手元が変わっていないかを確かめ、IndexedDB に先に保存し、ベースラインと SHA をリモートに揃える）をそのまま使える。
- 3 方向比較ができなかった場合（`unavailable`: リモートの状態が取れない・基準のコミットが無い・手元が欠けうる・記録が無い・手元が空・tree が大きすぎる・レート制限・時間切れ など）: どこが衝突しているか分からない。**この場合は今どおり全部上書き**にするしかない。手元が欠けうるときに部分的に残すと、欠けた分がリモートからの削除に見えるため（#321・#332 で避けてきたもの）。

### 「衝突した項目をリモートにする」規則の案（項目単位）

衝突の種類ごとに、関わった項目を**リモートの状態**（リモートにあればリモートの版、無ければ無し）にする。

| 衝突                                       | どうなるか                                                   |
| ------------------------------------------ | ------------------------------------------------------------ |
| 本文（同じ行を双方が編集）                 | そのリーフをリモートの版に（下の質問 1）                     |
| 片側削除・他方編集                         | リモートで削除 → 消える。手元で削除 → リモートの版が戻る     |
| 名前・場所・バッジ                         | その項目をリモートの値に                                     |
| 同じ場所に同じ名前                         | 関わった項目をリモートの状態に。手元だけで足したものは消える |
| 構造（削除されたノートへの追加・移動など） | 関わった項目をリモートの状態に                               |

項目をリモートの状態にすると、別の同名衝突や構造の衝突が新たに起きることがある。そのときは関わった項目を同じくリモートの状態にして繰り返す。リモートそのものには衝突が無いので、必ず終わる（最悪でも全部リモート＝今と同じ）。

衝突していない手元の変更は残り、「リモートに対する未 Push の変更」として dirty のまま残る（今の自動マージと同じ）。手元が完全なら自動 Push で送られる。

### 副作用・リスク

- 「Pull で上書き」を選んだ後も dirty が残る（今は Pull 後にきれいになる）。手元の残りが自動 Push で出ていく。ダイアログの文言とトーストで「衝突した N 件をリモートの内容にしました。他の手元の変更は残っています」と知らせる必要がある（ja/en の文言 2〜3 個）。全部上書きになる場合（比較できなかった場合）は、その旨をダイアログに出す。
- ダイアログを出してから選ぶまでに時間がたつ。選んだ時点で比較をやり直し（リモートの最新で）、その結果で反映する。やり直しで比較できなくなったら全部上書き（今どおり）。
- 対象は pull-dirty と startup-dirty の「Pull で上書き」だけにする。stale-push・push-hang の「Pull を先に」は今どおり `pullFromGitHub` を呼び、2 回目のダイアログ（pull-dirty）で同じ規則が効く。1 回目のダイアログの動きは変えない。
- GitHub・GitLab: 規則は `three-way-merge.ts`、比較と反映は `conflict-merge.ts`・`conflict-resolve.ts`。プロバイダに依存しない。

### 最小の修正案

1. `three-way-merge.ts`: `MergeConflict` に項目の `id` を足す（今は表示用の `path` だけ）。`mergeWorld` に `preferRemote` の指定を足し、上の規則で衝突を解いた結果を返す（指定が無ければ今どおり）。
2. `conflict-merge.ts`: `analyzeConflictMerge` に同じ指定を通し、`mergeable` の計画を返す。
3. `conflict-resolve.ts`: ダイアログで `pull` が選ばれ、`kind` が pull-dirty か startup-dirty なら、比較をやり直して（`preferRemote`）反映する。反映できたら `'merged'` を返す（呼び出し側の `git-pull.ts:207-224` はそのまま「Pull 完了」として扱う）。比較できなければ今どおり `'pull'`（全部上書き）。
4. `conflict-dialog.ts`・i18n: 「Pull で上書き」の説明を、比較できたとき（衝突した分だけ）とできなかったとき（全部）で分ける。完了のトースト。
5. docs: `push-pull.md` の pull-dirty の節、`data-model.md`・ADR-0001 に追記（Pull で手元を一部残す場合がある）。

規模は中（本体 100〜150 行＋テスト）。T13 と同じ `mergeWorld` を触るので、T13 の後に出す。

### テスト項目

1. 今の挙動を固定
   - pull-dirty・競合あり（リーフ X の本文）・手元で別のリーフ Y も編集・手元でリーフ Z を追加 → 「Pull で上書き」→ X・Y・Z の手元の変更がすべて消え、`isDirty` が false。
   - 同じ流れで Pull が成功したとき、バックアップは書き戻されない。失敗したときは書き戻される。
2. 新しい挙動の失敗テスト
   - 同じ状態 → X はリモートの版、Y の編集と Z は残り、`isDirty` が true、SHA はリモート。
   - 片側削除・他方編集、名前の衝突、同名衝突（手元だけで足した同名のリーフが消える）、構造の衝突、それぞれ規則どおり。
   - 衝突を解いたら別の同名衝突が出る組み合わせ → 繰り返して収まる。
   - 比較できない（`baseUnavailable`・`completenessUnknown`・`remoteStateUnknown`）→ 今どおり全部上書き。
   - 選んだ時点でリモートが進んでいた → 最新で比べ直して反映。
   - 起動時（startup-dirty）でも同じ。アーカイブを使っている端末でも同じ。
   - stale-push の「Pull を先に」→ 2 回目のダイアログで「Pull で上書き」→ 衝突分だけ。1 回目のダイアログの選択肢は変わらない。
3. 修正後に 1 の反転と 2 が通る。

---

## GitHub と GitLab で同じ論理になるか

4 件とも、変える場所はプロバイダに依存しない層だけ。

| 件  | 変える場所                                                                                   | プロバイダ側に要る前提                                                                                              |
| --- | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| T37 | `actions/git-push.ts`・`conflict-resolve.ts`・`conflict-dialog.ts`（判定の結果を見て止める） | `fetchRemoteHeadSha` が取得失敗を `check_failed` 系に分類し、HTTP ステータスを添えること。GitLab のレート制限は 429 |
| T38 | `api/sync.ts`（`checkStaleStatus`）・`conflict-merge.ts`・`conflict-resolve.ts`              | 空のプロジェクト（ブランチ無し）を `empty_repository` に分類すること。空の Pull が `commitSha` なしで成功すること   |
| T13 | `sync/three-way-merge.ts`・`conflict-merge.ts`                                               | なし（純粋関数）                                                                                                    |
| T27 | `three-way-merge.ts`・`conflict-merge.ts`・`conflict-resolve.ts`・`conflict-dialog.ts`       | `fetchCommitSnapshot` が GitLab でも同じ形の内容を返すこと（第 2 段階の設計の範囲）                                 |

`fetchRemoteHeadSha`（`api/github.ts:1108-1139`）は通信を `createHostingProvider` で組み立てるが、HTTP ステータスの解釈（401/403/404/409）はこの関数の中にある。GitLab を足すときはこの解釈をプロバイダ側に寄せる（`gitlab-design.md` の範囲）。この文書の修正は、その前でも後でも同じ形で入る。

上の表の「プロバイダ側に要る前提」（HTTP ステータスの正規化、`empty_repository` の分類、`fetchCommitSnapshot` の形）は、`docs/development/sync/gitlab-parity.md`（PR #362）に統合してある。

## PR の分け方（実際の順）

各 PR の中で ①今の挙動を固定するテスト → ②新しい挙動の失敗テスト → ③修正、の順にコミットした。PR の本文に「GitHub の動きが変わるのはこの範囲だけ」と書いた。

1. **T13 = #366**（先頭）: 親ごとの並び順の規則・マージ後の並べ替えの dirty。他と独立。T27 が同じ `mergeWorld` を触るので最初に出した。
2. **T37 = #367**: 手動 Push も `check_failed` で中止・エラー文・やり直しのダイアログから Push を外す。ダイアログの型（`disablePush`）を広げた。
3. **T27 = #368**: 衝突した項目だけリモートに。T13 の後（同じ `mergeWorld`）。
4. **T38 = #369**: null＋中身ありを `stale` に・空を基準にした比較。T37 のダイアログの型の変更の後（同時に開くと型の重ね定義で衝突するため）。

マージ順は T13 → T37 → T27 → T38。

## 決定済み（kako-jun）

1. **T27 の本文の衝突は、リーフ単位でリモートにする**（推奨案を採用）。衝突したリーフはリモートの版に丸ごと置き換え、他のリーフの手元の編集は残す。理由: ダイアログが競合をリーフごとに出しているので「選んだときに見えていた範囲」と一致する。行単位（git の `-X theirs` と同じ）だと、1 つのリーフの中に手元の行とリモートの行が混ざり、どこが置き換わったか画面で分からない。

それ以外（T37 のエラー文、T38 の空のリポの扱い、T13 の「手元が並べ替えていなければリモートの順」）は、決定の範囲内として推奨案で進めた。T37 の文言の選び方と T27 の比較不能時の扱いは、レビューを経て上の「実装結果」のとおり変わった。
