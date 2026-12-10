# GitLab 実機プローブの結果（#360 第2段階・付録 A）

[gitlab-design.md](./gitlab-design.md) 付録 A の C1〜C21 を、gitlab.com の `kako-jun/agasteer-test`（private）で実施した結果。

- 実施日: 2026-12-10（API は 2026-12-10 08:00〜08:12 UTC に叩いた）。
- 方法: curl 相当の HTTP を `Origin: https://agasteer.llll-ll.com` 付きで送った（Node のスクリプトではなく、使い捨ての手順。リポには入れていない）。`PRIVATE-TOKEN` ヘッダのみ。トークンの値は記録していない。
- 対象は `agasteer-test` だけ。ほかのプロジェクト・一時プロジェクトは作っていない（C11 が未実施なのはこのため）。GitHub 側（C10 の比較）はトークンが無いので触っていない。
- ブランチは一時ブランチ `probe-20261210-<番号>` で行い、終了時にすべて消した。最終状態は末尾の「後始末」。

## 最初に分かったこと: このトークンはリポジトリの読み取りができない

渡されたトークンは、**書き込み系と一部の読み取りしか通らなかった**。これが今回最大の発見で、残りの項目の多くを止めた。

| 操作                                                                                                                                                | 結果                                                                                                                      |
| --------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `GET /projects/:id`、`GET /repository/branches`、`GET /repository/commits[/:sha]`、`…/commits/:sha/diff`                                            | 200                                                                                                                       |
| `POST /repository/commits`、`POST/DELETE /repository/branches`、`PATCH/DELETE /protected_branches`、`PUT /projects/:id`（default_branch）           | 200 / 201 / 204（書き込みは通る）                                                                                         |
| `GET /repository/tree`、`/repository/files/:path`（HEAD・raw 含む）、`/repository/blobs/:sha/raw`、`/repository/archive.zip`、`/repository/compare` | **403** `insufficient_granular_scope`（「fine-grained personal access token の project 権限 `Repository: Read` が要る」） |
| `GET /user`                                                                                                                                         | **403** 同上（`User: Read`）                                                                                              |
| `GET /personal_access_tokens/self`、`GET /personal_access_tokens`                                                                                   | **403** 同上（`Personal Access Token: Read`）                                                                             |

- `Authorization: Bearer` に替えても同じ 403。
- 403 の本文は `{"error":"insufficient_granular_scope","error_description":"…requires a fine-grained personal access token with the following project permissions: [Repository: Read]."}` の形。
- **意味**: gitlab.com は今、トークンの権限を細かく見ている（`api` スコープ相当でも、ツリー・ファイル・blob・アーカイブの読み取りだけが止まった）。つまりこのトークンは「従来型 api スコープ」ではなく、Commit・Branch の書き込みと一部の読み取りしか許さない細粒度のものだった可能性が高い。ただしトークンの種類と権限は、`/personal_access_tokens/self` が 403 のため API からは確認できなかった（画面で確認が要る）。
- **設計への影響**: 「`api` スコープなら足りる」という設計書の前提（§1.9・パリティ表 行 2）は、**実機ではまだ裏づけられていない**。Agasteer の Pull・スナップショット・stale 診断は、ツリーと blob を読む（`Repository: Read`）。細粒度のトークンを使う利用者のために、案内に必要な権限の一覧（Repository の Read と Write、Branch、Commit、Project の Read など）を載せる必要がある。また接続テストを `GET /user`（パリティ表 行 8）にすると、この種のトークンでは 403 になり「無効なトークン」と誤読されうる。**接続テストは `GET /projects/:id` と、ツリーの 1 回の読み取り（`Repository: Read` の確認）にする**。403 の `error` が `insufficient_granular_scope` のときは「トークンの権限が足りません（必要: …）」と出し分ける。
- 読み取りが通る正しいトークンで、下の「ブロックされた項目」を再実行する必要がある（kako-jun が `Repository: Read` を足したトークンか、従来型の `api` スコープを作り直して渡す）。

