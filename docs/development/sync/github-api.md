# GitHub API統合

AgasteerのGitHub API統合について説明します。

## 認証

Personal Access Tokenによるベーシック認証。`Authorization: Bearer {token}`ヘッダーを使用します。

## 同期先の窓口 `SyncRemote`（#360 PR 5・#377）

同期（Push・Pull・競合比較のスナップショット・stale 判定・接続テスト・診断）が同期先と話す手順は、`src/lib/api/remote/` の `SyncRemote` に閉じています。上の層（`api/github.ts` のオーケストレーション、`actions/`、`diagnostics/`）は `createSyncRemote(settings)` で得た `SyncRemote` だけを呼びます。実装は GitHub 版（`GithubRemote`、`remote/github-remote.ts`）と、GitLab 版（`GitLabRemote`、`remote/gitlab-remote.ts`。読み取りは #380、Push は #381、本文のまとめ取りと 429 の待ちは #382。画面から選べるのは PR 12 以降。設計書 gitlab-design.md §4.8〜§4.10）です。`createSyncRemote(settings)` が保存値の URL から振り分けます。GitHub 版は、GitHub API を直接呼ぶ手順（URL・ヘッダー・順序・本文・タイムアウト）は抽象化前と同じです（通信ゴールデン `api/__tests__/fake-remote/__golden__/` が 1 バイトも変わらないことで確認）。

| 操作                                               | 内容                                                                                                                                                                                                                                                                                                                                                                                                             |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `getRepoInfo`                                      | リポジトリ情報から同期先ブランチ（既定ブランチ）を得る                                                                                                                                                                                                                                                                                                                                                           |
| `getHead`                                          | ブランチの先端。`ok`（コミット SHA）・`empty`（ブランチが無い＝空リポジトリ）・`failed`                                                                                                                                                                                                                                                                                                                          |
| `readTree`                                         | コミットの tree を全件読む。全件読めたときだけ `ready`。`empty`（全ファイル削除）・`failed`（`truncated` を含む）                                                                                                                                                                                                                                                                                                |
| `readBlob` / `readFileAtCommit` / `readFileAtHead` | blob の元のバイト列 / コミットを固定したファイル本文（Pull のリーフ）/ ブランチ先端のファイル本文（pushCount 用）                                                                                                                                                                                                                                                                                                |
| `openBlobBatch`                                    | 1 つのコミットの本文をまとめて読む窓口（`readText`・`readBytes`）。Pull のリーフ・アーカイブ・スナップショットが使う。GitHub は通信せず、今の `readFileAtCommit`・`readBlob` をそのまま呼ぶ。GitLab は取る本文が 30 件を超えたら `archive.zip` を 1 回読み（blob SHA が一致したものだけ使う）、1 件ずつの取得の 429 は 1 回だけ 60 秒待つ（Pull だけ。スナップショットは比較の 20 秒の上限に負けるので待たない） |
| `getCommitInfo`                                    | コミットの親 SHA と日時（stale 診断）                                                                                                                                                                                                                                                                                                                                                                            |
| `initEmptyRepo`                                    | 空リポジトリへの最初のコミット（GitHub は Git Data API が使えるようにするため必要。GitLab は作らず `deferred` を返す）                                                                                                                                                                                                                                                                                           |
| `commitTree`                                       | Push の本体。GitHub は tree 作成（422 は 1 回だけ再送）→ commit → ref 更新（fast-forward のみ）。GitLab は差分の actions を検算し、送る直前に先端を読み直してから `POST /repository/commits` を 1 回。段階ごとに `onStage` で進捗を通知                                                                                                                                                                          |
| `verifyHead`                                       | Push 直後に先端を読み直す（記録専用）                                                                                                                                                                                                                                                                                                                                                                            |
| `checkConnection`                                  | 接続テスト（認証 → リポジトリ参照）                                                                                                                                                                                                                                                                                                                                                                              |

- **応答の正規化**: GitHub の応答の形（`object.sha`・`tree.sha`・`truncated`・`X-RateLimit-*`）は `GithubRemote` の中だけで読みます。失敗は `RemoteFailure`（`http`＝ステータス＋レート制限と判定できたときだけ `rateLimitInfo`／`truncated`／`malformed`＝本文が壊れている／`treeMissing`）に正規化して返します。422（非 fast-forward）の判別（#396 の `isNotFastForwardBody`）も `GithubRemote` の中に残し、共通の結果には `raced` として出ます。
- **E コードと i18n キー**は `SyncRemote` では決めません。`api/github.ts`・`github/pull-base.ts` が「段階（repo / ref / commit / tree / blob）× 失敗の種類」から、従来と同じコードを選びます（同じ段階では同じ番号）。
- **`readTree` の `purpose`**: tree を何のために読むか（`pull`・`push`・`compare`）。GitHub は目的ごとに手順が 3 通りあり（Pull は commit SHA で tree を直接読み、404/409 のときだけコミットを読んで空 tree か確かめる。Push はコミット → tree で、空 tree は読まない。競合比較はコミット → tree で、空 tree も読む）、リクエストの順序を変えないために `GithubRemote` の中で使い分けます。空リポジトリの初期化（`initEmptyRepo`）で得た tree SHA も `GithubRemote` が内部で覚え、続く Push の `readTree` がコミットを読み直さずに使います。tree SHA を持たない GitLab は `purpose` を使いません。
- **import 制限**: リクエストを組み立てる低水準（`api/hosting/`）と tree 作成の再送（`api/github/create-tree.ts`）を import してよいのは、`api/remote/` だけです。ESLint はこのリポに無いので、`api/remote/import-boundary.test.ts` が静的に検査します。
- **メディア**（#383 PR 11a）: メディアの通信も `SyncRemote.media`（`MediaRemote`。型は `api/remote/media-types.ts`）を通します。上の層（`api/media.ts`・`api/media-library.ts`）は pending キュー・キャッシュ・直列化・errorKind だけを持ち、窓口の `createMediaRemote`（`api/remote/media-remote.ts`）から操作を取ります。メディア URL は、URL のホストで同期先を決める（`api/media/media-url.ts` の `parseMediaUrl`）ので、URL から始まる操作はその同期先を窓口に渡します。GitHub の手順（リポの確保・存在確認・PUT・DELETE・一覧・取得）は `github-media.ts`、履歴の畳み込みは `github-media-history.ts` で、移す前と同じリクエストを同じ順に送ります。上の層は `api/hosting/`・`api/github/`・`api/remote/` を import しません（窓口の `media-remote` と型の `media-types` だけ。同じ静的検査）。GitLab の手順（`-media` プロジェクトの作成・Commits API の `create`／`delete`・keyset の tree・`files/:file/raw`・容量の読み取り）は `gitlab-media.ts` です（#383 PR 11b。設計書 §4.12）。URL から始まる操作には、設定のリポを持たない `MediaFileRemote`（`createMediaRemote(settings, provider)`）を使い、トークンはその URL の同期先のもの（GitHub は `token`、GitLab は `gitlabToken`）だけを送ります。
- 旧実装の単一ファイル保存（`saveToGitHub`・`fetchCurrentSha`）は GitHub 専用の操作（`GithubRemote.putFile` / `getFileSha`）を直接使い、`SyncRemote` には含めません。