## C1〜C21 の結論一覧

| ID  | 結論                    | 要点                                                                                                                                                                                               |
| --- | ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| C1  | **不一致（要判断）**    | 保護ブランチ（`allow_force_push: false`）では、`start_sha`＋`force: true` が **400 で拒否**される。§6 の質問 1 の条件が成立した                                                                    |
| C2  | 一致（補足あり）        | 空リポに `start_sha` なし・`.gitkeep`（`content` 省略）つきの 1 コミットが作れた（201）。ただし `main` 以外のブランチ名で作ると**既定ブランチがそのブランチに変わる**                              |
| C3  | **未確定（ブロック）**  | 全ファイル削除のコミットは作れた（201）。ルートのツリーが 200 `[]` か 404 かは、ツリーが読めず確認できなかった                                                                                     |
| C4  | 一部不一致              | 既存パスへの `create`・無いパスへの `update`/`delete` は 400（本文あり）。actions は**順に適用され、順序で結果が変わる**（`create` 先行は一部で黙ってデータが消える）。`delete` 先行の設計は正しい |
| C5  | 一致（CORS 懸念は解消） | 上限は **100 回**（`burst_traffic_per_user_free_plan`）。429 の応答に `Access-Control-Allow-Origin: *` が付く。`Retry-After` は応答にあるがブラウザからは読めない                                  |
| C6  | **未実施（ブロック）**  | アーカイブ・blob が読めない                                                                                                                                                                        |
| C7  | **未実施（ブロック）**  | raw blob が読めない                                                                                                                                                                                |
| C8  | 一致                    | 書いた直後のブランチの読み直しで、古い値は 24 回中 0 回                                                                                                                                            |
| C9  | **未確定（ブロック）**  | `GET /personal_access_tokens/self` は 403（`Personal Access Token: Read` が必要）。`expires_at`・`scopes` の形は確認できず                                                                         |
| C10 | 一部実施                | GitLab 側だけ実施。`..` を含むパスは**黙って正規化**される（不一致の可能性）。GitHub 側は未実施（トークンなし）                                                                                    |
| C11 | **未実施**              | 一時プロジェクトの作成が、今回の「`agasteer-test` 以外に触らない」条件に反する                                                                                                                     |
| C12 | 一致                    | `?statistics=true` で `repository_size` が読めた。ただし更新は遅い（コミット 1 件の実際は 100 件超なのに `commit_count: 1`）                                                                       |
| C13 | 解消済み                | 走らせない（`glpat-`）                                                                                                                                                                             |
| C14 | **不一致（軽微）**      | 同時に 2 本送ると、片方は **400**（`reference does not point to expected object`）。「後着が勝つ」は同時でないときだけ                                                                             |
| C15 | **未実施（ブロック）**  | ツリーが読めない                                                                                                                                                                                   |
| C16 | 一致                    | 空リポは `empty_repo: true`・`default_branch: "main"`・`branches/main` が 404（`404 Branch Not Found`）・ブランチ一覧は 200 `[]`。ツリーは読めず未確認                                             |
| C17 | 一部実施                | `OPTIONS`（`private-token`）は許可。認証つき GET の中身は `Repository: Read` が無く確認できず                                                                                                      |
| C18 | 一致                    | `GET /projects/:id` に `repository_object_format: "sha1"` がある。SHA-256 のリポは見分けられる                                                                                                     |
| C19 | **未確定（ブロック）**  | 新しいコミット SHA の `GET /repository/commits/:sha` は直後から 200。ツリーは読めず未確認                                                                                                          |
| C20 | 一致                    | `.gitkeep` を `content` 省略の `create`（`encoding: base64`）で作れた（201、空ファイル）。`content: ""` も 201                                                                                     |
| C21 | **未実施**              | ログイン中のブラウザで開く手作業。この担当の範囲外                                                                                                                                                 |

## C1 保護ブランチの force

- 手順: 空リポへの最初のコミットで作ったブランチ（GitLab が既定ブランチとして自動保護した。`allow_force_push: false`、push・merge は Maintainers）に、ふつうのコミット X を足したあと、X の 1 つ前 H0 を `start_sha` にして `POST /repository/commits`。
- 観測:

| 状態                            | リクエスト                    | 結果                                                                                                       | ブランチ                  |
| ------------------------------- | ----------------------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------- |
| 保護・`allow_force_push: false` | `start_sha=H0`・`force: true` | **400** `You are not allowed to force push code to a protected branch on this project.`                    | 動かない（X のまま）      |
| 保護・`allow_force_push: false` | `start_sha=H0`・`force` なし  | **400** `A branch called '<名前>' already exists. Switch to that branch in order to make changes`          | 動かない                  |
| 保護・`allow_force_push: true`  | `start_sha=H0`・`force: true` | **201**。親は H0。X は消える                                                                               | 先頭が新コミット（親 H0） |
| 保護・`allow_force_push: true`  | `start_sha=H0`・`force` なし  | **400** `already exists`                                                                                   | 動かない                  |
| 保護なし                        | `start_sha=H0`・`force: true` | **201**。親は H0。できたコミットの差分は「H0 に自分の差分を当てたもの」だけ（直前の force の中身も消えた） | 先頭が新コミット（親 H0） |
| 保護なし                        | `start_sha=H0`・`force` なし  | **400** `already exists`                                                                                   | 動かない                  |

- 結論: **設計書の想定（`start_sha`＋`force` で GitHub の force 付け替えと同じ結果になる）は、保護されていないブランチ、または `allow_force_push` を有効にした保護ブランチでだけ成り立つ。** gitlab.com は既定ブランチを既定で保護し、既定では force を許さないので、そのままでは Push が全部失敗する。`force` を付けずに `start_sha` だけ付けるのは、ブランチが既にあるとどの場合も失敗する。
- 設計への影響: §6 の質問 1 が必要になった（kako-jun の判断待ち）。推奨案は「`force` を使わず、送る直前にブランチ先端を読み直し、H0 から動いていたら中止して競合の流れに回す」。その案の根拠として、C14 で `start_sha` なしの通常のコミット同士は同時に送っても片方が 400 になる（先頭が安全に比較・更新される）ことが分かった。なお `start_sha` なしの通常コミットは**現在の先端の上に actions を当てる**ので、読み直しから送信までの間に他端末が進めると、`update` は新しい先端に当たり、`create` が既存パスだと 400 になる。

## C2・C16 空リポの最初のコミットと読み取り

- 開始時の状態: `empty_repo: true`、`default_branch: "main"`、`repository_object_format: "sha1"`、`GET /repository/branches` は 200 `[]`、`GET /repository/branches/main` は **404**（本文 `404 Branch Not Found`）、`protected_branches` は 200 `[]`。ツリーは 403（権限の件。空リポで 404 になるかは確認できず）。
- 最初のコミット: `POST /repository/commits`、`branch` のみ（`start_sha`・`force` なし）、actions は `create .gitkeep`（`content` なし）と `create .agasteer/notes/x.md`（base64）→ **201**、`parent_ids: []`（親なしの最初のコミット）。
- 直後: `empty_repo: false`。**`default_branch` はコミットしたブランチの名前（今回は `probe-…`）に変わった**。そのブランチは自動で保護された（`allow_force_push: false`）。
- 後始末で分かったこと: 既定ブランチは削除できない（400 `The default branch of a project cannot be deleted`）。`main` を作り直して既定ブランチに戻すには、`POST /repository/branches?branch=main&ref=<SHA>` → `PUT /projects/:id?default_branch=main` → 元のブランチを削除、の順で戻せた。
- 結論: §1.4 の「`branch`＝`default_branch ?? 'main'`」で最初のコミットを作る設計は、空リポの `default_branch` が `"main"` で返る実測と合っている。`main` 以外の名前を使うと既定ブランチが勝手に変わるので、**必ず `default_branch` の値を使う**（設計どおり）。
- 設計への影響: 空リポの最初の Push で作られる既定ブランチは、gitlab.com によって自動で保護される。2 回目以降の Push が C1 の force 拒否に当たるので、C1 の判断と一体で決める。