### ホスティング層（リクエストの組み立て）

`GithubRemote` とメディア同期は、GitHub API の URL とヘッダーを直接書かず `src/lib/api/hosting/` の `HostingProvider`（`createHostingProvider(settings)`）で組み立てます。各メソッド（`getRepo` / `getRef` / `getCommit` / `getTree` / `getBlob` / `getContents` / `createTree` / `createCommit` / `updateRef` / `putContents` / `deleteContents` など）は fetch を実行せず `{ url, init }` を返し、実行・タイムアウト・レート制限判定・ステータス分岐は呼び出し側が行います。GitLab は `HostingProvider` を実装せず、`SyncRemote` だけを実装します（設計書 gitlab-design.md §1.1）。

---

## 接続テスト

設定画面の「接続テスト」ボタンは、実際のPullを行わずにGitHub接続が可能かどうかだけを確認します。

### 目的

- トークンが有効か確認
- リポジトリにアクセス可能か確認
- **実際のデータはPullしない**（設定画面で「ローカルの方が進んでいる」等のメッセージを出さないため）

### 処理フロー

1. 設定値のバリデーション
2. ユーザー情報取得（トークン検証）
3. リポジトリ存在確認

結果に応じて成功/失敗メッセージを返します。

### Pull/Pushとの違い

| 機能       | 実行内容                 | データ取得 |
| ---------- | ------------------------ | ---------- |
| 接続テスト | 認証・リポジトリ存在確認 | なし       |
| Pull       | 接続テスト + データ取得  | あり       |
| Push       | 接続テスト + データ送信  | あり       |

---

## Push処理（Git Tree API）

全リーフを1コミットでPushする実装。Git Tree APIを使用することで、削除・リネームを確実に処理し、APIリクエスト数を最小化（約8回）。

### ワールド別Push処理

Push時は`.agasteer/notes/`と`.agasteer/archive/`の両方を処理します。

| 条件              | 処理                                 |
| ----------------- | ------------------------------------ |
| Archiveロード済み | Home + Archive 両方を再構築          |
| Archiveロード前   | Homeのみ再構築、既存のarchive/を保持 |

**重要**: Archiveがロードされていない場合、既存の`archive/`ディレクトリを保持します。これにより、ユーザーがArchiveを見ていない状態でPushしても、アーカイブデータが消失しません。

### 処理フロー