## C3 空のツリー

- 全ファイルを `delete` するコミットは **201**（`stats.deletions` 3、空のツリーのコミットができる）。`GET /repository/commits/<SHA>` は 200。
- ルートのツリー（`GET /repository/tree?ref=<SHA>`）は 403（権限）で、200 `[]` か 404 かは**確認できていない**。§1.4 の規則（200 で 0 件のときだけ空。404 は失敗）は維持し、読める権限のトークンで再確認する。

## C4 actions の誤り・順序

ツリーが読めないため、できたコミットの差分（`GET /repository/commits/:sha/diff`）で確認した。

| actions（1 コミット）                                                                              | 結果                                                                                |
| -------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| 既にあるパスへ `create`                                                                            | **400** `A file with this name already exists`                                      |
| 無いパスへ `update`                                                                                | **400** `A file with this name doesn't exist`                                       |
| 無いパスへ `delete`                                                                                | **400** `A file with this name doesn't exist`                                       |
| 同じパスを 2 回 `delete`                                                                           | **400** `A file with this name doesn't exist`（actions は順に適用される）           |
| `delete a.md` → `create a.md/x.md`（ファイル→ディレクトリ）                                        | 201。`a.md/x.md` ができ、`a.md` は無くなる                                          |
| `create a.md/x.md` → `delete a.md`                                                                 | **201 だが `a.md/x.md` が作られない**（差分は `a.md` の削除だけ。**黙って落ちる**） |
| `create a.md/x.md`（`a.md` を消さず）                                                              | **400** `13:writing tree writing tree: exit status 128.`（意味のわからない本文）    |
| `delete dir/k.md` → `create dir`（ディレクトリ→ファイル）                                          | 201                                                                                 |
| `create dir` → `delete dir/k.md`                                                                   | **400** `A file with this name doesn't exist`                                       |
| `create dir`（`dir/k.md` を消さず）                                                                | 201（`dir/k.md` が**黙って消えて** `dir` のファイルになる）                         |
| `delete Memo.md` → `create memo.md`、`create memo.md` → `delete Memo.md`（大文字小文字だけの違い） | どちらも 201（リネームとして記録される）。順序の問題は出なかった                    |
| `update` → `delete`（同じパス）／ `create` → `update`（新規パス）                                  | 201 / 201（順に適用される）                                                         |
| `update` で内容が同じ                                                                              | 201（差分は空）                                                                     |
| `.gitkeep` を `content` 省略で `create`（C20）                                                     | 201、空ファイル。`encoding: base64` に `content` 無し・`content: ""` のどちらも 201 |

- 結論: **actions は先頭から順に適用される**。設計書 §1.2 の「`delete` をすべて先に、次に `update`、最後に `create`」は正しい。逆の順（`create` 先行）で、ファイルとディレクトリの入れ替えが**黙ってデータを失う**ケースを実測した。
- 設計への影響: §1.2 の順序の記述の「未確認」を確認済みにする。さらに「送る前の自己検査」（H0 の tree＋actions＝目標の tree）が、順序まで含めて検算する必要がある（`create a.md/x.md` が黙って落ちる組は、検算でしか見つからない）。エラー本文（`13:writing tree …`）は人が読めないので、E-1016 の診断ログに本文の先頭を残す。

## C5 レート制限

- 手順: 同じトークンで `GET /projects/:id` を、ほかのプローブの合間も含めて数分間に重ねた（429 を出した最後の連続分は約 5 回）。429 が出たらすぐ止め、70 秒待って後始末に入った。
- 観測: `ratelimit-limit: 100`、`ratelimit-name: burst_traffic_per_user_free_plan`。`ratelimit-remaining` は 1 分ほどで回復する窓。残り 0 のあと **101 回目で 429**。
- 429 の応答: `Content-Type: text/plain`、本文 `Rate limit exceeded; see https://docs.gitlab.com/user/gitlab_com/rate_limits/ for more details`、**`Access-Control-Allow-Origin: *` あり**、`Retry-After: 59` と `RateLimit-*` は応答にあるが、`Access-Control-Expose-Headers` に無いので**ブラウザからは読めない**。サーバーは `server: cloudflare`。
- 結論: ドキュメントの「1 分 100 回」と一致。**429 に CORS のヘッダが付く**ので、§1.6 の 4 の「付かない場合の `TypeError` の扱い」は要らない（設計の保険の分岐を削れる）。待ち秒数はブラウザから読めないので、設計どおり 60 秒固定。
- 注意: 上限は**トークンの持ち主（アカウント全体）**に掛かる。リクエストの数には、書き込みも読み取りも含まれる。

## C8・C19 書いた直後の読み直し

- 手順: コミット直後に `GET /repository/branches/:b` を 8 回ずつ、間隔 0・100・500 ms で（計 24 回）。
- 観測: **古い SHA を返した回数は 0 / 24**。
- C19: 新しいコミット SHA を ref にしたツリーの読み取りは権限で確認できなかった。`GET /repository/commits/<新 SHA>` は直後から 200。ツリーは別途確認する。
- 結論: #316 の GitLab 版は、少なくともこの条件では再現しなかった（設計どおり観測のみ）。

## C9 トークン自身の情報

- `GET /personal_access_tokens/self` は 403（`insufficient_granular_scope`、`Personal Access Token: Read` が必要）。応答の形は確認できなかった。設計書 §1.9 の「読めなければ表示しないだけ」の分岐が実際に使われる（細粒度トークンはこの権限が無いと読めない）。期限・スコープの表示は、読めたときだけ出す。

## C10 `..` を含むパス（GitLab のみ）

アプリが作るパスの形（`.agasteer/notes/<ノート名>/<リーフ>.md`）で、ノート名が `..` のとき。

| `file_path`                       | 結果                                                                            |
| --------------------------------- | ------------------------------------------------------------------------------- |
| `../evil.md`、`..`、`../z.md`     | **400** `Path cannot include directory traversal`                               |
| `.agasteer/notes/../note/leaf.md` | **201**。**`.agasteer/note/leaf.md` として作られる（`..` が黙って解決される）** |
| `.agasteer/notes/../../q.md`      | **201**。`q.md`（ルート直下）として作られる                                     |
| `x/../y.md`                       | **201**。`y.md`                                                                 |

- 結論: 先頭が `..` なら拒否（400）、途中の `..` は**拒否されずに別のパスに解決される**。ノート名が `..` のリーフは、`.agasteer/notes/` の外に書かれ、Push 後の tree に自分のパスが無い（次の Pull で消える）。GitHub の挙動（C10 の比較）は未実施（トークンなし）。
- 設計への影響: パリティ表 行 36（D-57）の `..` の件は、**GitLab では黙って別の場所に作られる**危険な失敗になる。ノート名・リーフ名・フォルダ名に `.` と `..` だけの名前を許さない対策（`sanitizePathPart`）は GitLab 対応の前に要る（GitHub 側の挙動は別途確認）。

## C12 容量の統計

- `GET /projects/:id?statistics=true` は Owner のトークンで 200。`statistics.repository_size`（バイト）と `storage_size`・`commit_count` などが付く。**更新は遅い**（このプローブで数十件のコミットを足したあとも `commit_count: 1`、`repository_size: 1656`）。「目安」と書く設計（E-1）のとおり。