1. デフォルトブランチを取得
2. 現在のブランチのHEADを取得
3. 現在のコミットからTreeのSHAを取得
4. 既存ツリーを取得（`.agasteer/`以外のファイルと必要に応じて`archive/`のSHAを記録。取得できなければ中止。[後述](#push中の読み取り失敗)）
5. 既存ツリーからmetadata.jsonのblob SHAを取得し、Blob APIで読み取り（pushCount等）。**アーカイブがロード済みのときだけ**、`.agasteer/archive/metadata.json` も読み、2 件を home → archive の順に直列で要求する（#426・#433。下の注）
6. 新しいTreeを構築（できあがる tree の全エントリを目標として組み立てる）
7. 新しいTreeを作成（親コミットの tree を `base_tree` にして差分だけを送る。後述の「`base_tree` ＋差分で tree を作る」。422 は同じ内容で1回だけ再試行。[後述](#tree-作成の-422-再試行)）
8. 新しいコミットを作成
9. ブランチのリファレンスを更新（fast-forward のみ。`force` は送らない。ref 更新の 422 は本文を問わず「同時 Push の競合」候補として再マージ。[後述](#ブランチ更新fast-forward-のみ387)）

> **注（処理フロー 5 の読みの削減。コード上の「段階 4」。#426）**: `archive/metadata.json` の内容は、アーカイブ側の変更の有無の判定（`detectChanges`）と archive 用 metadata の構築（`buildPushMetadata`）にしか使わず、どちらもアーカイブがロード済みのときだけ働く。未ロードのときは読んでも捨てるだけなので、blob を読まない（結果は変わらず、通信が 1 件減る）。ロード済みのとき、#426 では home と archive の blob を並列に要求していたが、**#433 で直列（home の応答を待ってから archive）に戻した**。理由: Push が「4」で止まる不具合で、更新後にステージ4へ入った通信の変更はこの並列読みだけだった（`base_tree` は commitTree＝ステージ3以降）。**原因として確定したわけではなく、更新前（d3a8bc8）の動きに戻す実験的対処**。代償は 1 往復ぶんの遅さ。home が無応答のときは archive の読みは始まらない（同時詰まりが無い）。エラーの優先順位は home を先に判定し、archive の読みは失敗しても握りつぶす。書き込み系（tree・commit・ref）は直列のまま。

### Push中の読み取り失敗

書き込む内容の元になる読み取りに失敗した場合は、新しい tree・commit を作らず、ref も更新せずに Push を中止します。通常のリポジトリでは何も書き込みません。空リポジトリの場合は、これらの読み取りより先に Contents API で `.gitkeep` を作る初期化コミットが入るため、そのコミットは残ります。

| 読み取り                          | 失敗時                                                                                                                                            |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| repo / ref / commit               | 中止（E-1001〜E-1007）。例外: ref の取得が 404 / 409 の場合は中止せず、空リポジトリの初期化（`.gitkeep` の作成。失敗は E-1004）に進む             |
| 既存ツリー                        | 中止。レート制限は E-1008、その他の HTTP エラーと `tree` 配列の無い応答は E-1019。`truncated` と通信例外は E-1017                                 |
| `.agasteer/notes/metadata.json`   | 中止（E-1009 / E-1010、通信例外は E-1017）                                                                                                        |
| `.agasteer/archive/metadata.json` | ロード済みのときだけ読む。続行。変更の有無の判定にだけ使い、書き込む内容には使わない（ロード済みはローカルから生成、未ロードは既存の SHA を保持） |

既存の `.agasteer/notes/metadata.json` が JSON として読めなくても、blob の SHA が tree と一致するとき（ファイル自体が壊れている。#394）は、中止せず既定値（pushCount 0）で続行して書き直す。一致しない・応答が読めないときは従来どおり E-1010 で中止する。

既存ツリーを読めないまま続行すると、保持対象が空のツリーになり、`.agasteer/` 以外のファイルや未ロードのアーカイブがコミットから消え、`pushCount` も巻き戻ります（#326）。

archive の metadata の読み取りに失敗した場合、アーカイブがロード済みで空でなければ「変更あり」と判定されるため、実際には変更が無くてもコミットが作られることがあります。

コミットの tree が空 tree（`4b825dc642cb6eb9a060e54bf8d69288fbee4904`。全ファイルを削除した HEAD）の場合は、既存ツリーを取得せず、既存ファイル無しとして続行します。空 tree の取得が 404 になるのは読み取りで観測した応答で、そのようなリポジトリ全体での挙動は実測していません。

この表は `pushAllWithTreeAPI` 内の読み取りが対象です。その前段の stale 判定が失敗した場合（`check_failed`）の扱いは [stale-detection.md](./stale-detection.md) を参照してください。

### Tree 作成の 422 再試行

`POST /git/trees` が 422 を返した場合は、1回だけ再試行します（`api/github/create-tree.ts`）。tree の作成は ref を動かしません。422 が返る原因は未確定で、再試行で解消するかどうかも実利用で確認中です（#326）。

- 再試行の本文: 全エントリ（`base_tree` なし）で送っていたときは、同じリクエスト内容。`base_tree` ＋差分で送っていたときは、**全エントリの本文に切り替えます**（#426。差分が未知の理由で拒否されても、旧方式と同じ結果の tree を作るための安全網。できる tree はどちらでも同じ）。切り替えたことは診断ログに `retryBody: full` で残します。差分が通る通常の経路では、通信は 1 回のままです

- 再試行も失敗した場合は、再試行の応答で判定します（レート制限は E-1011、その他は E-1012。再試行が通信例外なら E-1017）
- 422 以外のステータスは再試行しません
- 30 秒より前に始めた再試行で tree を作れても、その応答（ヘッダ）を受け取った時点で Push の開始から 30 秒以上たっていた場合は、commit に進まず E-1012（1 回目の 422）で終了します。判定はこの 1 回だけで、成功の応答の本文を読む前に行います。判定後の本文の読み取りが 30 秒を超えても、commit に進みます
- Push 全体のタイムアウト（`PUSH_TIMEOUT_MS`、30秒。`sync/constants.ts`）は再試行を含めた全体にかかり、延長しません。再試行はリクエスト全体を送り直すため、その分の時間がかかります。1 回目の 422 の応答本文を読み終えた時点で Push の開始から 30 秒以上たっていた場合は再試行しません（UI は応答待ちをやめてロックを解除しているため）。期限の判定を通ったあとの処理（tree の応答本文の読み取り、commit 作成、ref 更新）が 30 秒を超えた場合は、再試行の有無に関係なく通常のタイムアウトと同じ扱いです（[stale-detection.md](./stale-detection.md) の遅延成功の追従）
- 応答本文は `console.warn` に出します。診断ログには固定分類と再試行の結果だけを残します（[bug-report.md](../bug-report.md) の `tree-unprocessable`）

### SHA最適化

変更されていないファイルは送らず、変更されたファイルのみcontentを送信することで、ネットワーク転送量を大幅削減。

- Git blob形式のSHA-1を`crypto.subtle.digest()`で計算
- ローカルSHAと既存SHAが一致するファイルは、目標の tree にSHAだけで載せる。送信時は、親コミットの tree に同じパス・SHA・mode があれば項目ごと省く（`base_tree` が保持する。下の節）
- 変化がある場合のみcontentを送信

### `base_tree` ＋差分で tree を作る（#426）

`POST /git/trees` は、親コミット（Push の開始時に読んだ先端）の tree SHA を `base_tree` にして、**差分だけ**を送ります（`api/remote/github-remote.ts` の `commitTree`、差分の組み立ては `api/github/tree-diff.ts` の `planTreeDiff`）。できあがる tree は、従来の「全エントリ・`base_tree` なし」と同じです。

**組み立ての分担:**

- 上の層（`api/github.ts` の `pushAllWithTreeAPI`）は、従来どおり、できあがる tree の全エントリ（目標）を組み立てます。`.agasteer/notes/`（アーカイブがロード済みなら `.agasteer/archive/` も）は手元の状態から完全に作り直し、`.agasteer/` 以外のファイルと、未ロードのアーカイブは既存の SHA のまま目標に載せます
- `commitTree` は、目標と親コミットの tree の一覧を比べて、次の差分にします。一覧と `base_tree` の SHA は、同じ Push の `readTree` の同じ読み取りから `GithubRemote` が一緒に保存したもので、呼び出し側から渡される一覧（`plan.baseEntries`。GitLab 用）は使いません
  - 内容（`content`）を持つ項目（変更・追加したリーフ、`metadata.json`、新しいノートの `.gitkeep` など）は、そのまま送る
  - SHA だけの項目は、親の tree に同じパス・同じ SHA・同じ mode の blob があれば送らない（`base_tree` が保持する）。違えば（アプリの外で mode が変わったファイルなど）そのまま送る
  - 親の tree の blob のうち、目標に無いパスは `sha: null` で消す。**消すのは親の tree に実在するパスだけ**。ディレクトリは、中のファイルが全部消えれば一緒に消えるので、ディレクトリのパスは送らない
- 送る項目の並びは目標の並びのまま（目標から送らない項目を抜いただけ）、そのあとに消す項目を親の tree の並びで続けます（通信ゴールデンが固定）

**削除の取りこぼしを防ぐ仕組み:** 消すパスは「親の tree の全 blob − 目標のパス」で機械的に求めます（ノートやリーフの操作の種類ごとに消すものを数えない）。親の tree の一覧は Push の開始時に読んだ全件で、`truncated` のときは Push 自体を中止する（上の表。保持すべきものが分からないため）ので、一覧が欠けたまま差分を作ることはありません。テストでは、旧方式と新方式で同じ状態遷移の tree SHA が一致すること（`push-base-tree.test.ts`・`tree-diff.test.ts`）と、Push 後の `.agasteer/notes/`（と、ロード済みの archive）のファイル集合が手元の状態から求めた集合と過不足なく一致すること（`push-base-tree.test.ts`）を確かめています。

**全エントリ（`base_tree` なし）に戻る場合:** 次のときは、従来の全エントリで送ります。どれも稀で、`base_tree` での振る舞いを実 GitHub で確かめていない組み合わせです。

- 親の tree が空（空 tree のコミット。空リポジトリの最初の Push は、初期化の `.gitkeep` があるので差分になる）、または同じ Push の中で親の tree を読めていない
- 目標に同じパスが 2 回ある、blob でない項目・内容も SHA も無い項目がある
- 親の tree にサブモジュール（type `commit`）がある（全エントリ方式では消える。`sha: null` で同じ結果になるかは未確認）
- ファイルとディレクトリの入れ替え（リーフ `sub.md` と子ノート `sub.md`。親の tree のファイルの下に目標のパスがある、または親の tree のディレクトリと同じパスに目標のファイルがある）
- 差分が空（変更が無い Push はここに来ない）

**実測（2026-12-14、#426）:** 使い捨ての private リポジトリ（実データ規模の 708 エントリ）で、`POST /git/trees` は全エントリ 1.4〜1.7 秒（送信 163〜206KB。冷えた状態の 1 回目だけ 7.8 秒）、`base_tree` ＋差分 1 件 0.52〜0.58 秒。`base_tree` ＋ `sha: null` は、ディレクトリ内の全削除（ディレクトリも消える）・ディレクトリ自体のパス（type `tree`）の削除・削除と編集と追加の同時、で成功し、**存在しないパスの `sha: null` だけが 422 `GitRPC::BadObjectState`** になります。

実 GitHub での同値性（新方式と旧方式の tree SHA の一致・差分が 422 にならないこと）は、契約テスト T119 が確かめます（[contract-tests.md](../contract-tests.md)）。

**`mode`・`type` を付けた削除:** 削除の項目は、`path`・`mode`（親の tree の値）・`type`（`blob`）・`sha: null` で送ります。2026-12-14 の実測（使い捨てリポジトリ）で、`mode: 100644`・`type: blob` を付けた `sha: null` が、実在するパスなら成功することを確かめました。これは、0a8fbd8（下の経緯）の「`sha: null` で削除するとき、`mode` と `type` を付けるとエラーになる」という記録を覆します。当時のエラーも、存在しないパスの削除だったと考えられます（0a8fbd8 は一覧をまだブランチ名で読んでいた）。`mode` が 100644 以外のファイルの削除は実測していません（拒否されたときは、上の 422 の再試行で全エントリに切り替わります）。

**経緯（2025-11-23 の 6 コミット。時刻順。間の 3a59978 は各ノートの `.gitkeep` で、削除とは無関係）:**

1. fe5ea0a（03:51）: Git Tree API による Push を導入。`base_tree` を付け、削除は「tree に含めない」ことで行うつもりだった（`base_tree` では含めないファイルは保持されるので、実際には消えない）
2. c38e4f8（03:55）: 削除を `sha: null` で指定するようにした。消すファイルの一覧は、既存の tree を**ブランチ名で**読んで（`git/trees/${branch}`）作っていた
3. b38628e（11:07）: `GitRPC::BadObjectState` が出たため、原因を「`base_tree` 使用時の `sha: null`」とみて `sha: null` の削除を外した（削除がまた効かなくなった）
4. 0a8fbd8（11:15）: 削除を戻し、`path` と `sha: null` だけで送るようにした（「`mode`・`type` を付けるとエラー」と記録）。一覧はまだブランチ名で読んでいた
5. 3ae6852（11:23）: 一覧を、`base_tree` と同じ tree SHA で読むようにした（コミットの記録では「削除処理の根本原因」）。削除の項目に `mode`・`type` を付け直した
6. 3227edc（12:07）: `base_tree` をやめ、全ファイルを明示する方式（`notes/` を完全に作り直し、含めないファイルは消える）にした。コミットに残っている理由は「削除が確実に動作」だけで、3ae6852 のあとにエラーが出たかどうかの記録は無い

ブランチ名で読んだ一覧は、`base_tree`（Push の開始時に読んだコミットの tree）と食い違いうる（読む間にブランチが進む、読みが古い値を返す等）。食い違えば、`base_tree` に無いパスを `sha: null` で消すことになり、422 `GitRPC::BadObjectState` になる。#426 の実測（存在しないパスの削除だけが 422）は、この見立てと合う。今回の実装は、3ae6852 と同じく一覧を `base_tree` と同じ読み取りから取り（`GithubRemote` が tree SHA と一覧を一緒に保存する）、そのうえで削除を一覧に実在するパスに限って、`base_tree` ＋差分に戻した。

### ブランチ更新（fast-forward のみ・#387）

ブランチ更新（`PATCH /git/refs/heads/{branch}`）は `force` を送らない（fast-forward のみ）。以前は `force: true`（#237 で維持と決定）だったが、**同時に Push すると先着の端末の編集がリモートからも手元からも黙って消える**ため、kako-jun の決定（2026-12-11）で覆した（#387）。

**同時 Push の流れ:**

1. 2 台が同じ親（X）から Push する。先に ref を更新した端末（A）が通り、ref は A のコミットになる
2. 後着の端末（B）の更新は、非 fast-forward（親が X のコミットで、ref は A のコミット）なので GitHub が 422 で拒否する。ref も tree も動かない。本文の `message` は 2 種類ある: `Update is not a fast forward` と、同時に 2 本が届いたときの `Reference cannot be updated`（2026-12-14 の実機で 6 回中 5 回が後者）
3. B は 422 を失敗として止めず、取得し直して stale と同じ流れ（比較 → 自動マージ → 再 Push。マージ不能なら既存の 3 択ダイアログ）に回す。B の `lastKnownCommitSha` は更新しない（先着のコミットを基準に誤信しない）
4. 再 Push のコミットの親は A のコミットになり、A の編集は残る

**競合の判別（#422）:** ref 更新（PATCH）の 422 は、本文の `message` の文言では見分けず、すべて競合候補（`github.pushRaced`。エラーコードは同じ E-1016 のまま、結果に `raced: true`）として、取得し直して比較・マージする流れに回す（`Update is not a fast forward` も `Reference cannot be updated` も、本文が読めない・文言が変わったときも同じ）。422 以外の失敗は従来の `github.branchUpdateFailed`（E-1016）。競合でなかった 422（先端が動いていない。例: `Reference does not exist`）は、取得し直しても何も変わらないので、再 Push が上限に達して一般エラーになる。

**上限（歯止め）:** 再 Push は `MERGE_MAX_AUTO_ATTEMPTS`（3 回）まで。超えたら E-1016 の失敗として通知する（競合でない 422 もここで止まる）。422 の直後に先端だけを読み直して打ち切る歯止めは採っていない: ref の読みが遅れる間（#316。T33）は、読み直しても先端が動いていないように見え、遅れが解ける再試行での回復が失われるため。stale 判定を通るので、自動マージの回数の上限（超えたらダイアログ）も効く。

**再実行の前の待ち（#433）:** 打ち切りはしないが、再実行の前に先端を読み直し、負けた親（`parentSha`）から動いて見えるまで間を空けて待つ（`RACE_RETRY_HEAD_WAIT_MS` = 0・1・2 秒、最大 3 秒。診断 `race-head-wait`）。動かなければそのまま再実行する（従来と同じ）。この読み 1 回ごとに 5 秒（`RACE_RETRY_HEAD_READ_TIMEOUT_MS`）で打ち切り、無応答なら「動いていない」として次の待ちへ進む（待ちは Push のロックを抱えたまま 30 秒のタイムアウトの外で走るため、上限が無いと読みの詰まりでロックが残る）。以前は待たずに再実行していたので、ref の読みが遅れている間は再実行がまた負けた親の上にコミットを作って 422 になり、上限（3 回）まで空回りして E-1016 の赤いエラーで終わることがあった（P4）。再実行は 1 回の操作の続き（`continuesPush`）として、トーストを消さず、カウントダウンを 5 に戻さない（#238。P5）。不変条件の一覧は [push-invariants.md](./push-invariants.md)。

**保護の範囲（正直な限界）:** 先着の編集が消えないのは、「ref を読んでから PATCH するまでの間」に着地した先着までです。Push の入口の stale 判定を通ってから ref を読むまでの数百 ms に他の端末が着地すると、親が新しい先端になり、後着の全ツリーが fast-forward で通って先着の編集が消えます。窓は狭くなりましたが、ゼロではありません。将来の候補: `pushAllWithTreeAPI` で `currentCommitSha !== lastKnownCommitSha` なら競合として扱う（orphan 救済経路と干渉するので今回は採っていない）。

**再 Push が捨てられる場合:** 競合後の再 Push はロック解除の後に呼ぶため、その間に利用者が Pull などを始めると `canSync` で黙って捨てられる。データは dirty のまま手元に残り、次の Push で送られる。

**force が不要な理由:** Push は毎回、送る直前に ref を `no-store` で読み直して**その時点の HEAD を親にする**ので、外部で履歴を書き換えたあとでも、利用者が衝突ダイアログで「Push」（手元で上書き）を選んだときでも、通常は fast-forward になる（上書きの意図は tree の中身で決まり、ref の force とは関係ない）。空リポの初期化と `.gitkeep` の commit を親にする経路も同じ。force が残るのは `api/remote/github-media-history.ts` の履歴の畳み込み（メディア。別経路・別仕様）だけ。

**保護ブランチ:** force push を禁止しているブランチでは、以前の `force: true` は拒否されて失敗していた。fast-forward のみになったので、その設定のリポでも通る。

### 並行実行の防止

`isPushing`フラグでダブルクリック等による並行実行を防止。try-finallyでロックの取得・解放を確実に行います。

### コミッター情報の固定値

コミット時のユーザー名とメールアドレスは固定値（`agasteer` / `agasteer@example.com`）を使用。設定画面での入力は不要。

### Push最適化（変更がない場合はスキップ）

実質的な変更がない場合（すべてのファイルのSHAが既存と一致）は、コミットを作成せずに早期リターン。pushCountもインクリメントされない。

**メリット:**

- 無駄なコミットを作成しない
- pushCountが不必要にインクリメントされない
- GitHubのコミット履歴が整理される

### Push処理の安全性と失敗時の挙動

#### 原子性（Atomicity）

Push処理は以下の3段階で構成され、各段階で失敗した場合は`success: false`を返します（Tree作成の422だけは、同じ内容で1回再試行してから判定します）：

1. **Tree作成** (`POST /git/trees`): 親コミットの tree を `base_tree` にして、変更分（変更・追加と、消すパスの `sha: null`）を1つのJSONで送信（#426。できる tree は全ファイルを明示した場合と同じ）
2. **Commit作成** (`POST /git/commits`): 上記Treeを指すCommitオブジェクトを作成
3. **Ref更新** (`PATCH /git/refs/heads/{branch}`): ブランチのHEADを新Commitに向ける

```typescript
// 各段階での失敗チェック
if (!newTreeRes.ok) return { success: false, message: 'github.treeCreateFailed' }
if (!newCommitRes.ok) return { success: false, message: 'github.commitCreateFailed' }
if (!updateRefRes.ok) return { success: false, message: 'github.branchUpdateFailed' }

// すべて成功した場合のみ
return { success: true, message: 'github.pushOk', ... }
```

#### ダーティフラグの維持

失敗時は`success: false`が返されるため、pane-actions-factory.svelte.tsの以下のロジックによりダーティフラグが維持されます：

```typescript
if (result.variant === 'success') {
  clearAllChanges() // 成功時のみクリア
  lastPushTime.set(Date.now())
}
// 失敗時はダーティフラグが残る → 次回Pushで再送信
```

#### 冪等性（Idempotency）

ダーティフラグが維持されている限り、何度Pushしても同じ結果になります：

- 失敗したPushを再実行 → 全データを再送信
- 通信エラーで中断されたPush → 次回は最初から全データを送信
- 「一部だけ送信された」という状態は起きない

#### Orphan Commitの扱い

**発生条件:**

Commit作成は成功したがRef更新で失敗した場合（ネットワークタイムアウト等）。

**影響:**

- Commitオブジェクトは作られるがブランチから到達不可能（orphan）
- GitHubのリポジトリには存在するが、通常の操作では見えない
- 次回Push時に別の新しいCommitを作成（重複するが無害）

**自動クリーンアップ:**

GitHubのGC（garbage collection）が自動的に削除するため、特別な処理は不要。

#### PullとPushの違い

| 項目             | Pull                     | Push                               |
| ---------------- | ------------------------ | ---------------------------------- |
| API呼び出し      | リーフ数だけ（並列）     | 固定3回（直列。Treeが422なら+1回） |
| 部分的失敗       | あり得る                 | なし                               |
| 失敗時の特別処理 | 1つでも失敗なら全体失敗  | 各段階で失敗チェックのみ           |
| データ整合性     | isOperationsLockedで保護 | ダーティフラグで保護               |

Push処理は単一のトランザクション的処理であり、Pullのような並列処理特有の問題は存在しません。

---

## Pull処理

GitHubから全データをPull。

### ワールド別Pull処理

AgasteerはHome/Archiveの2つのワールドを持ち、それぞれ異なるPull戦略を使用します。

| ワールド | Pull対象             | タイミング                                                                                          | 関数                                                     |
| -------- | -------------------- | --------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| Home     | `.agasteer/notes/`   | アプリ起動時、手動Pull                                                                              | `pullFromGitHub()`                                       |
| Archive  | `.agasteer/archive/` | ユーザーがArchiveに切り替え時（端末にキャッシュが無いとき）、アーカイブを使っている端末の通常のPull | `pullArchive()`、`pullFromGitHub()`（`options.archive`） |

**遅延Pull**（#332 D で変更）:

- 通常のPull（起動時、手動）は、アーカイブを使っていない端末（メモリにロード済みでなく、端末のキャッシュも空）では`.agasteer/notes/`のみ取得
- アーカイブを使っている端末（ロード済み、またはキャッシュが空でない）の通常のPullは、Homeを読んだのと同じ tree・同じコミットからアーカイブも読み直す（`PullOptions.archive`）。変わっていない本文は blob SHA キャッシュで省く。アーカイブ部分の失敗は Pull の失敗
- Archiveを開いた時、端末にキャッシュがあればそれを使い通信しない。無ければ最後に同期したコミット（`lastKnownCommitSha`）で`.agasteer/archive/`をPull（`pullArchive(settings, { commitSha })`。ブランチ先頭ではない）
- ロード済みかは`isArchiveLoaded`フラグで管理
- 詳細は [push-pull.md の「アーカイブの読み方」](./push-pull.md#アーカイブの読み方332-d)

### 空リポジトリの処理

初回コミットがない空のリポジトリに対応。GitHub APIは空リポジトリに対して特殊なレスポンスを返す。

#### APIレスポンス

| エンドポイント            | ステータス | メッセージ                  |
| ------------------------- | ---------- | --------------------------- |
| `/contents/...`           | 404        | "This repository is empty." |
| `/git/ref/heads/{branch}` | 404 / 409  | 空リポジトリ（ref が無い）  |

Pull は空リポジトリの判定を ref の 404 / 409 で行い、tree はブランチ名でなくコミット SHA で読む（下記「Pull の読み込み規則」）。

#### 処理フロー

```
空リポジトリへのPull
    ↓
metadata.json取得 → 404
    ↓
fetchRemotePushCount → -1（チェック不可）
    ↓
staleチェック → true（Pullせよ）
    ↓
ref取得 → 404 / 409
    ↓
空リポジトリとして正常処理
    ↓
onStructure([], defaultMetadata, [])
onPriorityComplete()
    ↓
isFirstPriorityFetched = true
    ↓
UI活性化（ノート作成可能）
```

#### 実装

ブランチの ref が 404/409 の場合は空リポジトリとして正常処理し、空のデータで`onStructure`/`onPriorityComplete`コールバックを呼び出します（`commitSha` は無し）。ref のその他の失敗は Pull の失敗です。

### Pull の読み込み規則（#332 A）

Pull（`pullFromGitHub` / `pullArchive`）は、**1 つのコミットの完全な状態を全部読めた時だけ成功**とします。失敗した読み込みを空や既定値の成功にしません。共通処理は `src/lib/api/github/pull-base.ts`（`SyncRemote` 経由で読む）、競合比較用の `fetchCommitSnapshot`（`snapshot.ts`）と同じ規律です。

1. ブランチの ref を必須で読み、コミット SHA（C）を得る（`pullArchive` も C を返す。`pullArchive` に `commitSha` を渡したときは ref を読まず、そのコミットを C とする。#332 D）
2. tree は **C を指定**して読む（`/git/trees/{C}?recursive=1`）。本文は Contents API に `?ref={C}` を付けて読む。読んでいる間にブランチが進んでも、別コミットの内容は混ざらない
3. tree が 404/409 の場合は `/git/commits/{C}` を読み、そのコミットの tree が空 tree（`4b825dc642cb6eb9a060e54bf8d69288fbee4904`。全ファイルを削除した HEAD）の場合**だけ**空の成功（`commitSha` は C）。それ以外は失敗
4. tree にある `metadata.json` が取得できない・応答が壊れている場合は失敗（E-2015 / E-2016）。取得できた内容が JSON として読めない場合も、**base64 を復号した元のバイト列**（文字列に直すと BOM の除去や不正な UTF-8 の置換で変わる）から計算した blob SHA が tree のエントリと一致しなければ（転送の破損かもしれない）失敗。E-2016 のメッセージ（`github.metadataUnreadable`）は、再試行しても直らない場合に metadata.json の内容を確認するよう案内する。**一致する場合だけ**（リポジトリのファイル自体が壊れている）、`readPulledMetadata` が初期値に `repaired: true` を付けて返す。このとき Pull は止めず（止めると復旧の道が閉じる）、**本文だけをリモートから取り込み、ノート・リーフの ID・order・バッジは手元のものを引き継ぐ**（#394）。呼び出し側（`git-pull.ts`）が Pull 前の手元のノート・リーフを `PullOptions.local`（アーカイブは `archive.local`）に渡し、`carryOverLocalMetadata`（`pull-carry.ts`）が `buildPushMetadata` と同じ規則でパスをキーにした metadata にして `buildWorldStructure` に渡す。パスで対応づけるので、手元に無いパスのノート・リーフだけ新しい ID と並びになる（正常な metadata.json でのエントリ欠けと同じ）。手元が空（初回 Pull）なら引き継ぐものがなく、初期値で成功する。既知の限界: リモートで改名・移動されたファイルは、手元のパスと対応しないので新規扱いになる（本文は取り込まれる。ID・order・バッジは引き継がれない）。手元に無いパスの order は、ノートごとの 0..n でなく tree 全体の通し番号になる。本文が変わったリーフの `updatedAt` は、手元の古い値のまま（metadata.json が壊れていて、リモートの更新時刻が分からない）。アーカイブを端末のキャッシュ無しで遅延ロードする経路（`pullArchive`）は、手元の構造が無いので初期値で読み、`ArchivePullResult.metadataRepaired` で警告トーストを出す。`PullResult.metadataRepaired`（Home・アーカイブのどちらかが壊れていたとき）が立ち、成功トーストの代わりに警告トースト（`github.pullMetadataRepaired`）を出す。次の Push が、手元の構造で metadata.json を正しい内容に書き直す（Push は、既存の metadata.json が JSON として読めなくても、blob の SHA が tree と一致する＝ファイル自体が壊れているときは、既定値（pushCount 0）で続行して書き直す。一致しないときは従来どおり E-1010 で中止）。Push 側の判定不能ダイアログ（`metadataInvalid`）は変えない。tree に `metadata.json` が無いリポジトリは従来どおり初期値で成功
5. 失敗した Pull は `onStructure` / `onLeaf` / `onPriorityComplete` を呼ばず、`commitSha` も返さない（ストア・キャッシュ・`lastKnownCommitSha` に何も残さない）。失敗時は既存の復元処理（バックアップへの復元）に進む

| 失敗                                      | Home (`pullFromGitHub`) | アーカイブ (`pullArchive`) |
| ----------------------------------------- | ----------------------- | -------------------------- |
| ref のレート制限                          | E-2012                  | E-4011                     |
| ref の取得失敗（404/409 以外）            | E-2011                  | E-4010                     |
| tree 404/409 でコミットが読めない         | E-2013                  | E-4012                     |
| tree 404/409 でコミット取得がレート制限   | E-2017                  | E-4016                     |
| tree 404/409 でコミットの tree が空でない | E-2014                  | E-4013                     |
| metadata.json の取得失敗                  | E-2015                  | E-4014                     |
| metadata.json の応答・内容が壊れている    | E-2016                  | E-4015                     |

（実際の GitHub での確認状況: 空 tree のコミットで tree が 404 か 200 かは未確認。空リポジトリの ref が 409 かも未確認。どちらも 404/409 を空として扱う既存の想定で、実機で確認できていない。）

### 優先度ベースの段階的ローディング（2025-11）

200件以上のリーフがある場合、全件取得には10秒以上かかります。ユーザー体験を改善するため、URLで指定されたコンテンツを優先的に取得し、UIを早期に解放する仕組みを実装。

#### 処理フロー

1. **Phase 1**: リポジトリ情報取得 → ツリー + metadata.json を並列取得
2. **Phase 2**: ノート構造を確定 → `onStructure`コールバックで通知
3. **Phase 3**: リーフを優先度順にソートしてキューイング
4. **Phase 4**: 10並列でリーフを取得、各完了時に`onLeaf`コールバック
5. **Phase 5**: 第1優先リーフ完了時に`onPriorityComplete`コールバック → UIロック解除

#### 優先度の定義

**PullPriority インターフェース:**

- `leafPaths`: 第1優先（URLで指定されたリーフのパス）
- `noteIds`: 第2優先（第1優先リーフと同じノート配下）

**優先度レベル:**

- **優先度0**: URLで直接指定されたリーフ（`?left=Note>Leaf`）
- **優先度1**: 第1優先リーフと同じノート配下のリーフ
- **優先度2**: その他すべてのリーフ

#### コールバックインターフェース

**PullOptions:**

- `onStructure`: ノート構造確定時（優先情報を返す）
- `onLeaf`: 各リーフ取得完了時
- `onPriorityComplete`: 第1優先リーフ取得完了時（UIロック解除のタイミング）

#### 優先度0リーフが0件の場合

両方のペインがノートを表示している場合、第1優先リーフは存在しません。この場合、リーフ取得開始**前**に`onPriorityComplete`を呼び出してUIを即座に解放します。

### 交通整理（canSync関数）

Pull/Push操作の排他制御を一元管理する関数。Pull中またはPush中は両方とも不可を返します。

**使用箇所:** handleSaveToGitHub(), handlePull(), Headerコンポーネント

これにより、ボタンクリックでもVimの`:w`でも、同じ条件でブロックされます。

### UI状態フラグ

| フラグ                 | 説明                                                  |
| ---------------------- | ----------------------------------------------------- |
| isLoadingUI            | ガラス効果・全操作不可（第1優先リーフ完了で解除）     |
| isPulling              | Pull処理中（全完了で解除）                            |
| isPushing              | Push処理中                                            |
| isFirstPriorityFetched | 第1優先リーフ取得完了（閲覧・編集可能、フッタは無効） |
| isPullCompleted        | Pull完全完了（すべての操作が可能）                    |

**UI制御の段階:**

- **第1段階完了まで**: `isLoadingUI = true`で全体がガラス効果、完全に操作不可
- **第1段階完了後**: `isFirstPriorityFetched = true`, `isLoadingUI = false`でガラス効果解除。リーフの閲覧・編集が可能だが、フッタのボタン（作成・削除・移動など）は`!isPullCompleted`で無効化
- **第2段階完了後**: `isPullCompleted = true`ですべての操作が可能

この段階的制御により、残りのリーフ取得中にユーザーが同名リーフを作成したり、まだ取得していないノートを削除するなどの矛盾を防ぎます。

「完全に操作不可」は視覚的なガラス効果だけでなく、背面の `<main class="main-pane">` に `inert` 属性を付与することで DOM レベルでも遮断される（エディタのキー入力、Priority リーフのリンクジャンプ等）。オフラインリーフを開いている間はガラス効果も `inert` も適用されないため、Push/Pull 中でも編集可能。

### blob SHAキャッシュによる差分Pull（2026-04）

変更のないリーフのcontent取得をスキップし、API呼び出し回数を削減する。

**仕組み:**

1. Pull成功時、Tree APIから取得した各リーフのblob SHAをIndexedDBにリーフと一緒に保存（`blobSha`フィールド）
2. 次回Pull時、Tree APIのSHAとIndexedDBの保存SHAを比較
3. 一致すればcontent取得をスキップし、IndexedDBの既存contentをそのまま使用
4. 不一致または保存SHAなし → 従来どおりfetch

**dirty時の安全策:**

- `isDirty === true`（ローカルに未Push変更がある）の場合、キャッシュを一切使わず全件fetchする
- 編集でcontentが変わったリーフに古いblobShaが残ることで、キャッシュヒット→編集内容がリモート由来として扱われる問題を防止
- Pull中にユーザーが編集したリーフは `blobSha` をクリアし、次回Pullで必ずfetchさせる
- メインケース（クリーンな状態でのPull: 起動時Pull、auto-pull）でのみキャッシュが有効

**GH上で直接編集された場合:**

blob SHAが変わるため、次回Pull時にTree APIが新しいSHAを返し、不一致 → 正しくfetchされる。

**設計原則との整合:**

- GitHubがSSoT（Single Source of Truth）である原則を維持
- リモートのSHAを正として判断し、ローカルはキャッシュとして扱う
- ローカルのcontentからSHA再計算は不要（Tree APIのSHAをそのまま保存・比較）
- マイナーケースは安全側に倒す（キャッシュ無効→従来動作にフォールバック）

**Pull不完全時のキャッシュ蓄積:**

リーフ数が多く（300超）レート制限でPullが不完全に終わる場合、途中まで取得したリーフをIndexedDBに保存する。次回Pullでこれらがキャッシュヒットし、実際のAPI呼び出しが減る。数回のPullで全リーフが揃い、最終的にPullが成功する。

- pullIncomplete時: 取得済みリーフをIndexedDBに保存してからメモリをクリア
- UIはガラス状（ロック状態）を維持し、Pushもブロックされるため安全
- 次回Pull時にcreateBackup() → buildBlobShaCache()で部分キャッシュが利用される
- **#207**: partial save は `await` してからこの Pull サイクルを閉じる。fire-and-forget だと、次回 Pull の `createBackup()` が空の IndexedDB を読み、`buildBlobShaCache()` がヒットせず毎回ゼロから再取得する事故が起きる（`saveLeaves` / `saveNotes` を `Promise.all` で並列に await し、失敗しても続行する）

**効果:**

- 100件中5件変更: 102回 → 7回のAPI呼び出し（96%削減）
- アーカイブ300件（ほぼ変更なし）: 302回 → 2回
- dirty時は従来どおり全件fetch（安全性優先）
- 350件でレート制限: 1回目200件取得→失敗、2回目150件のみ取得→成功

### 技術的な最適化

- **生テキスト取得**: `Accept: application/vnd.github.raw`でBase64デコードを回避
- **並列取得**: `CONTENT_FETCH_CONCURRENCY = 10`で10並列実行
- **キャッシュバスター**: `?t=${Date.now()}`で常に最新データを取得
- **blob SHAキャッシュ**: IndexedDBの保存SHAとTree APIのSHAが一致すればfetchスキップ

### Base64デコード

GitHub APIは改行付きのBase64を返すため、改行を削除してから`atob()`でデコードします。

### 重要な仕様

- GitHubが唯一の真実の情報源（Single Source of Truth）
- IndexedDBは単なるキャッシュ
- Pull成功時にIndexedDBは全削除→全作成

### GitHub APIのキャッシュ問題と解決策

GitHub Contents APIはレスポンスをキャッシュするため、Push直後のPullで古いデータが返される問題がありました。

**問題の発見経緯:**

Push回数カウント機能の実装中に、Push直後にPullしても`pushCount`が更新されない現象を発見。調査の結果、GitHub Contents APIがキャッシュを返していることが判明。

**影響範囲:**

- Push直後のPull: 古いノート・リーフが表示される
- 複数デバイスでの同期: 他のデバイスでPushした変更が即座に反映されない
- 編集の喪失: 最新のデータを取得できず、古いバージョンで上書きする可能性

**解決策:**

GitHub Contents API呼び出しにキャッシュバスター（`?t=${Date.now()}`）を付与。以下の箇所で使用：

1. `fetchCurrentSha` - ファイルのSHA取得
2. `pullFromGitHub` / `pullArchive` - Pull時のリーフcontent取得（`?ref={コミットSHA}` も付く）

> **注**: `pushAllWithTreeAPI` と `pullFromGitHub` / `pullArchive` のmetadata.json取得は、Contents APIではなくBlob APIで行う。
> tree のエントリの blob SHA から読み取るため、キャッシュバスターは不要（同一commitのtreeに紐づく）。

**効果:**

- ✅ Push直後のPullでも最新データを取得
- ✅ metadata.jsonの`pushCount`が正しく反映
- ✅ リーフコンテンツも常に最新
- ✅ キャッシュバスターの管理が一元化（保守性向上）

### Git Data API の ref/tree 取得にも `cache: 'no-store'` が必須

Contents API だけでなく **Git Data API のブランチ参照系 GET にも同じキャッシュ問題**がある。ref や「ブランチ名で引くツリー」はブランチHEADに追従する可変リソースなので、キャッシュされた応答で古いSHAを返す可能性がある。

**具体的な影響（過去に発生した不具合）:**

`pushAllWithTreeAPI` の ref 取得にキャッシュ対策が欠けていた結果:

1. 連続push時に **古いHEAD SHA** を取得
2. その古い commit を親として新 commit を作成
3. （当時のブランチ更新は `force: true` のため **実HEADを上書きして消した**。#387 以降は force なしで、この場合は 422 になる）
4. 既存ツリーも古い参照から取得するため local leaf SHA と合わず、毎回「1件push」と誤報告
5. pushで帳尻が合わず、pullするまで解消しない（pullは fresh fetchするため）

**対策（適用済み）:** 以下の GET すべてに `cache: 'no-store'` を付与:

- `/repos/{repoName}` （default_branch 取得、push/pull/staleCheck/pullArchive 全経路）
- `/repos/{repoName}/git/ref/heads/{branch}` （ref 取得、全経路）
- `/repos/{repoName}/git/trees/{C}?recursive=1` （pull/pullArchive。C は直前に読んだ ref のコミット SHA。SHA 指定なので不変だが、no-store のまま読んでいる）

一方、SHA アドレスで取得する `/git/commits/{sha}` `/git/trees/{sha}` `/git/blobs/{sha}` は **content-addressed で不変**なのでキャッシュしても安全。むしろキャッシュヒットが望ましい。

---

## ファイルパスの構築

ノート階層に基づいてGitHub上のパスを生成。

### パス定数

| パス                              | 説明                |
| --------------------------------- | ------------------- |
| `.agasteer/notes`                 | Home用ベースパス    |
| `.agasteer/notes/metadata.json`   | Homeメタデータ      |
| `.agasteer/archive`               | Archive用ベースパス |
| `.agasteer/archive/metadata.json` | Archiveメタデータ   |

### パス生成ルール

`buildPath()`関数でノート階層に基づいてパスを生成。

**例:**

- ルートノート「仕事」のリーフ → `.agasteer/notes/仕事/リーフ1.md`
- サブノート「仕事/会議」のリーフ → `.agasteer/notes/仕事/会議/議事録.md`
- アーカイブされたリーフ → `.agasteer/archive/旧仕事/メモ.md`

---

## .gitkeepファイル

Gitにはディレクトリの概念がないため、空のノート（リーフがないノート）を保持するために`.gitkeep`ファイルを使用。

**Push時:**

- 全ノートに対して`.gitkeep`を配置
- 空ファイルなのでSHAは常に同じ（既存SHAがあれば再利用）

**Pull時:**

1. まず`.gitkeep`ファイルから空のノート（リーフがないノート）を復元
2. 次に`.md`ファイル（リーフ）を復元
3. `.gitkeep`ファイル自体はユーザーには見えない

---

## API呼び出し回数

### Push処理（Git Tree API）

1. リポジトリ情報取得（1回）
2. ブランチのHEAD取得（1回）
3. コミット取得（1回）
4. 既存ツリー取得（1回）
5. 新しいTree作成（1回）
6. 新しいコミット作成（1回）
7. ブランチ更新（1回）

**合計: 7回**

### Pull処理

1. リポジトリ情報取得（1回）
2. ツリー取得（1回、recursive）
3. 各ファイルのコンテンツ取得（ファイル数回）

**合計: 2 + ファイル数**

---

## エラーハンドリング

- 各API呼び出しでエラーチェック（`response.ok`）
- エラーメッセージをユーザーに表示（エラーコード付き）
- ネットワークエラーはtry-catchで捕捉

### エラーコード

各エラー返却箇所に一意のエラーコード（`E-xxxx`）が割り当てられている。ユーザーからの報告時にコードだけで発生箇所を特定できる。

| 範囲           | 関数                           | 説明                                                                                                |
| -------------- | ------------------------------ | --------------------------------------------------------------------------------------------------- |
| E-1001〜E-1019 | `pushAllWithTreeAPI`           | Push処理のエラー                                                                                    |
| E-2001〜E-2017 | `pullFromGitHub`               | Pull処理のエラー                                                                                    |
| E-3001〜E-3009 | `testGitHubConnection`         | 接続テストのエラー                                                                                  |
| E-4001〜E-4016 | `pullArchive`                  | アーカイブPullのエラー                                                                              |
| E-5001〜E-5003 | `executePush` / `pushToGitHub` | Push前バリデーション。E-5003 は Push 前のリモート確認が取れず中止し、原因を特定できないとき（#360） |

エラーコードは各関数の return 文に `errorCode` フィールドとして定義されている。`sync-handlers.ts` の `translateGitHubMessage` が翻訳済みメッセージの末尾にコードを付与して表示する（翻訳するキーは `github.*`・`toast.*`・`settings.gitlab.*`）。

同期先が GitLab のときの固定文言（トークンの権限不足・保護ブランチ・名前の置き換えによるパスの重なり）は、E コードを新設せず、同じ段階の失敗と同じコードに出す。対応は `gitlab-design.md` §4.13。

HTTPレスポンスが取得できたエラーでは、ステータスコードも併記される（例: `E-1002/403`）。
ネットワークエラーやバリデーションエラーなど、HTTPレスポンスがない場合はエラーコードのみ表示される。

Push 前のリモート確認（stale 判定）が取れず手動 Push を中止したときは、これまで送信側（`pushAllWithTreeAPI`）が同じ原因で返していた文言・コード・HTTP ステータスをそのまま出す: レート制限は E-1001（リポ取得）／E-1003（ブランチ取得）、リポ取得の失敗（401・403・404・5xx のすべて）は E-1002、ブランチ取得の失敗は E-1005、設定不正は E-1018、通信例外は E-1017。E-5003 は、判定結果が想定外の形で原因を特定できないときだけ（通常は出ない）。