## C14 同時の Push

- 手順: 保護なしのブランチで、同じ `start_sha`・`force: true` の Commits API を 2 本、スレッドで同時に送る（2 回）。続けて `start_sha` なしの通常コミットも 2 本同時に。
- 観測: いずれも **片方が 201、もう片方が 400**（`9:reference update: reference does not point to expected object.`）。どちらが勝つかは毎回違う。負けた側のブランチは動かない。
- 結論: ブランチの更新は比較して入れ替える（compare-and-swap）で守られている。**真に同時のときは後着が勝たず、片方が失敗する**（GitHub の `PATCH` の force はこの場合に失敗しない）。ずれた時間差のとき（C1 の実測）は後着が勝つ。
- 設計への影響: 失敗は「Push 失敗」として E-1016 に落とし、dirty のまま次の周期でやり直す（§1.7 E-3 の経路。データは失われない）。診断ログに本文を残す。

## C17 メディアの raw

- `OPTIONS …/repository/files/:file/raw`（`Access-Control-Request-Headers: private-token`、`Origin` つき）: **200**、`access-control-allow-origin: *`、`access-control-allow-headers: private-token`、GET を含むメソッドを許可。認証つきの GET は `Repository: Read` が無く 403。本文のバイト一致と、private プロジェクトで読めることは**未確認**。

## C18 SHA-256 の見分け

- `GET /projects/:id` の応答に **`repository_object_format`** がある（今回の値は `"sha1"`）。`sha256` のときは接続テストで検出して「対応していない」と出せる。

## 設計書に反映したもの

[gitlab-design.md](./gitlab-design.md) の以下を、実測に合わせて直した。

- §1.2: C1・C4 の結果（force の拒否、actions の順序の実測）。
- §1.4: C2・C16 の結果（空リポの `default_branch`、最初のコミットで既定ブランチが変わる点）。
- §1.6 の 4: C5 の結果（429 に CORS が付くので `TypeError` の分岐は不要）。
- §1.9: トークンの権限（細粒度の場合に必要な権限、接続テストを `GET /user` にしない）。
- §5.1: 結果の列、§5.2: リスク 1・17 の更新と新しいリスク、§6: 質問 1 が成立した旨、付録 A.6。

## ブロックされた項目の再実行

次の項目は、`Repository: Read`（ツリー・ファイル・blob・アーカイブ）が読めるトークンで、同じ手順で再実行する。

- C3（空のツリーのルートが 200 `[]` か 404 か）、C6、C7、C15、C17 の GET、C19 のツリー、C9（`personal_access_tokens/self` の形。細粒度では `Personal Access Token: Read` を足す）。
- C2・C16 の「空リポのツリーが何を返すか」は、空リポの状態が必要（`agasteer-test` は今は空ではない）。
- C11・C21 と、C10 の GitHub 側は別の権限・手作業が要る。

## 後始末

- 開始時: `agasteer-test` は空（`empty_repo: true`、`default_branch: "main"`、ブランチ無し、保護無し）。開始時の `main` 先端 SHA は**無い**（`main` 自体が無かった）。
- 終了時: 最初のコミットを `main` 以外のブランチに作ったため既定ブランチが変わった。**元に戻すため、最初のコミット `0372fc4362e7529da0f161ba861d85ea38a83216`（`.gitkeep` と `.agasteer/notes/x.md` だけ）から `main` を作り、既定ブランチを `main` に戻した**。終了時の `main` 先端 SHA は `0372fc4362e7529da0f161ba861d85ea38a83216`。
- 一時ブランチ `probe-20261210-*` は全部削除した。保護ブランチの設定は無い（プローブで作られた自動保護は、解除と削除で無くなった）。`main` は保護していない（プローブ前も空で保護は無かった）。
- 一時プロジェクトは作っていない。プロジェクトの設定の変更は、既定ブランチを `main` に戻した 1 回だけ。
