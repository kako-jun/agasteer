# GitLab 対応の設計書（#360 第2段階）

Issue #360「GitLab を同期先に選べるようにする」の第2段階の設計。**実装コードはまだ変えていない。**

- 前提資料（どれも未マージの PR にある。**マージ順は #363 → #362 → #365 → #364（この PR）**。それまでは下のリンクが切れるので、パスと PR 番号で辿る）:
  - `docs/development/test-matrix.md`（PR #363。回帰テストの棚卸し・偽リモートの設計案）
  - `docs/development/gitlab-parity.md`（PR #362。パリティ表・全 54 行）
  - `docs/development/gitlab-wording-inventory.md`（PR #362。GitHub 限定の文言）
  - `docs/development/sync-fixes-t37-t38-t13-t27.md`（PR #365。T37・T38・T13・T27 の調査書と実装結果）
  - Issue #360 の全コメント
- 作成日: 2026-12-10。初版は第1段階（HostingProvider、#361）マージ後の main（`efc1887`）。
- **改訂（同日）**: main の `5173cb6`（T13 #366・T37 #367・T27 #368・T38 #369 のマージ後）に合わせて見直した。反映したもの: 同期先を入力した URL から自動で決める（§3）、アイコン（§3.5）、`owner/repo` の期間限定の互換（§3.6）、4 件の修正後の挙動との整合（§1.3・§1.4・§1.6・§2・§4）、エラーコードの維持（§1.3）、実機プローブの手順書（付録 A）。
- **独立レビューの反映（同日）**: `settings.repoName` を生のまま使う全箇所と再発防止（§2.3）、読みの互換と書き換えを 2 リリースに分ける（§3.6）、`gitlabToken` の暗号化と伏せ字（§3.2）、URL の入力の境界と確定のしかた（§3.1）、actions の順序（§1.2）、CDN の 429（§1.6）、5xx の扱い（E-3）、パリティ表 54 行と `D-` 番号（§1.10・§1.11）、`createHostingProvider` の移し先（§1.1）、PR 5・6 の完了条件と例外（§4）、プローブの項目の追加（付録 A）。
- GitLab 側の根拠は公式ドキュメント（docs.gitlab.com・design.gitlab.com・handbook.gitlab.com）と、**認証なしで行った gitlab.com・api.github.com への実測**（下の「実測済みの事実」）。実トークンでの接続（2026-12-10・12-11 の実機プローブ。結果は gitlab-probe-results.md）もした。確かめられなかったことは「未確認」と書いた。

## 0. 守る決定（kako-jun）

| #   | 決定                                                                                              | この設計での扱い                                                                                                                                              |
| --- | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ①   | GitHub で動いている現在の挙動が仕様。変えない                                                     | GitHub の通信（URL・メソッド・本文・順序）を録画した「ゴールデン」を先に作り、以後の全 PR で一致を確かめる（§4）                                              |
| ②   | GitLab は GitHub との体感差が出ないことが最優先。差が出る点だけ設定画面で説明                     | 各行に「体感差」の列を置き、差が出るものだけ画面で説明する（§3）                                                                                              |
| ③   | テスト用リポを GitHub・GitLab の両方に置き、同じシナリオを両方で流す                              | 偽リモート（GitHub 形式・GitLab 形式）と実機の契約テスト（両方の agasteer-test）を、同じシナリオで引数化する（§4）                                            |
| ④   | GitHub 限定に読める文言を残さない                                                                 | 文言に同期先名を差し込む。GitHub を選んでいる人には今と同じ文字列が出ることをテストで確かめる（§3.4）                                                         |
| ⑤   | 迷うもの以外は Claude の推奨で進める                                                              | 本当に迷う点だけ §6 に置いた                                                                                                                                  |
| ⑥   | 同期先は入力した URL（ホスト名）から自動で決める。同期先の select は置かない                      | §3.1〜§3.4。v1 で認識するのは `github.com` と `gitlab.com` だけ                                                                                               |
| ⑦   | アイコンは、認識後はその同期先の公式アイコン、認識前は両方を出してよい。中立アイコンは使わない    | §3.5。GitLab は**暫定で公式ロゴ（tanuki）を使う**（kako-jun 決定。商標ガイドラインが原則認めていないことを承知のうえ。見直しは #370）。ボタンの幅は増やさない |
| ⑧   | `owner/repo` 形式は期間限定の後方互換（GitHub とみなし、更新後の最初の起動で URL に変換して保存） | §3.6。画面に案内・ダイアログ・設定項目は足さない。ロールバックに備え、読みの互換（R1）と起動時の変換（R2）を別のリリースに分ける                              |
| ⑨   | T13・T37・T38・T27 は不具合として直した（main にマージ済み）。直した後の挙動が GitHub の仕様      | §1.3・§1.4・§1.6・§2.1・§4。GitLab でも同じ挙動・同じエラーコード・同じ文言にする                                                                             |

## 実測済みの事実（2026-12-10、gitlab.com、認証なし）

公開プロジェクト（gitlab-org/gitlab-foss）に、`Origin` ヘッダを付けて curl で確かめた。**下の表はすべて確認済み**（「未確認」は §5.1 と付録 A のプローブに残したものだけ）。とくに CORS は、`/api/v4` が**任意のオリジン**（`Access-Control-Allow-Origin: *`）を許し、preflight で **`private-token` ヘッダ**と **POST・PUT・DELETE**（ほかに GET・HEAD・PATCH）を許すことを確認済み。`Retry-After` と `RateLimit-*` は `Access-Control-Expose-Headers` に無いので、**ブラウザからは読めない**ことを確認済み。

| 項目                                                                   | 結果                                                                                                                                                                                                                                                                                                                                                                                           | 効く行              |
| ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- |
| CORS（`/api/v4`）                                                      | `Access-Control-Allow-Origin: *`。preflight は `private-token, content-type` と GET/HEAD/POST/PUT/PATCH/DELETE を許可（親タスクの実測と一致）                                                                                                                                                                                                                                                  | 3・4                |
| **ブラウザから読める応答ヘッダ**（`Access-Control-Expose-Headers`）    | `Link, X-Total, X-Total-Pages, X-Per-Page, X-Page, X-Next-Page, X-Next-Page-Token, X-Prev-Page, X-Gitlab-Blob-Id, X-Gitlab-Commit-Id, X-Gitlab-Content-Sha256, X-Gitlab-Encoding, X-Gitlab-File-Name, X-Gitlab-File-Path, X-Gitlab-Last-Commit-Id, X-Gitlab-Ref, X-Gitlab-Size, X-Request-Id, ETag, X-Streaming-Format`。**`Retry-After`・`RateLimit-*` は含まれない＝ブラウザからは読めない** | 15・20・45          |
| ツリー取得の `ref` にコミット SHA                                      | `GET …/repository/tree?ref=<40桁SHA>` → **200**（パリティ表 行 13 の未確認が解消）                                                                                                                                                                                                                                                                                                             | 13・24              |
| 存在しない SHA・壊れた SHA・存在しないブランチ・存在しないプロジェクト | tree・commit・branch・project いずれも **404**                                                                                                                                                                                                                                                                                                                                                 | 8・22・24・50       |
| 存在しない `path` のツリー                                             | 404（ドキュメントどおり）                                                                                                                                                                                                                                                                                                                                                                      | 14                  |
| keyset のページ分割                                                    | `pagination=keyset&per_page=100&recursive=true` で `Link: <…page_token=…>; rel="next"` が返る（ヘッダは読める）                                                                                                                                                                                                                                                                                | 15・52              |
| raw blob                                                               | `GET …/blobs/:sha/raw` → 200、`Cache-Control: … no-store, no-cache`、ACAO `*`。`…/blobs/:sha`（`/raw` なしの誤記）は 308                                                                                                                                                                                                                                                                       | 18・19・23          |
| ファイルの HEAD                                                        | `HEAD …/files/README.md?ref=master` → 200、`X-Gitlab-Blob-Id`・`X-Gitlab-Size`                                                                                                                                                                                                                                                                                                                 | 20                  |
| アーカイブ                                                             | `GET …/repository/archive.zip?sha=<SHA>&path=<dir>` → 200、`application/zip`、ACAO `*`                                                                                                                                                                                                                                                                                                         | 19・24（追加）      |
| GitLab.com のレート制限（ドキュメント）                                | 認証済み Free: **1 分 100 回**・1 時間 5,000 回。アーカイブ 1 分 5 回。repository files API は IP とパスごとに 1 分 500 回                                                                                                                                                                                                                                                                     | 46                  |
| Commits API の `force`（ドキュメント）                                 | 「`start_branch` か `start_sha` を基にした新しいコミットで `branch` を上書きする」。`start_sha` は 40 桁必須。保護ブランチとの関係は**記載なし**                                                                                                                                                                                                                                               | 25・29・44          |
| Personal access token の接頭辞（ドキュメント）                         | `glpat-`（docs.gitlab.com「GitLab token overview」の表）。旧 §5.1 の C13 は解消                                                                                                                                                                                                                                                                                                                | 1（プレースホルダ） |

**GitHub 側（2026-12-10、api.github.com、認証なし、公開リポ）** — `owner/repo` の互換（§3.6）の境界を決めるために確かめた。

| リクエスト                                      | 結果                                  | 意味                                                                                                          |
| ----------------------------------------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `GET /repos/{owner}/{repo}`                     | 200                                   | —                                                                                                             |
| `GET /repos/{owner}/{repo}/`（末尾スラッシュ）  | **404**                               | 末尾に `/` の付いた旧値は、今のアプリでも同期できていない                                                     |
| `GET /repos/{owner}/{repo}.git`                 | **404**                               | `.git` の付いた旧値も、今のアプリでは同期できていない                                                         |
| `GET /repos/{Owner}/{Repo}`（大文字小文字違い） | 200（`full_name` は正規の小文字表記） | 大文字小文字の違う旧値は**今も同期できている**。手元の保存キーはその表記のまま作られている（§3.6 で変えない） |

**ロゴの利用規定（一次情報、2026-12-10 に読んだ）** — §3.5 の根拠。

| 対象                               | 出典                                                                                                         | 要点（原文の趣旨）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GitHub（Invertocat・ワードマーク） | brand.github.com/foundations/logo（github.com/logos の転送先）                                               | 「Use a permitted GitHub logo to inform others that your project integrates with GitHub」は**してよいこと**。色は白・黒（まれに灰・緑）のみ。**色・寸法の変更、他の語や図形との組み合わせ、マスコット（Octocat・Mona）での代用は禁止**。提携・推奨を匂わせない。明示の最小サイズ・余白の数値は書かれていない（余白は図のみ）                                                                                                                                                                                                                                                              |
| GitLab（tanuki・コアロゴ）         | handbook.gitlab.com の Trademark Guidelines（最終改訂 2024-07-03）、design.gitlab.com の core-logo・logomark | 「**Use of the Logos is not permitted under these Guidelines**」（CE をそのまま再配布する場合を除く）。「Requests to use the Logos in … user interfaces for products, integrations … will generally be refused」。名前「GitLab」は、連携していることを正確に示すためなら使ってよい（1.1.1）が、その際は最初の・最も目立つ言及の近くに「GITLAB is a trademark of GitLab Inc. in the United States and other countries and regions」と TM 記号を付ける（1.2.2・1.2.3）。デザイン規定では、ロゴの最小サイズ 20px、余白は小文字 a の高さ、単色は白か charcoal、色の変更・線の追加・変形は禁止 |

---

## 1. 方式の決定

### 1.1 全体の形

第1段階の `HostingProvider` は「リクエストの組み立て」だけを抽象化し、応答の形（`object.sha`・`tree.sha`・`truncated`・ステータスの意味）は GitHub のまま上の層に漏れている。GitLab は手順そのものが違う（Push が 1 リクエスト、tree SHA が無い、ページ分割）ので、**手順の単位でプロバイダを分ける**。

- **低水準（今の `HostingProvider`）**: **GitHub 専用のまま残す**（名前もインターフェースも変えない）。GitLab は `HostingProvider` を実装しない。GitLab は下の高水準の `SyncRemote` だけを実装し、その中で GitLab の API を直接組み立てる（GitLab の手順は GitHub の低水準の操作に 1 対 1 で対応しないため。例: tree の作成・ref の付け替えが無い）。
- **`createHostingProvider` の呼び出しの移し先**（今は `api/github.ts`・`api/github/snapshot.ts`・`api/github/http.ts`（`new GitHubProvider`）・`diagnostics/stale-extras.ts`・`diagnostics/ref-verify.ts`（`new GitHubProvider`）・`api/media.ts`・`api/media-library.ts`・`api/media/history.ts`）: **PR 5 で、同期の中核（`api/github.ts`・`snapshot.ts`・`pull-base.ts`・`pull-archive.ts`・`http.ts`・`ref-verify.ts`・`stale-extras.ts`）を、GitHub 版 `SyncRemote` の内側からだけ呼ばれる形にする**。メディアの 3 ファイルは PR 11（GitLab のメディア）の直前に同じことをする（メディアは通信ゴールデンの対象シナリオが別なので分ける）。PR 5 の後は、`api/hosting/` と `api/github/` を import できるのは GitHub 版 `SyncRemote` とメディアの 3 ファイルだけ、と ESLint で制限する（メディアの移し替え後はメディアも外す）。
- **高水準の操作（新設、仮名 `SyncRemote`）**: 上の層（Push・Pull・スナップショット・stale 判定・診断・メディア）が呼ぶのはこれだけにする。

| 操作                                                                                                    | 返すもの（プロバイダ非依存の形）                                                                                 |
| ------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `getRepoInfo()`                                                                                         | `{ defaultBranch, isEmpty }`                                                                                     |
| `getHead(branch)`                                                                                       | `{ kind: 'ok', commitSha } \| { kind: 'empty' } \| エラー`                                                       |
| `readTree(commitSha)`                                                                                   | `{ entries: { path, mode, blobSha }[] }` を**全件読めたときだけ**成功。読み切れなければ `truncated` か通信エラー |
| `readBlobRaw(blobSha)` / `readBlobsBulk(commitSha, …)`                                                  | 元のバイト列（UTF-8 変換なし）                                                                                   |
| `getCommitInfo(sha)`                                                                                    | `{ parentSha, committedAt }`（stale 診断用）                                                                     |
| `commitTree(plan)`                                                                                      | Push の本体。`plan` = 基準コミット・基準 tree・目標のファイル集合。成功で `{ commitSha, parentSha }`             |
| `verifyHead(branch, sha)`                                                                               | ref 検証（記録専用）                                                                                             |
| `parseRateLimit(res)` / `classifyStatus(res, step)`                                                     | レート制限の判定と、ステータスの意味（下の 1.3）                                                                 |
| メディア: `ensureMediaRepo`・`uploadMedia`・`deleteMedia`・`listMedia`・`fetchMedia`・`collapseHistory` | 今の `media*.ts` の各処理の結果の形をそのまま使う。`collapseHistory` は GitLab で `'unsupported'` を返す         |

GitHub 版の高水準操作は、**今のコードの手順をそのまま移すだけ**（同じ URL・同じ順・同じタイムアウト・同じ E コード）。移したことは §4 の通信ゴールデンで確かめる。

### 1.2 Push のコミット方式（最重要）

**GitHub の現在の Push**（`pushAllWithTreeAPI`）: repo → ref（HEAD＝H0）→ commit（H0 の tree）→ tree 全件 → metadata blob → 目標の tree を**丸ごと** POST（`.agasteer/notes/` と `.agasteer/archive/` は作り直し、ほかは既存の SHA を再利用して保持）→ commit（親＝H0）→ ref を **force** で付け替え。

**GitLab の Push（決定）**: 1〜5 は同じ読み取りをし、最後の 3 リクエストを Commits API 1 回に置き換える。

```
POST /projects/:id/repository/commits
{
  "branch": <default_branch>,
  "start_sha": <H0>,
  "force": true,
  "commit_message": "Agasteer pushed notes",
  "actions": [ …H0 の tree と目標の tree の差分… ]
}
```

**なぜ等価か**: `start_sha = H0` と `force: true` で、GitLab は「H0 を親にした新しいコミットでブランチを上書きする」（ドキュメント）。GitHub の「親＝H0 のコミットを作って ref を force 付け替え」と同じ結果になる。

- できあがるコミット: 親は H0、tree は「H0 の tree に差分を当てたもの」＝ GitHub が丸ごと送る目標の tree と同じ（下の差分の規則で保証する）。
- 読み取り後に他端末が Push していた場合: GitHub は後着が勝ち、先着のコミットはブランチから外れる（#237 で維持と決定、test-matrix R9）。GitLab も `force` で同じになる。**ここをわざと「より安全」に変えない**（決定①。変えると、GitLab だけ混ざった状態が生まれ、metadata.json と実ファイルが食い違う。下の「採らなかった案」）。

**差分（actions）の規則**: 目標の tree（GitHub が送るのと同じ `buildTreeItems` の結果＋metadata.json）と、H0 の tree を、**`.agasteer/notes/` と `.agasteer/archive/` 配下だけ**比べる（GitHub もこの 2 つだけを作り直し、それ以外は保持している）。

| H0 の tree            | 目標の tree | action                                                                                    |
| --------------------- | ----------- | ----------------------------------------------------------------------------------------- |
| 無い                  | ある        | `create`（`encoding: base64`。`.gitkeep` は `content` 省略＝空ファイル）                  |
| ある（blob SHA 同じ） | ある        | 送らない（GitHub の SHA 再利用と同じ）                                                    |
| ある（SHA 違い）      | ある        | `update`（`encoding: base64`）                                                            |
| ある                  | 無い        | `delete`                                                                                  |
| アーカイブ未ロード    | —           | `.agasteer/archive/` 配下は一切 action を出さない（GitHub が既存 SHA で保持するのと同じ） |
| 上の 2 つ以外のパス   | —           | 一切 action を出さない（GitHub の preserveItems と同じ）                                  |

- **actions の順序**: `delete` をすべて先に、次に `update`、最後に `create` の順に並べる（同じ順の中はパスの昇順）。ファイルとディレクトリの入れ替え（`a.md` を消して `a.md/` の下に作る、またはその逆）や、大文字小文字だけのリネーム（`Memo.md` → `memo.md`）で、`create` が先に来ると「既にある」で失敗しうるため。**確認済み（実機プローブ C4、[gitlab-probe-results.md](./gitlab-probe-results.md)）**: actions は先頭から順に適用される。`create a.md/x.md` → `delete a.md` は 201 なのに `a.md/x.md` が作られず（黙って落ちる）、`delete a.md` → `create a.md/x.md` は期待どおり。大文字小文字だけのリネームは両順序とも通る。
- **比べるのは blob だけ**: H0 の tree は `recursive=true` で読むので、`type: tree`（ディレクトリ）と `type: commit`（サブモジュール）のエントリも返る。差分は `type: blob` のエントリだけで取る。ディレクトリは Git が中身から決めるので action は要らない。サブモジュールはアプリが作らないもので、2 つの接頭辞の下にあれば GitHub の Push では作り直しで消える。GitLab では `delete` を出さず残す（差として記録するだけ。サブモジュールを `.agasteer/` に置く利用者は想定しない）。
- **`.gitkeep`**: `content` を省いた `create` で空ファイルを作れる（確認済み C20、201）。`content: ""`・`encoding: base64` でも 201 で、結果は空の blob（SHA は同じ）。
- **リネーム・移動**: `delete`＋`create` にする。`move` は v1 では使わない（送るバイト数は増えるが、取り違えの余地が無い。後で `move`＋`previous_path` の最適化を足しても結果の tree は同じ）。
- **複数ファイル**: 1 コミットに全部入れる。GitHub と同じく 1 Push＝1 コミット。
- **変更ゼロ**: 今の `hasAnyChanges` の早期 return をそのまま通る（空コミットは作らない）。
- **mode**: GitHub は作り直すエントリを `100644` で書く。GitLab は `update` で mode を変えない。`.agasteer/` 配下に実行属性のファイルがある場合だけ差が残る（アプリはそういうファイルを作らない。差は記録だけして対処しない）。
- **送る前の自己検査**: 「H0 の tree ＋ actions ＝ 目標の tree」を、送る直前に純関数で検算し、合わなければ送らずに失敗にする（差分の取りこぼしで削除漏れのゴミが残るのを防ぐ。パリティ表 行 27）。この純関数は単体テストで固定する。
- **サイズ**: 20MB を超えるリクエストは 30 秒に 3 回まで、上限は 300MB（ドキュメント）。ノートの Push が 20MB を超えるのは稀で、超えても連打しない限り当たらない。
- **作者**: `author_name`/`author_email` は付けない（GitLab ではトークンの持ち主になる）。GitHub の `agasteer@users.noreply.github.com` は GitHub 専用のドメインなので持ち込まない。履歴上の見分けはコミットメッセージ（今と同じ文言）でつく。アプリの動作には影響しない。

**採らなかった案**: `force` を付けず、ブランチの先端に積む（パリティ表の初期案）。他端末のコミットを消さない点では安全だが、(1) 読み取り後に他端末が新しいノートを足すと、ファイルはあるのに metadata.json（後着が上書き）に載らない状態が生まれ、ID が読むたびに変わる（untracked）、(2) Push した端末の手元にそのファイルが無いのに、手元の「最後に同期したコミット」は最新になるので、誰も気づかない。GitHub には無い状態を GitLab だけに作るので採らない。

**保護ブランチ**: GitLab は既定ブランチを既定で保護する。保護ブランチは force push 禁止が既定（UI のトグルは「Allowed to force push」）。**確認済み（C1）: 止められる**。保護ブランチ（`allow_force_push: false`）への `start_sha`＋`force: true` は 400 `You are not allowed to force push code to a protected branch on this project.`。`allow_force_push` を有効にした保護ブランチと、保護の無いブランチでは通る（親は `start_sha`）。`force` なしで `start_sha` を付けると、ブランチが既にある限りどの場合も 400（`already exists`）。したがって **§6 の質問 1 が成立している（kako-jun の判断待ち）**。

### 1.3 応答・エラーの正規化

- ステータスの意味はプロバイダの中で決め、上の層には「同じ段階で同じ E コード・同じ i18n キー」を返す。GitLab の各段階は、GitHub の対応する段階の E コードを使う（バグレポートで同じ番号が同じ意味になる）。

| 段階                  | GitHub（現行）                          | GitLab                                                                                         | E コード                         |
| --------------------- | --------------------------------------- | ---------------------------------------------------------------------------------------------- | -------------------------------- |
| repo 情報             | `GET /repos/{r}`                        | `GET /projects/:id`                                                                            | E-1001 / E-1002                  |
| HEAD                  | `GET /git/ref/heads/{b}`                | `GET /repository/branches/:b`                                                                  | E-1003 / E-1005                  |
| 空リポの初期化        | `PUT /contents/.gitkeep`                | なし（最初のコミットに含める。1.4）                                                            | E-1004 は使わない                |
| base commit           | `GET /git/commits/{H0}`                 | 不要（ツリーを `ref=H0` で直接読む）                                                           | E-1006 / E-1007 は使わない       |
| tree 全件             | `GET /git/trees/{t}?recursive=1`        | `GET /repository/tree?ref=H0&recursive=true&per_page=100&pagination=keyset` を最後のページまで | E-1008 / E-1019                  |
| metadata              | `GET /git/blobs/{sha}`                  | `GET /repository/blobs/:sha/raw`                                                               | E-1009 / E-1010                  |
| tree 作成             | `POST /git/trees`                       | なし                                                                                           | —                                |
| commit 作成＋付け替え | `POST /git/commits` → `PATCH /git/refs` | `POST /repository/commits`（1 回）                                                             | E-1013 / E-1014（429 は E-1013） |
| ref 付け替えの失敗    | E-1015 / E-1016                         | 保護ブランチで拒否された場合だけ E-1016 と専用の文言（§3.4）                                   | E-1016                           |

- 401 = トークン無効（GitLab は期限切れも 401。文言に期限の可能性を足す）、403 = 権限なし、404 = 見つからない（GitLab は権限の無いプロジェクトも 404 で隠す。実測で存在しないプロジェクトは 404）、429 = レート制限。**GitHub 固有の 409（空リポ）・422（tree）の意味は GitLab に持ち込まない。**

#### 1.3.1 Push 中止のコード（T37、#367）を GitLab でも同じにする

T37 で、手動 Push はリモートの状態（stale 判定）が取れないとき中止してエラーを出すようになった。そのときのコード・文言は、以前は送信側（`pushAllWithTreeAPI`）が同じ原因で出していたものに揃えてある（`actions/stale-check-failure.ts` の `describeStaleCheckFailure`。一致は `stale-check-failure.parity.test.ts` が旧送信側の出力との比較で固定）。**GitLab でも同じ原因には同じコード・同じ i18n キーを出す。**そのため GitLab の `fetchRemoteHeadSha` 相当（`SyncRemote.getHead` の結果を stale 判定の形に直すところ）は、GitHub と同じ形 `{ status, httpStatus, stage: 'repo' | 'ref', rateLimitInfo }` を返す。

| 原因                                 | GitHub（現行）                                                 | GitLab の対応                                                                               | コード / キー                                  |
| ------------------------------------ | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| リポ情報の取得が失敗（応答あり）     | `GET /repos/{r}` が 401・403・404・5xx                         | `GET /projects/:id` が 401・403・404・5xx                                                   | E-1002 `github.repoFetchFailed`（HTTP を併記） |
| ブランチ先頭の取得が失敗（応答あり） | `GET /git/ref/heads/{b}` が 401・403・5xx（404・409 は空リポ） | `GET /repository/branches/:b` が 401・403・**404**・5xx（`empty_repo: false` のとき。§1.4） | E-1005 `github.branchFetchFailed`              |
| レート制限（リポ情報の段階）         | 403＋`X-RateLimit-Remaining: 0`、または 429                    | **429 のみ**（GitLab の 403 は権限。制限ヘッダはブラウザから読めない）                      | E-1001 `github.rateLimited`                    |
| レート制限（ブランチの段階）         | 同上                                                           | 429 のみ                                                                                    | E-1003 `github.rateLimited`                    |
| 通信例外（応答なし・タイムアウト）   | fetch が throw                                                 | 同じ                                                                                        | E-1017 `github.networkError`                   |
| 設定不正（トークン未設定・URL 不正） | `validateGitHubSettings`                                       | 同期先ごとの検査（§3.2。未認識の URL もここ）                                               | E-1018（キーは検査の結果）                     |
| 想定外の形                           | —                                                              | 同じ                                                                                        | E-5003 `toast.pushAbortedCheckFailed`          |

- **429 の扱い**: 今の `parseRateLimitResponse` は 429 を常に制限とみなし、リセット時刻のヘッダが無ければ「約 60 秒」にする。GitLab ではリセットのヘッダ（`RateLimit-Reset`）が読めないので、いつもこの「約 60 秒」の経路になる。関数は変えずに共用できる（GitHub の 403＋残量 0 の判定は、GitLab では制限ヘッダが読めず常に偽になるので、GitLab の 403 は権限エラーとして E-1002/E-1005 に落ちる。意図どおり）。
- **i18n キーと文言は変えない**（`github.*` のまま。§3.4 の差し込みで GitLab のときだけ同期先名が変わる）。`describeStaleCheckFailure` が呼ぶ `validateGitHubSettings` は、同期先ごとの検査（`validateSyncSettings`）に置き換える。GitHub のときの戻り値は今と同じ（parity テストが無変更で緑）。
- **テスト**: `stale-check-failure.parity.test.ts` と同じ表を GitLab 形式の応答で流すテストを足す（PR 8）。コードとキーが表のとおりであることを固定する。

### 1.4 空リポジトリ・空 tree

- **空リポの判定**: GitLab は `GET /projects/:id` の `empty_repo` で決める（Push も Pull も最初にこの応答を読むので、リクエストは増えない）。`empty_repo: false` なのにブランチが 404 なら、空とは見なさず失敗（E-1005）にする。GitHub は 404/409 を空とみなすが、GitLab でブランチ名の誤りや権限不足を空扱いにすると、Pull が「空の成功」を返して手元が消えうるので、確かな方だけを使う。GitHub 側は変えない。
- **空リポへの最初の Push**: GitHub は `.gitkeep` だけの初期コミット → 本体のコミットの 2 つを作る。GitLab は `start_sha` も `force` も付けずに `branch`＝`default_branch ?? 'main'` へ 1 コミットで、**ルートの `.gitkeep` を含めた**全ファイルを `create` する。できあがるファイルの集合は GitHub と同じ（契約テストで両方の最終ファイル一覧を比べられる）。空リポへの最初のコミットは**作れる**（確認済み C2。`start_sha`・`force` なしで 201、`parent_ids: []`、`.gitkeep` は `content` 省略で空ファイルになる）。空リポの `default_branch` は `"main"`、`GET /repository/branches/main` は 404、ブランチ一覧は 200 `[]`（C16）。`main` 以外のブランチ名で最初のコミットを作ると**既定ブランチがそのブランチに変わり、自動で保護される**ので、必ず `default_branch` の値を使う。作れなかった場合の案は不要になったが、念のため残す: 作れなかった場合は、空リポを検知した時点で「README 付きで作り直すか、何かファイルを 1 つ置いてください」と出す（初回だけの体感差）。
- **T38（#369）との関係で、空の判定の誤りは前より重くなった**: 一度も同期していない端末（`lastKnownCommitSha` が null）は、リモートが空（`empty_repository` → `up_to_date`）なら**比較せずに最初の Push が通る**。中身があれば `stale` で Pull が先になる。したがって GitLab で「中身のあるリモートを空と誤判定する」と、初めての端末がリモートを手元の内容で置き換えてしまう。上の「`empty_repo: true` のときだけ空、ブランチ 404 だけでは空にしない」はこのための規則で、緩めない。逆向きの誤り（空なのに中身ありと判定）は、Pull して空を取り込むだけで害は無い。
- **全ファイルを削除したあとの空 tree**: GitHub は空 tree SHA（`4b825dc…`）で判定している。GitLab は SHA を返さないので、**ルート（`path` なし）を `ref=<コミット SHA>` で読み、200 で 0 件のときだけ空**とする。404 は空と推論せず失敗にする（#326・#332 の「読めないのに空扱い」で手元が消える事故を GitLab で再現させない）。空 tree のコミットは作れ（C3、201）、**ルートのツリーは `ref` がコミット SHA でもブランチ名でも、通常・`recursive=true`・keyset のどれでも 200 `[]` だった（確認済み C3、2026-12-11）**。想定どおり。注意: 存在しない `path` を指定したツリーは 404（`404 invalid revision or path Not Found`）、存在しない `ref` も 404（`404 Tree Not Found`）なので、空の判定は必ず **`path` なしのルート**で行う。

### 1.5 ツリーのページ分割

- 必ず `per_page=100`・`pagination=keyset`・`recursive=true`・`ref=<コミット SHA>` で読み、`Link` の `rel="next"` が無くなるまで追う（`Link` は読めることを実測済み）。ブランチ名でなく SHA を指定するので、読んでいる途中に他端末が Push してもページ間で中身がずれない。
- 1 ページでも失敗したら全体を失敗にする（今の「全部読めたときだけ成功」と同じ規律）。
- ページ数の上限は 1,000（10 万エントリ）。超えたら `truncated` と同じ扱い（GitHub の tree API の上限 10 万件と揃える）。
- Push で読むのはルートから全件（`path=.agasteer` に絞ると、`.agasteer` が無いときの 404 を「無い」と「失敗」で見分ける必要が出るため、絞らない）。

### 1.6 Pull・スナップショットの本文取得とレート制限

GitLab.com の Free は**認証済みで 1 分 100 回**。今の Pull は「変わった葉の数だけ」本文を取る（並列 10）。初めての端末で 300 ノートを Pull すると 300 回を超え、GitHub（1 時間 5,000 回）では起きない 429 が出る。競合の比較（スナップショット）も 2 コミット分の本文を全部読む。体感差を出さないため、次のようにする。

1. **まとめ取り（アーカイブ）**: 取る本文が 30 件を超えたら、`GET /repository/archive.zip?sha=<コミット SHA>&path=.agasteer/notes`（アーカイブは `path=.agasteer/archive`）を 1 回取り、jszip（既存の依存）で展開する。展開した各ファイルの Git blob SHA を `calculateGitBlobSha` で計算し、tree の `id` と一致したものだけを使う。一致しないもの（`.gitattributes` の export 加工など）と、アーカイブ自体の失敗（GitLab.com は 1 分 5 回）は、1 件ずつの raw blob 取得に落とす。段階ロード（`onStructure`→`onLeaf`→`onPriorityComplete`）の呼び出し順は変えず、展開後に優先順で順に呼ぶ。
2. **30 件以下**は今と同じく 1 件ずつ（`blobs/:sha/raw`、並列 10）。普段の Pull（数件の変更）はこちらで、GitHub と同じ見え方になる。
3. **429 を受けたら 1 回だけ待つ**: 待ち時間のヘッダ（`Retry-After`）はブラウザから読めない（実測）。GitLab の 1 分の枠に合わせて 60 秒待ち、残りを 1 回だけ取り直す（進捗表示はそのまま）。2 回目の 429 は、GitHub と同じレート制限のエラー（リセットまで約 1 分）にする。GitHub 側には待ちを入れない。
4. 30 件・60 秒は定数にし、契約テスト（T77 の観測と同じ枠組み）で実測して見直す。
   - **「Free は 1 分 100 回」は、まだドキュメントの値**で、実際の上限は付録 A の C5（必須）で数える。
   - **429 に CORS のヘッダが付かない場合**: 429 を GitLab の前段（CDN・WAF）が返すと、`Access-Control-Allow-Origin` が付かず、ブラウザでは応答が読めずに `fetch` が `TypeError` になる。これは今の分類では通信例外（E-1017）で、レート制限と区別できない。**確認済み（C5）: 429 の応答に `Access-Control-Allow-Origin: *` が付く**ので、この分岐は不要（以下は付かなかった場合の案で、採らない）。**付かなければ**: GitLab のときだけ、本文のまとめ取り・スナップショットの途中（直前の 1 分に 30 回以上リクエストを出している最中）に `TypeError` が出たら、レート制限の可能性があるとみなして上の 3 と同じく 60 秒待って 1 回だけ取り直す。2 回目も `TypeError` なら今と同じ通信エラー（E-1017）。stale 判定・Push の単発のリクエストでは待たない（そこで出る `TypeError` は回線の問題の方が多く、60 秒待たせると体感が悪い）。付けば 3 のとおりで足りる。
5. **T27（#368）で比較の回数が増えた**: pull-dirty・startup-dirty で「Pull で上書き」を選ぶと、ダイアログを出す前の比較に加えて、選んだ時点のリモートで比較をやり直す（`overwriteConflictingOnly`、最大 `MERGE_MAX_AUTO_ATTEMPTS` 回）。比較のたびに基準とリモートの 2 コミット分のスナップショットを読むので、GitLab では 1 分 100 回の枠を早く使う。ただし比較は、手元の本文の blob SHA を先に `contentCache` に入れてから読む（`analyze` の中）ので、実際に取りに行くのは**手元と違う本文だけ**で、2 回目の比較も同じ件数にとどまる。上の 1〜3 はスナップショットにもそのまま効く（30 件を超えればアーカイブ、429 は 1 回だけ 60 秒待つ）。GitHub の通信は変えない（比較の間でキャッシュを共有する最適化はしない。ゴールデンが変わるため）。
6. **T38（#369）の空の基準**は通信しない（`emptyWorldData()`）。GitLab でも同じ。

### 1.7 等価にならない 3 点（推奨案の具体化）

#### E-1 メディア履歴の畳み込み（#250）

- **GitLab では無効化する**。`collapseHistory` は `'unsupported'` を返し、呼び出し側（`uploadPendingItem`・削除）は今の `'failed'`（履歴が残るだけ）と同じ扱いで先へ進む。アップロード・削除・一覧・表示はそのまま動く。
- **理由**: 親なしコミットを作る API も、ブランチを任意のコミットへ付け替える API も無い。`force`＋`start_sha` は親を必ず持つ。初期コミット（README）を `start_sha` にして全メディアを `create` し直せば「2 コミットだけ」にはできるが、**変更のたびに全メディアを送り直す**ことになり、容量の節約より通信と時間のほうが大きい。採らない。
- **容量を抑える代替**: 新しい手段は足さない。今ある画像の自動最適化（既定 ON）と、内容アドレスのファイル名による重複排除がそのまま効く。GitLab の housekeeping（`prune`）は到達できないオブジェクトしか消さないので、履歴にあるファイルは減らない。
- **画面の説明**: 設定のメディア項目（画像最適化のトグルの下）に、同期先が GitLab のときだけ 1 行の文を出す。容量は `GET /projects/:id?statistics=true` の `statistics.repository_size` を設定画面を開いたときに 1 回だけ読む（取れなければ数字なしの文にする。統計は遅れて更新されるので「目安」と書く）。
  - ja: 「GitLab ではメディアの履歴を整理できないため、削除したメディアも容量に残ります（現在の目安: {size}）。」
  - en: "GitLab keeps deleted media in the repository history, so deleting media does not free space (current size, approx.: {size})."

#### E-2 メディア URL の形式

- **GitHub の形式は 1 文字も変えない**（`https://raw.githubusercontent.com/{owner}/{repo}-media/main/{file}`、正規表現・スキャンも今のまま）。
- **GitLab の形式**: GitLab の Web の raw URL と同じ形にする。`https://gitlab.com/{namespace…}/{project}-media/-/raw/main/{file}`
  - 理由: 独自スキーム（`agasteer-media:`）は、ノートの Markdown を GitLab の Web 画面や他のビューアで見たときに画像として扱われない。Web の raw URL の形なら、GitLab にログイン中のブラウザで開けば表示できる見込みがある（未確認、C21。表示できなくても、private の GitHub と同じ条件）。
  - `/-/raw/` が「プロジェクトのパス」と「ブランチ以降」の区切りになるので、サブグループ（複数階層）でも一意に解析できる。
  - ブランチのセグメントは GitHub と同じく `main` 固定で、取得には使わない（#264 の契約をそのまま持ち込む。取得は既定ブランチ追従）。
- **判別と共存**: URL のホストで決める。`raw.githubusercontent.com` → GitHub、`gitlab.com` → GitLab。それ以外は今と同じく「メディアではない」。解析した URL は、**そのプロバイダのトークンが設定されているときだけ**認証付きで取りに行く（トークンを別のホストへ送らない）。設定はプロバイダごとにトークンを持つ（§3.2）ので、GitHub から GitLab へ移ったあとも、ノート内に残った GitHub の URL は GitHub のトークンで表示できる。トークンが無ければ今の「未設定」と同じ表示。
- **厳格な正規表現**（GitLab 版）: `^https://gitlab\.com/((?:SEG/)+SEG-media)/-/raw/main/(FILE)$`。`SEG` は GitLab のパスの文字 `[A-Za-z0-9_.-]+`（`.` だけのセグメントは拒否）、`FILE` は今と同じ。スキャン用（孤児検出・ZIP の書き出しと取り込み）は GitHub と GitLab の 2 つのパターンを両方かける。
- **取得**: Web の raw URL は叩かない（Cookie 前提で CORS も通らない見込み）。`GET /projects/:id/repository/files/:file/raw?ref=<既定ブランチ>` に読み替える（GitHub が raw URL を Contents API に読み替えているのと同じ）。MIME は今と同じく拡張子から決める（応答の `Content-Type` は使わない。実測で raw は `text/plain` が返る）。
- **メディアリポの名前**: `{notes のパス}-media`（同じ namespace）。作成は `POST /projects`（`name`・`path`・`namespace_id`＝ノートのプロジェクトの `namespace.id`・`visibility: private`・`initialize_with_readme: true`）。作成が失敗したら、ステータスによらず `GET /projects/:id` で存在を確かめ、あれば成功扱い（今の「422＝並行作成なので成功」の代わり）。

#### E-3 tree POST の 422 再送と ref の force 付け替え

- **再送しない**（kako-jun の既定案どおり）。GitLab の Push は 1 リクエストで、失敗したら今と同じ失敗の表示になり、次の手動 Push か自動 Push の周期でやり直される。
- **安全性**: 失敗の応答が返った場合、ブランチは動いていないか（拒否）、動いていても中身は自分の目標の tree（`start_sha`＋`force` なので、成功したなら必ず「H0＋自分の差分」）。応答が届かなかった（タイムアウト・回線断）場合と、**コミットは適用済みなのにエラーの応答が返った場合（502・504 など、前段のプロキシがタイムアウトしたとき）**は、どちらも GitHub の「PATCH の応答が途切れた」場合と同じ状態になる。手元は失敗として dirty のまま残り、次の stale 判定でリモートの先端（自分のコミット）が手元の基準（H0）と違うので `stale-dirty` → ハング復旧（R6）→ 比較でリモートと手元が同じ内容なので自動で解決（test-matrix の決定表 C05・C06）。5xx の応答のときも、失敗として扱う点は同じなので同じ経路に乗る（5xx を「失敗が確定した」と扱って別の処理をしない）。どれも GitHub と同じ経路・同じ見え方で、データは失われない。
- **体感**: GitHub で 422 が 1 回だけ出て再送で通るケース（原因未確定、#326）は、GitLab では「1 回失敗して次の周期で通る」になる。GitLab で同じ種類の一時的な失敗が起きるかはわからないので、失敗の応答本文の先頭を診断ログ（新しい種別 `commit-failed`）に残す。もし頻発するなら、`start_sha`＋`force` は同じ内容で送り直しても結果の tree が同じになる（冪等）ので、GitHub と同じ「1 回だけ再送」を後から安全に足せる。
- **ref の force 付け替え**: Push では 1.2 の `start_sha`＋`force` で同じ結果を得る。メディアの畳み込みは E-1 のとおり行わない。

### 1.8 ref 検証（#316 系）・stale 診断

- ref 検証: Push 成功後、`GET /repository/branches/:b` の `commit.id` と、POST の応答の `id` を比べて `ref-verify` に記録する（記録専用、Push の成否に影響しない。今の `recordRefVerification` を `SyncRemote.verifyHead` 経由にする）。
- stale 診断: `GET /repository/commits/:sha` の `parent_ids[0]` と `committed_date` を、今の `parents[0].sha`・`committer.date` と同じ欄に入れる。
- 書いた直後に古い値が返るか（#316 の GitLab 版）は、契約テスト T77 で両方を同じ回数読んで比べる（失敗にはしない、観測だけ）。

### 1.9 認証・指定・保存キー

- **トークン**: Personal access token。**細粒度のトークンを案内する（実測で動作確認済み。必要な権限は次の「トークンの権限」）**。従来型のスコープ `api` で足りるかは未確認（`read_api` では書けない。`write_repository` は API に使えない）。ヘッダは `PRIVATE-TOKEN`（preflight の許可を実測済み）。URL には載せない。Project/Group access token も同じヘッダで動くが、GitLab.com では Premium 以上なので案内は Personal access token にする。
- **期限**: 最長 1 年（既定）。接続テストのときに `GET /personal_access_tokens/self`（細粒度では `Personal Access Token: Read`＝user の `read_personal_access_token` が要る）で期限を読んで表示する。**応答の形（C9・最小権限のトークンで 2026-12-11 に確認済み）**: `expires_at`（文字列。`YYYY-MM-DD`。期限なしのトークンでは無いかもしれない＝無ければ表示しない）、`active`・`revoked`（真偽）、`granular`（真偽）、`scopes`（文字列の配列。細粒度は `["granular"]` だけで、`api` は出ない）、`granular_scopes`（配列。各要素は `access`・`permissions`（文字列の配列）・`project_id`・`group_id`）、`created_at`・`last_used_at`（文字列）、`id`・`user_id`（数値）、`name`・`description`（文字列）、`last_used_ips`（配列）。したがって「`api` が無い」の判定は細粒度では使えず、権限の過不足は 403 の `error_description`（下）で知る。読めなければ（403）表示しないだけ。
- **トークンの権限（実測。最小権限のトークンで C3・C6・C7・C15・C17・C19・書き込みを確認済み）**: 細粒度の Personal access token で、対象を同期先のプロジェクト 1 つ（`selected_memberships`）に絞り、次を付ければ足りる。
  - プロジェクト: **Commit: Create**（`create_commit`。書き込み。main への直接コミット）、**Commit: Read**（`read_commit`）、**Project: Read**（`read_project`。接続テスト・`empty_repo`・`default_branch`・`repository_object_format`）、**Branch: Read**（`read_branch`。ブランチ先端の読み取り）、**Repository: Read**（`read_repository`。ツリー・ファイル・blob・アーカイブ）。
  - ユーザー: **Personal Access Token: Read**（`read_personal_access_token`。期限の表示用。無くても動く＝期限が出ないだけ）。
  - **Branch: Create・Branch: Delete は要らない**（Agasteer は既存のブランチ `main` へ書くだけ。`POST /repository/commits` は `branch=main` の直接コミットで 201）。**User: Read も要らない**（接続テストに `GET /user` を使わない）。
  - 権限が足りないとき、403 の本文は `{"error":"insufficient_granular_scope","error_description":"Access denied: This operation requires a fine-grained personal access token with the following project permissions: [Branch: Create]."}`。user 権限の場合は `…following user permissions: [User: Read].`。**必要な権限名は `error_description` の `[` `]` の中に入る**ので、「トークンの権限が足りません（必要: …）」と、その名前をそのまま出す。
  - 注意（実測）: `POST /repository/commits` に新しい `branch` と `start_branch` を付けると、**`Branch: Create` が無くても 201 でブランチが作られる**（権限は Commit: Create だけで通る）。逆に `Branch: Delete` が無いと、そのブランチは API から消せない（403 `[Branch: Delete]`）。アプリは新しいブランチを作らないので影響しないが、ブランチを作るコードを足す時は、権限の外から作れてしまう点に注意する。
- **保存**: トークンは今の GitHub トークンと同じ所（`localStorage` の `settings`）に同じ扱いで置く。安全度を変えない。
- **ホスト**: v1 は gitlab.com だけ。同期先は入力した URL のホストで決める（§3.1）ので、それ以外のホストの URL は「対応していない同期先」として扱う。セルフホストは、インスタンスごとに CORS・版・レート制限が違い、体感を保証できないため。ただし保存キー・URL の判定・設定の形はホストを含めて作り、後から足すときに移行を要らなくする（§3.1 の「将来の自己ホスト型」）。
- **プロジェクトの指定**: URL `https://gitlab.com/namespace/…/project`（2 階層以上。サブグループ可）で入れる。パスの各セグメントは `[A-Za-z0-9_.-]+`。API では `namespace/…/project` 全体を `encodeURIComponent` して `:id` に入れる（`/`→`%2F`）。数値 ID は受け付けない（URL の判定と保存キーに使えないため）。
- **ブランチ名**: GitHub と同じく、プロジェクトの `default_branch`（無ければ `main`）。ブランチ名も URL に入れるときはエンコードする。
- **ローカル保存のキー**（パリティ表 行 51）: **GitHub は今のキーを 1 文字も変えない**。今のキーは `settings.repoName`（`owner/repo`）そのもので、`byRepo` の添え字と IndexedDB 名（`agasteer/db/owner__repo`）に使われている。設定の値を URL に変えても（§3.6）、キーは URL から取り出した `owner/repo` を**入力された大文字小文字のまま**使う（GitHub は大文字小文字を区別せず同期できるので、旧値の表記のままデータが置かれている。実測済み）。GitLab は `gitlab.com~group~sub~project`（ホスト＋`/` を `~` に置換）。`~` は GitHub にも GitLab のパスにも使えない文字なので、GitHub のキーとも、GitLab の別のプロジェクトとも衝突しない。
- **キーを読む所は 1 か所に**: 今は `currentRepoKey()`（`data/storage.ts`）が `settings.repoName` の生の値をキャッシュしてキーにしている。値が URL になるとキーが変わり、**手元のノート・未 Push の変更・`lastKnownCommitSha`（T38 で「一度も同期していない」扱いになる）が見えなくなる**。`currentRepoKey()`・`getPerRepoState`・IndexedDB 名・`archive-cache`・`conflict-merge` のキーは、すべて `getSyncTarget(settings).key` から取る。認識できない値（§3.6 の表で「変換しない」もの）のキーは、今と同じく生の値にする（今の手元のデータに届くように）。「変換の前後で `currentRepoKey()`・IndexedDB 名・`byRepo` の添え字が同じ」ことを単体テストで固定する。生の値を使っている箇所の全件と再発防止は §2.3。

### 1.10 パリティ表 全 54 行の採用方式

「体感差」: なし＝利用者から見て同じ／説明＝画面か文書で説明する差がある／内部＝利用者には見えない違い。

| #   | 機能                             | GitLab での採用方式                                                                                              | 理由                                                                        | 体感差                                |
| --- | -------------------------------- | ---------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- | ------------------------------------- |
| 1   | トークンの種類                   | Personal access token を案内（他の種類も同じヘッダで動く）                                                       | Free で作れるのは PAT だけ                                                  | 説明（ガイド）                        |
| 2   | スコープ                         | `api` 必須。接続テストで不足を表示                                                                               | 書き込める最小スコープが `api`                                              | 説明（全プロジェクトに及ぶ）          |
| 3   | CORS                             | ブラウザから直接（実測で許可）                                                                                   | サーバーなしの前提が保てる                                                  | なし                                  |
| 4   | 認証ヘッダー                     | `PRIVATE-TOKEN`                                                                                                  | preflight の許可を実測済み。Bearer は未実測                                 | なし                                  |
| 5   | 期限                             | 接続テストで期限日を表示。401 の文言に期限切れの可能性                                                           | 最長 1 年で必ず切れる                                                       | 説明                                  |
| 6   | ホスト                           | 入力した URL のホストで決める。v1 で認識するのは github.com と gitlab.com。データはホストを含めて設計            | セルフホストの体感を保証できない                                            | 説明（対応範囲）                      |
| 7   | 指定形式                         | URL（`https://gitlab.com/namespace/…/project`）。API では `namespace/…/project` 全体をエンコード                 | サブグループ対応                                                            | 説明（入力例）                        |
| 8   | 接続テスト                       | `GET /user` → `GET /projects/:id`。404 は「見つからないか、権限がありません」                                    | GitLab は権限なしを 404 で隠す                                              | 文言のみ                              |
| 9   | 既定ブランチ                     | `default_branch ?? 'main'`                                                                                       | GitHub と同じ規則                                                           | なし                                  |
| 10  | ブランチ名                       | Push と Pull で同じ値                                                                                            | 今と同じ                                                                    | なし                                  |
| 11  | リポ作成（メディア）             | `POST /projects`（ノートと同じ namespace、private、README 付き）。失敗時は存在を再確認                           | 「同名あり」のステータスに依存しない                                        | なし                                  |
| 12  | HEAD                             | `branches/:b` の `commit.id`                                                                                     | 対応する API                                                                | なし                                  |
| 13  | commit → tree                    | 不要化。ツリーを `ref=<コミット SHA>` で直接読む                                                                 | 実測で SHA を ref に取れる                                                  | なし                                  |
| 14  | 空 tree                          | ルートを SHA 指定で読み、200 で 0 件のときだけ空                                                                 | 読めないものを空と推論しない                                                | なし（C3 は 200 `[]` で確認済み） |
| 15  | ツリー全件                       | keyset・100 件ずつ最後まで。失敗は全体失敗、10 万件で打ち切り扱い                                                | 完全性の規律を保つ                                                          | なし（大きいと少し遅い）              |
| 16  | エントリの形                     | `id` を `blobSha` に正規化                                                                                       | 上の層を共通にする                                                          | 内部                                  |
| 17  | blob SHA                         | 同じ算法（SHA-1）。SHA-256 形式のリポは非対応                                                                    | Git の定義どおり                                                            | なし                                  |
| 18  | blob 取得                        | `blobs/:sha/raw` のみ（JSON 版は使わない）                                                                       | JSON 版は UTF-8 に変換され SHA 照合が壊れる                                 | なし                                  |
| 19  | 本文取得（Pull）                 | 30 件以下は raw blob、超えたらアーカイブ（1.6）                                                                  | レート制限 1 分 100 回                                                      | なし                                  |
| 20  | 単一ファイルの確認               | `HEAD files/:path?ref=` の `X-Gitlab-Blob-Id`                                                                    | 本文なしで軽い。ヘッダは読める（実測）                                      | なし                                  |
| 21  | pushCount                        | tree の metadata.json の `id` を raw blob で                                                                     | 同じコミットから読む規律                                                    | なし                                  |
| 22  | 空リポ判定                       | `empty_repo` で決める。ブランチ 404 だけでは空としない                                                           | 誤判定で手元が消えるのを防ぐ                                                | なし                                  |
| 23  | キャッシュ回避                   | `cache: 'no-store'` を維持。`?t=` は付けない（SHA 固定の取得なので不要）                                         | 安全側                                                                      | なし                                  |
| 24  | スナップショット                 | SHA 指定のツリー＋raw blob／アーカイブ。`notFound` はツリー 404 かつコミット 404                                 | 3 方向マージの入力を同じ形に                                                | なし                                  |
| 25  | Push 全体                        | Commits API 1 回（`start_sha`＝H0、`force: true`、差分の actions）                                               | GitHub と同じ結果（1.2）                                                    | なし（要実機 C1）                     |
| 26  | 差分送信                         | 変わらないファイルは送らない                                                                                     | SHA 再利用と同じ                                                            | なし                                  |
| 27  | 削除・リネーム                   | 2 つの接頭辞の範囲で delete＋create。送る前に検算                                                                | 取りこぼしでゴミが残らない                                                  | なし                                  |
| 28  | `.gitkeep`                       | `create`（content なし）                                                                                         | 空ファイル                                                                  | なし                                  |
| 29  | 親指定・force                    | `start_sha`＋`force`（後着が勝つ。GitHub と同じ）                                                                | 決定①                                                                       | なし                                  |
| 30  | 進捗 5 段階                      | 5・4 は今と同じ時点、3 は POST の直前、2 と 1 は応答受信後に続けて通知                                           | 表示の段数を変えない                                                        | なし                                  |
| 31  | 422 再送                         | 再送しない（E-3）                                                                                                | commit 作成はブランチを動かす                                               | ほぼなし（E-3）                       |
| 32  | 空リポの初期化                   | 1 コミットでルートの `.gitkeep` ごと作る                                                                         | 最終のファイル集合を GitHub と揃える                                        | なし（要実機 C2）                     |
| 33  | 作者                             | 指定しない                                                                                                       | GitHub 専用ドメインを持ち込まない                                           | 内部（履歴の表示だけ）                |
| 34  | 旧 `saveToGitHub`                | GitLab では実装しない                                                                                            | 本線で使っていない                                                          | なし                                  |
| 35  | Base64                           | 全 action で `encoding: base64`、取得は raw                                                                      | 改行・文字コードを変えない                                                  | なし                                  |
| 36  | パスのエンコード                 | URL に入る値（プロジェクト・ブランチ・ファイル）はプロバイダの中で一元的にエンコード。actions の JSON はそのまま | 呼び出し側に漏らさない                                                      | なし                                  |
| 37  | サイズ上限                       | 今の上限（メディア 100MB）のまま。20MB 超は直列のアップロード列で自然に間隔が空く                                | GitLab の 300MB 以内                                                        | 大きな添付が続くと待つ                |
| 38  | メディアのアップロード           | Commits API の `create` 1 件（応答にコミット ID がある）。失敗時は HEAD で存在確認し、あれば成功                 | Files API は応答にコミット SHA が無い。「同名あり」のステータスに依存しない | なし                                  |
| 39  | メディアの削除                   | Commits API の `delete`                                                                                          | アップロードと揃える                                                        | なし                                  |
| 40  | メディア一覧                     | 非 recursive のツリーを keyset で最後まで                                                                        | 20 件で黙って切れるのを防ぐ                                                 | なし                                  |
| 41  | メディアの表示                   | `files/:file/raw?ref=<既定ブランチ>`。MIME は拡張子から                                                          | 既定ブランチ追従（#264 と同じ）                                             | なし                                  |
| 42  | メディア URL                     | `https://gitlab.com/{ns…}/{project}-media/-/raw/main/{file}`（E-2）                                              | GitHub の形式を壊さず共存                                                   | 内部                                  |
| 43  | 履歴の畳み込み                   | 無効化＋設定画面で説明と容量（E-1）                                                                              | API が無い                                                                  | **説明**                              |
| 44  | 保護ブランチ                     | force が止められるかを最初に実機確認。止められたら §6 の質問 1                                                   | ドキュメントに無い                                                          | 結果次第                              |
| 45  | レート制限の判定                 | 429 のみ。待ち時間はヘッダが読めないので 60 秒                                                                   | `Retry-After` が expose されていない（実測）                                | なし                                  |
| 46  | レート制限の大きさ               | アーカイブでまとめ取り＋429 で 1 回 60 秒待つ（1.6）                                                             | Free は 1 分 100 回                                                         | 大量の初回 Pull で少し待つ            |
| 47  | ref 検証                         | POST 応答の `id` と branches の `commit.id`                                                                      | 記録専用                                                                    | なし                                  |
| 48  | stale 診断                       | `parent_ids[0]`・`committed_date`                                                                                | 読み替えだけ                                                                | なし                                  |
| 49  | 競合検知                         | SHA の比較（変更なし）                                                                                           | ホスト非依存                                                                | なし                                  |
| 50  | ステータスの分類                 | プロバイダ内で正規化し、同じ段階に同じ E コード（1.3）                                                           | 409/422 の意味は GitHub 固有                                                | なし                                  |
| 51  | ローカル保存のキー               | GitHub は今のまま（URL にしても `owner/repo`）、GitLab は `gitlab.com~…`（1.9）                                  | 衝突なし・既存利用者の移行なし                                              | なし                                  |
| 52  | ページ分割の既定                 | 一覧系は必ず `per_page=100` と keyset／次ページ追従                                                              | 黙って切れるのを防ぐ                                                        | なし                                  |
| 53  | 設定画面のリポジトリを開くリンク | 入力された URL をそのまま開く（§3.3 の 5）                                                                       | URL で持つので組み立て不要                                                  | なし                                  |
| 54  | Push のハング復旧（応答途切れ）  | 今の可視化復帰時の処理と `tryRescueStalePush` をそのまま使う。GitLab の応答途切れ・5xx も同じ経路（E-3）         | 経路はプロバイダ非依存（SHA の比較だけ）                                    | なし                                  |

### 1.11 表に無かった項目（今回の確認で追加。パリティ表の行番号と区別するため `D-` を付ける）

| #    | 項目                                                                  | 決定                                                                                                                                                                                                             |
| ---- | --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D-53 | アーカイブ（zip）でのまとめ取り                                       | 1.6 のとおり。展開後に blob SHA を照合し、合わないものは raw blob で取り直す                                                                                                                                     |
| D-54 | 「設定済みか」の判定が `token && repoName` で 23 ファイルに散っている | `getSyncTarget(settings)`（下の §3.2）1 か所に集める。GitHub では今と同じ真偽を返す                                                                                                                              |
| D-55 | Push/Pull ボタンの Octocat                                            | GitHub と認識したとき・認識前は今のまま。GitLab と認識したときは §3.5（暫定で tanuki、#370）                                                                                                                     |
| D-56 | 診断ログとバグレポート                                                | 各記録に `provider`（`github`/`gitlab`）を足す。トークン・プロジェクトの中身は今と同じく載せない。スキーマの docs（`docs-schema-sync.test.ts` が守る）も同じ PR で更新                                           |
| D-57 | `..` という名前のノート                                               | GitLab はパスに `..` を含むと失敗する（ドキュメント）。GitHub でも同じ名前で何が起きるかを C10 で確かめ、同じなら今のまま（同じ失敗）。GitHub が通るなら、GitLab だけ失敗する差として記録し対処を別 Issue にする |

---

## 2. 競合解決・アーカイブ・メディアの層がプロバイダ非依存であることの確認

### 2.1 変える箇所（挙動が変わらない根拠つき）

| 箇所                                                                                                     | 変更                                                                                                                                                                                                                      | GitHub の挙動が変わらない根拠                                                            |
| -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `api/github/snapshot.ts`（commit→tree→blob）                                                             | `SyncRemote.readTree`／`readBlobRaw` を使う                                                                                                                                                                               | GitHub 版の高水準操作が同じリクエストを同じ順に出すことを通信ゴールデンで確認            |
| `api/github/pull-base.ts`（空 tree・truncated）                                                          | 判定をプロバイダの中へ移す。上の層は `empty`／`truncated`／成功だけを見る                                                                                                                                                 | 同上。空 tree SHA の判定は GitHub 版の中にそのまま残る                                   |
| `api/github.ts` の `pushAllWithTreeAPI`                                                                  | 読み取り 1〜5 と差分計算は共通、最後を `SyncRemote.commitTree` に                                                                                                                                                         | GitHub 版の `commitTree` は今の tree POST（422 再送つき）→ commit → PATCH をそのまま実行 |
| `diagnostics/ref-verify.ts`・`stale-extras.ts`                                                           | `ref-verify.ts` は `new GitHubProvider` を直接作っているのをやめ、`SyncRemote.verifyHead` 経由にする。`stale-extras.ts` は既に `createHostingProvider` 経由なので、呼び出しを `SyncRemote.getCommitInfo` に置き換えるだけ | 同じ URL・同じ記録項目                                                                   |
| `api/github/rate-limit.ts`                                                                               | プロバイダごとの判定に分ける（GitHub は今の関数をそのまま使う）                                                                                                                                                           | 関数本体は不変                                                                           |
| `media.ts`・`media-library.ts`・`media/history.ts`・`media/naming.ts`                                    | プロバイダごとの操作に分ける。URL の解析は「ホストで振り分け→各形式の正規表現」                                                                                                                                           | GitHub の正規表現・ファイル名・URL は不変（`naming.test.ts` は無変更で緑）               |
| `settings.repoName` を生のまま使う全箇所（キー・API のパス・切替の判定。一覧は §2.3）                    | キーは `getSyncTarget(settings).key`、API のパスは `getSyncTarget(settings).repoName` から取る                                                                                                                            | GitHub の `key`・`repoName` は今の `settings.repoName` と同じ文字列（単体テストで固定）  |
| 「設定済みか」を見る 23 ファイル（`pane-navigation`・`core-state`・`move`・`git-pull`・`git-push` ほか） | `isSyncConfigured(settings)` に置き換え                                                                                                                                                                                   | GitHub では `!!(token && repoName)` と同じ（単体テスト）                                 |
| `actions/stale-check-failure.ts`（T37 で追加）                                                           | `validateGitHubSettings` を `validateSyncSettings` に（§1.3.1）                                                                                                                                                           | GitHub のときの戻り値は同じ。`stale-check-failure.parity.test.ts` が無変更で緑           |
| `api/github.ts` の `fetchRemoteHeadSha`（T37 で `httpStatus`・`stage`・`rateLimitInfo` を追加）          | `SyncRemote.getHead` の結果から同じ形を作る                                                                                                                                                                               | GitHub 版は今の関数そのもの（`github-status.characterization.test.ts` が無変更で緑）     |

**変えない箇所**: `sync.ts` の `checkStaleStatus`（T38 の「SHA が null でリモートに中身があれば stale」を含む）、`actions/conflict-merge.ts` の比較と反映（T38 の空の基準 `emptyWorldData`、T27 の `preferRemote`、T13 の並びの dirty 検出を含む）、`sync/three-way-merge.ts`（T13 の手元優先の並び、T27 の `mergeWorldPreferRemote`）、`actions/conflict-resolve.ts`（T27 の `overwriteConflictingOnly`、T37・T38 の `disablePush`）、`actions/conflict-dialog.ts`（T38 の `modal.neverSynced`）、`git-push.ts` の check_failed 中止（T37）、`resolveConflict` の全経路（R1〜R8）、アーカイブの状態遷移（test-matrix §7）、Push 時のアーカイブ自動読み込み、メディアの pending キュー・直列化・LRU。これらは「コミット SHA」「ファイルの集合」「ステータスの意味」だけを扱っていて、正規化後の形を受け取れば GitHub 固有の情報に触れない。

**4 件の修正後の挙動と GitLab の方式が矛盾しないかの確認（main `5173cb6` のコードで確認）**

| 修正                                       | 依存しているリモートの情報                                                      | GitLab の方式で同じになるか                                                                                                                                                             |
| ------------------------------------------ | ------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| T37 手動 Push の check_failed 中止         | `fetchRemoteHeadSha` の失敗の種類・HTTP ステータス・段階・レート制限            | §1.3.1 の表で同じコード・キーにする。GitLab の Push は 1 リクエストで force するので、判定不能のまま送らない規律は GitHub 以上に大事（送れば後着が勝つ）                                |
| T38 未同期は Push させず Pull が先         | 「リモートが空か」の判定（`empty_repository`）と HEAD の SHA                    | §1.4 の `empty_repo` 規則で同じ。空の誤判定は初回 Push での置き換えにつながるので、ブランチ 404 を空とみなさない                                                                        |
| T27「Pull で上書き」は衝突範囲だけ         | 2 コミット分のスナップショット（`fetchCommitSnapshot`）を、選んだ時点でもう一度 | スナップショットは §1.6 の読み方で同じ形（`WorldData`）になる。比較回数が増える分のレート制限は §1.6 の 5。反映後の Push は通常の Push（§1.2）                                          |
| T13 並びは手元優先・並べ替えだけでも dirty | metadata.json の `order`（スナップショットの中身）                              | プロバイダ非依存（純関数）。並べ替えだけの Push は「metadata.json だけが変わる」Push になり、GitLab では `update` 1 件の Commits API になる（差分の規則どおり。空コミットにはならない） |
| 4 件共通                                   | 「H0 を親に、手元の目標の tree で置き換える」Push                               | 変えない（§1.2）。4 件はどれも「送るかどうか・何を送るか」を Push の前に決めるもので、送り方には触れていない                                                                            |

### 2.2 確かめ方

1. **静的**: 上の「変えない箇所」と `actions/`・`stores/`・`sync/` から、`GitHubProvider`・`api/hosting/github-provider`・`api/github/` の低水準関数への import が無いことを ESLint の `no-restricted-imports` で機械的に禁止する。GitHub の応答の形（`object.sha`・`tree.sha`・`truncated`・`x-ratelimit`）の文字列が、プロバイダの外に無いことを grep のテストで確かめる。
2. **GitHub の挙動が変わっていない**: 偽リモート（GitHubWire）に、リファクタ前の main で全シナリオを流し、**全リクエスト（メソッド・URL・ヘッダ・本文）と順序**を録画してゴールデンに保存する。以後のリファクタ PR は、同じシナリオで録画が 1 バイトも変わらないことを条件にする（意図した差はゴールデンの更新として PR に現れ、レビューで見える）。
3. **層がプロバイダに依存していない**: 同じシナリオ（test-matrix §4 の T01〜、決定表 C01〜C24・U01〜U12・状況 (c)）を、GitHubWire と GitLabWire の両方で流し、(a) リモートの最終のファイル集合と内容、(b) 手元の最終状態、(c) ダイアログ・トーストの種類と回数、が一致することを確かめる（`describe.each(['github','gitlab'])`）。
4. **偽リモートが実物と同じであること**: 実機の契約テスト（§4.3）で、同じシナリオを両方の実リポに流し、偽と実機の結果を突き合わせる。ずれたら偽を直す。

### 2.3 `settings.repoName` を生のまま使っている箇所（全件、main `5173cb6` で `git grep -n repoName` して確認）

`settings.repoName` が URL になると、ここをそのまま使う箇所はすべて壊れる。とくに**キーとして使う箇所**は、壊れても例外にならず「別のリポ」として静かに動くので危ない。用途で分け、全件を PR 6a（R1）で置き換える。

| 用途       | 箇所                                                                                                                                                                                                                                                                                                              | 壊れ方（URL のまま使った場合）                                                                                                                                                                                                                   | 置き換え                                                                                                                          |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| キー       | `data/storage.ts` の `loadStorageData`（:183・:226・:235 `updateRepoNameCache`）、`currentRepoKey()`（:428）、`syncRepoNameCache`（:162）                                                                                                                                                                         | キーのキャッシュが URL になり、以下の全部が別のリポを指す                                                                                                                                                                                        | キャッシュに入れる値を `getSyncTarget(settings).key` にする                                                                       |
| キー       | `app-state.svelte.ts:757` `syncRepoNameCache(loadedSettings.repoName)`・`:765` `setCurrentRepo(loadedSettings.repoName)`                                                                                                                                                                                          | 起動時に URL の名前の IndexedDB を開く（空の DB ができ、手元のノートが見えない）                                                                                                                                                                 | キーを渡す                                                                                                                        |
| キー       | `app-state.svelte.ts:848` `getPersistedCacheState(settings.value.repoName)`                                                                                                                                                                                                                                       | キャッシュの欠け（`cacheBroken`）を読めず、欠けた手元を完全とみなしうる                                                                                                                                                                          | キーを渡す                                                                                                                        |
| キー       | `data/storage.ts:548-555` `recordCacheCommitSha`（`currentDbRepoKey !== repoName \|\| currentRepoKey() !== repoName` で何もせず return）                                                                                                                                                                          | 置き換えが片方だけだと（例: DB はキーで開き、`currentRepoKey()` は URL を返す）、比較が常に偽になり、キャッシュの基準コミット（`lastKnownCommitSha`）が**永久に記録されない**。T38 により「一度も同期していない」扱いが続き、Push が止まり続ける | 比べる 2 つを両方キーにする（片方だけ URL にならないよう、`currentRepoKey()` と同じ取り出しを使う）                               |
| キー       | `data/storage.ts` の `getPersistedCacheState`・`setPersistedCacheBroken`・`setPersistedPulledOnce`・`recordCacheSaveFailure`（:494〜:520、引数がキー）                                                                                                                                                            | 呼び出し側が URL を渡すと、別の `byRepo` の添え字に書く                                                                                                                                                                                          | 引数の型を `RepoKey`（ブランド型）にし、URL の `string` を渡せなくする                                                            |
| キー       | `actions/git-pull.ts:317` `pullRepoName`（`setPersistedCacheBroken` に渡す）                                                                                                                                                                                                                                      | Pull の途中の「欠けうる」記録が別のキーに付き、起動時に欠けを検知できない                                                                                                                                                                        | キーを使う                                                                                                                        |
| キー       | `actions/git-push.ts:192` `pushRepoName`（`recoverPersistedCache` に渡す）                                                                                                                                                                                                                                        | 同上（Push 後の回復が別のキー）                                                                                                                                                                                                                  | キーを使う                                                                                                                        |
| キー       | `actions/conflict-merge.ts:534` `repoName = settings.repoName`（`setPersistedCacheBroken`・`settleCacheRecord`）                                                                                                                                                                                                  | マージの反映中の「欠けうる」記録が別のキー                                                                                                                                                                                                       | キーを使う                                                                                                                        |
| キー       | `archive-cache.ts:40-44`（`loadArchiveCacheForRepo(repoName)` と、切替の検出 `settings.value.repoName !== repoName`）                                                                                                                                                                                             | 別のキーのアーカイブのキャッシュを読む                                                                                                                                                                                                           | キーを使う。切替の検出もキーで比べる                                                                                              |
| キー       | `archive-load.svelte.ts:70-71`（切替の検出）                                                                                                                                                                                                                                                                      | 綴りだけ違う同じリポへの変更を「切替」とみなす                                                                                                                                                                                                   | キーで比べる                                                                                                                      |
| キー       | `actions/git-orphan.ts:59-62`（タイムアウト時のリポと、切替の検出）                                                                                                                                                                                                                                               | 同上                                                                                                                                                                                                                                             | キーで比べる                                                                                                                      |
| キー       | `pane-actions-factory.svelte.ts:385` `repoChanged`（生の文字列で比較）・`:420-428` `rehydrateForRepo(payload.repoName)`・`appState.pendingRehydrateRepo = payload.repoName`                                                                                                                                       | URL の綴りの違い（`.git`・末尾 `/`・`http`・大文字のホスト）だけで、リポの切替・flush・discard・`repoChangeWarning` が走る。`rehydrateForRepo` に URL を渡すと URL の名前の DB を開く                                                            | **`repoChanged` はキーで比べる**（綴りだけ違う同じリポは切替にしない）。`rehydrateForRepo`・`pendingRehydrateRepo` にはキーを渡す |
| キー       | `stores/rehydrate.svelte.ts:98-105`（`settings.repoName` を最終リポとみなす前提のコメントと処理）                                                                                                                                                                                                                 | 同上                                                                                                                                                                                                                                             | キーで比べる                                                                                                                      |
| キー       | `data/offline-migration.ts:108` `knownRepoNames()`（旧 DB 名を `repoName` と `repoHistory` から作る）                                                                                                                                                                                                             | URL から旧 DB 名を作ってしまい、旧形式の DB を見つけられない（`byRepo` の添え字からは見つかるので、データは失われない）                                                                                                                          | 各値をキーに直してから DB 名を作る（直せない値は今と同じく生の値）                                                                |
| 設定画面   | `GitHubSettings.svelte:78-105`（`initialRepoName`・`repoChanged`・履歴への追加・`selectRepo`）、`:289`（`oninput`）、`:319`（`https://github.com/{repoName}`）、`:346`（履歴の選択中の表示）                                                                                                                      | 1 打鍵ごとの切替（§3.1）、綴り違いの重複した履歴、`https://github.com/https://…` のリンク                                                                                                                                                        | 入力の確定（§3.1）、履歴の重複はキーで判定、リンクは URL をそのまま                                                               |
| 設定済みか | `git-pull.ts:79`・`move.ts:72`・`app-state.svelte.ts:837`・`pane-actions-factory.svelte.ts:461`・`pane-navigation-url-restore.svelte.ts:135`・`pane-navigation.svelte.ts:360・371・801`・`stores/core-state.svelte.ts:337`                                                                                        | URL が認識できない値でも「設定済み」になり、同期を試みて失敗する                                                                                                                                                                                 | `isSyncConfigured(settings)`                                                                                                      |
| API のパス | `api/github.ts`（:200・249・366・393・418・454・487・553・578・681・712・756・785・835・889・918・933・1016・1135・1147・1192・1272・1378・1421・1444）、`api/github/snapshot.ts:103`、`api/github/http.ts:45`（`validateGitHubSettings`）、`diagnostics/stale-extras.ts:30`、`diagnostics/ref-verify.ts`（引数） | `/repos/https:…` で全部 404                                                                                                                                                                                                                      | `getSyncTarget(settings).repoName`（PR 5 で `SyncRemote` の中に入る）                                                             |
| メディア   | `api/media.ts:84-85`（`owner/repo` の形の検査）・`:129`・`:217`（`getMediaRepoFullName(settings.repoName)`）、`api/media-library.ts:71・123`                                                                                                                                                                      | メディアのリポ名が `https://…-media` になる                                                                                                                                                                                                      | `getSyncTarget(settings)` から作る（PR 11 の前のメディアの移し替えで）                                                            |

**再発させない仕組み**

- **静的検査**: `settings.repoName`・`settings.value.repoName`・`$settings.repoName` の読み取りを、同期先のモジュール（`parseSyncUrl`・`getSyncTarget`・`isSyncConfigured`・`validateSyncSettings`・設定の読み書き・設定画面の入力欄）の外で禁止する。ESLint の `no-restricted-syntax`（`MemberExpression[property.name='repoName']` を対象ファイル以外で禁止）で機械的に止める（`no-restricted-imports` と同じ扱いで lint に入れる）。テストファイルは除外する。
- **型**: キーは `RepoKey`（ブランド型、`getSyncTarget().key` だけが作る）にし、キーを受け取る関数（`setCurrentRepo`・`rehydrateForRepo`・`getPersistedCacheState` ほか上の表の全部）の引数をこの型にする。URL の `string` をそのまま渡すと型エラーになる。
- **キーと URL の取り違えで落ちるテスト**: 保存値を `https://github.com/Owner/Repo` にした状態で、(1) 起動時に開く IndexedDB の名前が `agasteer/db/Owner__Repo`、(2) `byRepo` の添え字が `Owner/Repo`、(3) 保存後に `lastKnownCommitSha` が記録される（`recordCacheCommitSha` が return しない）、(4) `https://github.com/Owner/Repo.git` や `http://GitHub.com/Owner/Repo/` への変更で `repoChanged` が偽（切替が走らない）、を確かめる。
- **一覧の再確認**: PR 6a の作業の最初に `git grep -n repoName` をやり直し、この表との差を PR の本文に書く（この表は `5173cb6` 時点）。

---

## 3. 設定画面とオンボーディング

### 3.1 同期先の決め方（入力した URL から自動で決める）

kako-jun の決定⑥により、**同期先の select は置かない**。リポジトリ欄に入れた URL のホスト名で決める。

| 入力（前後の空白は除く）                                                                       | 認識結果                           | 取り出す値・扱い                                                                                                                                                                                                                                              |
| ---------------------------------------------------------------------------------------------- | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `https://github.com/{owner}/{repo}`                                                            | GitHub                             | `owner/repo`（入力の大文字小文字のまま）                                                                                                                                                                                                                      |
| `https://gitlab.com/{ns}/…/{project}`（2 階層以上）                                            | GitLab                             | `ns/…/project`（入力の大文字小文字のまま）                                                                                                                                                                                                                    |
| 上に `.git`・末尾の `/` が付いたもの                                                           | 同じ                               | 取り除いた値（ブラウザやクローン用 URL を貼った場合）                                                                                                                                                                                                         |
| 上にクエリ（`?…`）・フラグメント（`#…`）が付いたもの                                           | 同じ                               | 取り除いた値（`?tab=readme`・`#readme` など。パスの判定には使わない）                                                                                                                                                                                         |
| `http://`、スキーム無しの `github.com/…`・`gitlab.com/…`、ホストの大文字                       | 同じ                               | 同じ（保存するときは `https://` と小文字のホストに整える）                                                                                                                                                                                                    |
| `www.github.com`・`www.gitlab.com`                                                             | **未対応**                         | ホストは `github.com`・`gitlab.com` の完全一致だけ（転送先を推測しない）                                                                                                                                                                                      |
| ポート付き（`https://github.com:443/…` を含む）                                                | **未認識**                         | ポートは受け付けない                                                                                                                                                                                                                                          |
| userinfo 付き（`https://user:token@github.com/…`、`https://token@…`）                          | **拒否**                           | **保存しない**（設定・履歴・診断に一度も書かない）。欄の下に「URL に認証情報を含めないでください。トークンはトークン欄に入れてください」の 1 行                                                                                                               |
| `git@github.com:o/r.git`・`ssh://…`                                                            | **未認識**                         | https の URL を入れる案内（SSH はアプリで使えない）                                                                                                                                                                                                           |
| GitLab の URL で `/-/` 以降があるもの（例 `…/project/-/tree/main`、末尾が `/-/` だけのものも） | GitLab                             | `/-/` より前（GitLab の URL では `/-/` がプロジェクトのパスの終わりを示す）                                                                                                                                                                                   |
| GitLab の URL で `/-/` が無く、続きがあるもの（例 `…/project/tree/main`）                      | GitLab                             | **切らない**。全体をプロジェクトのパスとして扱い、接続テスト・同期で「見つからないか、権限がありません」になる（サブグループと区別できないので推測で切らない。今の GitLab はこの形を `/-/` 付きに転送するので、ブラウザから貼った URL には普通 `/-/` がある） |
| `https://gitlab.com/{project}`（1 階層だけ）                                                   | **未認識**                         | GitLab のプロジェクトは必ず namespace の下にある                                                                                                                                                                                                              |
| GitHub の URL で 3 段目以降があるもの（例 `…/repo/tree/main`）                                 | **未認識**                         | `owner/repo` 以外のパスを推測で切らない                                                                                                                                                                                                                       |
| パスの段が `.`・`..`・空（`//`）                                                               | **未認識**                         | パスを正規化しない（`a/../b` を `b` と読まない）                                                                                                                                                                                                              |
| それ以外のホスト（自己ホスト型 GitLab、GitHub Enterprise を含む）                              | **未対応**                         | —                                                                                                                                                                                                                                                             |
| URL でない `owner/repo`（各段が `[A-Za-z0-9_.-]+` で、`.`・`..` でない）                       | GitHub（**期間限定の互換**、§3.6） | `owner/repo`。互換の期間が終わったら未認識                                                                                                                                                                                                                    |
| それ以外の URL でない値                                                                        | **未認識**                         | —                                                                                                                                                                                                                                                             |

- **判定は 1 つの純関数**（`parseSyncUrl(value) → { provider, host, path } | { error: 'unrecognized' | 'unsupportedHost' | 'credentials' }`）に集め、設定画面・`getSyncTarget`・起動時の変換（§3.6）・メディア URL の判別（E-2 とは別の関数だが同じホスト表を使う）がこれだけを呼ぶ。境界は表の全行を単体テストで固定する。
- **未認識・未対応のとき**: 今の「リポ名が不正」と同じ扱い（同期しない。`validateSyncSettings` が `github.invalidRepoName` 相当を返し、Push は E-1018 で止まる。§1.3.1）。欄の下には、今の説明文と同じ体裁の 1 行で「`https://github.com/owner/repo` か `https://gitlab.com/group/project` の形で入れてください」（未対応のホストなら「対応しているのは github.com と gitlab.com です」）を出す。
- **入力の確定のしかた**: 今の欄は `oninput` で 1 打鍵ごとに `settings.repoName` を書き換える（`GitHubSettings.svelte:289`→`handleSettingsChange`）。URL は打っている途中でも認識できる形になる（`https://github.com/o/r` → `…/o/re` → …）ので、このままだと 1 打鍵ごとにリポの切替（`resetForRepoSwitch`・flush・discard・`repoChangeWarning`）が走る。**入力中の文字は欄の中だけに持ち、確定（blur・Enter・履歴からの選択）したときに、認識できた場合だけ `settings.repoName` に書く**。認識できない値・userinfo 付きの値は確定しても設定に書かない（欄には残り、案内の 1 行が出る）。これは GitHub の利用者にも見える挙動の変更（打っている途中で切り替わらなくなる）で、PR 6a の例外として扱う（§4）。
- **将来の自己ホスト型 GitLab**: v1 では入れない。足すときは、ホスト名だけでは GitHub Enterprise と区別できないので、「同期先の種類を利用者が 1 回だけ選ぶ」か「`/api/v4/version` を叩いて確かめる」のどちらかを、そのとき決める（設定・キーはホストを含めて作ってあるので移行は要らない）。v1 の設計はこれを妨げない。

### 3.2 設定の持ち方（キーは直交）

```ts
interface Settings {
  repoName: string          // 同期先の URL（GitHub・GitLab 共通）。キー名は今のまま（移行を増やさない）
  repoHistory?: string[]    // URL の履歴（GitHub・GitLab が混ざる）。キー名は今のまま
  token: string             // GitHub のトークン（今のまま・意味を変えない）
  gitlabToken?: string      // 新設。GitLab（gitlab.com）のトークン
  …
}
```

- 初版にあった `syncProvider`・`gitlabProject`・`gitlabProjectHistory` は**作らない**（同期先は URL から決まる。決定⑥）。
- **トークンは同期先ごと**に持つ（URL とトークンの組を取り違えて、GitHub のトークンを gitlab.com に送ることが起きない。ノート内に残った GitHub のメディア URL も GitHub のトークンで表示できる。E-2）。リポ欄の URL を GitLab のものに変えても、GitHub のトークンは消えない。
- 同期先の切り替えは「リポを切り替える」と同じ扱い（今のリポ切替の経路、`repoChangeWarning`、キーの分離をそのまま使う）。履歴の一覧から GitHub と GitLab を行き来できる。
- 実際に使う値は `getSyncTarget(settings)` が返す `{ provider, host, token, repoName, key }` だけから読む（`repoName` は API に渡すパス）。GitHub のとき `{ 'github', 'github.com', settings.token, 'owner/repo', 'owner/repo' }` で、`repoName`・`key` は**今と同じ文字列**（§1.9）。
- 設定の検査は `validateSyncSettings(settings)` 1 つ。GitHub と認識したときの結果（エラーキー）は今の `validateGitHubSettings` と同じ。
- **`gitlabToken` の保存は `token` とまったく同じ扱いにする**: `saveSettings` で平文なら `encryptToken` で暗号化して保存し、`loadSettings` で `isEncryptedToken` なら `decryptToken` で戻す（`data/storage.ts` の今の処理）。#208 のレース対策（暗号化が終わるまで既存の暗号文を保持し、空文字で上書きしない。暗号化が終わったらそのフィールドだけを書く。暗号化に失敗したら難読化で保存し、平文を localStorage に置かない）も同じにする。実装は「トークンのフィールド名の一覧（`token`・`gitlabToken`）」を 1 か所に持ち、同じ処理をそれぞれにかける形にして、片方だけ処理が漏れる余地を作らない。単体テストは今の `token` のテストを両方のフィールドで流す。
- **診断・バグレポートでの伏せ方**: 今の診断ログはトークンとリポ名を一切載せない（`diagnostics/safety.integration.test.ts` が `token=ghp_SECRET`・`repoName=secret/repo` で固定）。この安全性テストに `gitlabToken=glpat-SECRET`、URL 形式の `repoName`（`https://github.com/secret/repo`・`https://gitlab.com/secret/sub/repo`）、userinfo 付きの入力（拒否されて残らないこと）を足す。診断に足す `provider`（D-56）は `github`/`gitlab` の 2 値だけで、ホストやパスは載せない。

### 3.3 画面（GitHub の見た目と手順を壊さない）

今の「GitHub連携」の欄（`GitHubSettings.svelte`）の構成・部品・並びはそのまま。変えるのは次だけ。

1. 欄の見出しは `{provider}連携`。**GitHub と認識している人には今と同じ「GitHub連携」が出る。**認識前（未入力・未認識）は中立の見出し（ja「同期先との連携」/ en「Sync」。キーは新設）。
2. リポジトリ欄: ラベル・プレースホルダ・確かめ方の説明を URL の形に変える（下の §3.4。**既存の GitHub 利用者にも変わって見える数少ない箇所**で、決定⑥による）。
3. トークン欄: **認識した同期先の欄だけ**を出す（GitHub なら今の `token`、GitLab なら `gitlabToken`）。ラベル・プレースホルダ・ガイドへのリンク・説明文はその同期先のもの。**認識前**は、トークン欄を無効（入力不可）で出し、その下に今の説明文と同じ体裁で「先にリポジトリの URL を入れてください」の 1 行を出す（欄を隠すと、何を準備すればよいか分からない。暗黙の操作を作らない）。
4. GitLab と認識したときだけ出す行（どれも文 1 行、隣の説明文と同じ体裁）:
   - トークン欄の下: スコープと期限の説明。
   - 接続テストの結果: 期限の日付（読めたときだけ）。
   - メディア（画像最適化のトグルの下）: E-1 の説明と容量。
5. リポを開くリンク（今の `https://github.com/{repoName}`）は、入力された URL をそのまま使う。
6. 装飾（枠・色・新しいアイコン）は足さない。select も足さない。

### 3.4 文言（日英）

- アプリ内の文言は `{provider}` に同期先の表示名（`GitHub`/`GitLab`）を差し込む（gitlab-wording-inventory の差し込み方針どおり）。差し込みは、`$_` を包む 1 つの関数で**常に** `provider` を渡す形にし、呼び出し側ごとに渡し忘れる余地を作らない。
- **GitHub の利用者に見える文字列は変えない**: `provider = 'GitHub'` で全キーを描画した結果が、今の main の ja.json・en.json の値と一致することをテストで確かめる。例外は次だけ（テストに例外として列挙する）。
  - 同期先がまだ決まっていない場面の 2 キー: `guide.saveToGitHub`（ja「GitHub か GitLab に保存してデータを残しましょう」/ en "Save to GitHub or GitLab to keep your data"）、`…message1`（ja「ノートを保存するために、GitHub か GitLab の設定が必要です。」/ en "To save your notes, set up GitHub or GitLab."）。
  - URL 入力に変わるリポ欄の 3 キー:
    - `settings.github.repoName` ja「リポジトリの URL」/ en "Repository URL"
    - `settings.github.repoPlaceholder` `https://github.com/owner/repo`（GitLab と認識したら `https://gitlab.com/group/project`。認識前は GitHub の例）
    - `settings.github.repoHelp.description` ja「GitHub か GitLab でリポジトリを開き、ブラウザのアドレス欄の URL をそのまま貼ってください。」/ en "Open your repository on GitHub or GitLab and paste the URL from the browser's address bar."
- i18n のキー名（`github.*`）は変えない（画面に出ない。改名は差分が大きく、得るものが無い）。
- README・ユーザーガイドは静的なので、見出しと導入は「GitHub / GitLab」併記、本文は中立の語（「同期先」「リポジトリ」）にする。手順が違うもの（セットアップ・トークンの権限・レート制限・メディアの履歴）は同期先ごとに分ける。`github-setup.md` はそのまま残し（リポ名の入れ方だけ URL に直す）、`gitlab-setup.md` を新設、入口（`setup.md`）から両方へ案内する。既存の `github-setup.md` へのリンクは切らない。
- GitLab の商標ガイドライン（1.2.2・1.2.3）に合わせ、README・ユーザーガイド・設定の「このアプリについて」の、GitLab の名前を最初に出す所に「GITLAB is a trademark of GitLab Inc. in the United States and other countries and regions.」と TM 記号を添える（日本語の文書でも原文のまま 1 行）。アプリ内のボタン・欄には付けない（最初の・最も目立つ言及の近く、という条件を文書側で満たす。付け方は #370 の見直しで一緒に確認する）。
- 開発者向け docs（`sync/github-api.md`・`architecture.md`・`data-model.md`・ADR 0001）は、GitLab の実装を入れる PR で同期先に依存しない書き方に直す。

#### GitLab のときだけの文言（案）

| キー（仮）                               | ja                                                                                                                  | en                                                                                                               |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `settings.gitlab.tokenNote`              | `api` スコープのトークンが必要です。このトークンはあなたのすべてのプロジェクトに使えます。有効期限は最長 1 年です。 | Requires a token with the `api` scope. It can access all of your projects. Tokens expire after at most one year. |
| `settings.gitlab.tokenExpires`           | トークンの有効期限: {date}                                                                                          | Token expires on {date}                                                                                          |
| `settings.gitlab.scopeMissing`           | このトークンには `api` スコープがありません。ノートを保存できません。                                               | This token lacks the `api` scope, so notes cannot be saved.                                                      |
| `github.invalidToken`（GitLab 版の補足） | トークンが無効か、有効期限が切れています。                                                                          | The token is invalid or has expired.                                                                             |
| `github.repoNotFoundOrNoAccess`          | リポジトリが見つからないか、アクセス権がありません。                                                                | The repository was not found, or you do not have access to it.                                                   |
| `github.protectedBranch`（必要なら）     | ブランチが保護されていて書き込めません。GitLab のプロジェクトの「保護ブランチ」の設定を確認してください。           | The branch is protected and cannot be written. Check the project's protected branch settings on GitLab.          |
| `settings.gitlab.mediaHistory`           | E-1 の文                                                                                                            | E-1 の文                                                                                                         |
| `settings.sync.enterUrlFirst`（認識前）  | 先にリポジトリの URL を入れてください。                                                                             | Enter the repository URL first.                                                                                  |
| `settings.sync.unrecognizedUrl`          | `https://github.com/owner/repo` か `https://gitlab.com/group/project` の形で入れてください。                        | Enter a URL like `https://github.com/owner/repo` or `https://gitlab.com/group/project`.                          |
| `settings.sync.unsupportedHost`          | 対応している同期先は github.com と gitlab.com です。                                                                | Supported hosts are github.com and gitlab.com.                                                                   |

トークンのプレースホルダ: GitHub は今の `ghp_...` のまま。GitLab は `glpat-...`（公式ドキュメントで確認済み。上の「実測済みの事実」）。

### 3.5 アイコン（Push/Pull ボタンほか）

決定⑦は「認識後はその同期先の公式アイコン、認識前は両方を出してよい、中立アイコンは使わない」。GitLab については、kako-jun の決定で**いまは公式ロゴ（tanuki）を暫定で使う**（理由: ボタンの幅を広げないため。「GitLab」の文字を添える案は幅が増えるので採らない）。

**暫定であることと商標上のリスク**: GitLab の商標ガイドラインはロゴの UI での使用を原則認めておらず（上の「ロゴの利用規定」）、この使い方は規定上許可されていない。それを承知で暫定的に使い、見直しは Issue #370「GitLab ロゴの利用（暫定・要見直し）」で追跡する。

| 状態                     | ボタンのアイコン                                                                                                          |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| GitHub と認識            | **今の Push/Pull のアイコンのまま**（Ionicons の `logo-octocat` と矢印を 1 つの SVG に組み合わせ、`currentColor`。決定①） |
| GitLab と認識            | 今と同じ矢印＋ **tanuki**（Octocat と同じ位置・同じ枠に入れ替える。暫定、#370）                                           |
| 認識前（未入力・未認識） | 矢印＋ **Octocat と tanuki を並べる**（下の幅の制約に収める）                                                             |

**設計上の制約: ボタンの幅を増やさない。** 今のアイコンは `viewBox="0 0 900 512"` を 32×20px で描いている（`PushButton.svelte`）。どの状態でも、この SVG の外寸（32×20px）とボタンの幅を変えない。

- GitLab と認識したとき: Octocat が占めている領域（x 400〜900）に tanuki を収める。外寸は同じ。
- 認識前の 2 つ並べ: 外寸は同じまま、SVG の中で配分を変える。矢印を左の約 200 単位に詰め（線の太さ・形は今のまま）、残り約 700 単位を 2 等分して、Octocat と tanuki を各 約 350 単位の枠に縦横比を保って縮小して置く（描画では 1 つ約 12px 幅）。アニメーションで交互に出す案は採らない（毎日開く画面に動き続ける部品を置かない）。
- 縮小の結果、ロゴは小さくなる。GitLab のデザイン規定はコアロゴの最小サイズを 20px としている（tanuki 単体の最小サイズは文中に無い）。今の Octocat も約 18px で、2 つ並べると約 12px になる。これも #370 の見直しの対象に含める。
- 色: 今のアイコンは `currentColor` の単色。tanuki をどう塗るか（公式の多色か、`currentColor` の単色か）は実装の PR で、隣の Octocat との見た目の釣り合いを実画面で比べて決める（どちらも規定上は暫定の扱いで、#370 で見直す）。
- アイコンの出し分けは `getSyncTarget(settings).provider`（認識前は `null`）だけで決める（ボタンのコンポーネントが URL を自分で解釈しない）。
- tanuki が Octocat の枠（x 400〜900）に収まり、ボタンの幅・高さが変わらないこと、認識前の 2 つ並べで矢印・ロゴが潰れないことは、図面上の計算では保証しない。**PR 12 で実画面（ライト・ダーク、狭い幅の画面）で確かめ、`getComputedStyle` でボタンの幅が今と同じことを測る**。
- `aria-label`（今は「Push to GitHub」）も同期先名で差し込む。認識前は「Push」「Pull」だけにする。

補足: 今の GitHub のアイコン自体も、GitHub のロゴ規定の「マスコットで代用しない」「他の図形と組み合わせない」「色を変えない」に当たりうる（§5.2 のリスク 13）。決定①により変えない。

### 3.6 `owner/repo` 形式の期間限定の互換（決定⑧）

**目的は、既存の利用者が何もしないで引き継げることだけ。**それ以上の機能にしない。

**2 つのリリースに分ける（ロールバックで全員の同期が止まらないように）**。変換は一方通行で、変換後の URL を今の版（以下 R0）が読むと `/repos/https:…` になり同期が全部失敗する。変換を入れた版を何かの理由でロールバックすると、すでに変換された全員が止まる。そこで、読みを先に、書き換えを後に出す。

| リリース                           | 入れるもの                                                                                                                                                                                                                                 | ロールバックしたとき                                                                                                       |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| **R1**（PR 6a）                    | **読みの互換だけ**: `parseSyncUrl` が URL と `owner/repo` の両方を読む（`owner/repo` は GitHub とみなす。§3.1 の表の互換の行）。保存値は書き換えない。保存キーの取り出し（§1.9）と、`settings.repoName` の直接参照の置き換え（§2.3）もここ | R0 に戻しても、保存値は `owner/repo` のままなので全員そのまま動く（R1 で新しく URL を入れた人だけ、R0 では入れ直しが要る） |
| **R2**（PR 6b、R1 の次のリリース） | **起動時の変換**: 更新後の最初の起動で `owner/repo` を GitHub の URL に変換して保存する（下の「何をするか」）                                                                                                                              | R1 に戻しても、R1 は URL を読めるので全員そのまま動く                                                                      |

利用者の体験（何もしないで引き継がれる）はどちらのリリースでも変わらない。R1 と R2 の間に最低 1 回はリリースの区切りを置き、R1 が配布されたことを確かめてから R2 を出す。

- **何をするか（R2）**: 更新後の最初の起動で、設定の読み込み（`loadSettings`）の中で、URL でない `repoName`（と `repoHistory` の各要素）を GitHub の URL（`https://github.com/{owner}/{repo}`）に変換して保存し直す。利用者の操作・通知は無い。同じ読み込みの中で変換するので、その起動のあいだも、変換後の URL（＝GitHub）として動く。2 回目の起動からは URL で保存されているので、この互換は関係なくなる。**`loadSettings` の前に `loadStorageData` が `repoName` をキャッシュ（`updateRepoNameCache`）しているので、変換はキャッシュより前で行うか、変換後にキャッシュを更新する**（キャッシュはキーの取り出しに使われる。§2.3）。
- **画面には何も足さない**（案内・ダイアログ・設定項目なし）。新しく入れる値は URL の形で案内する（§3.4）。期間中は、画面で `owner/repo` を入れても読みの互換で GitHub として動く（R2 以降は次の起動で URL に変わる）。
- **保存キーは変えない**: 変換しても、手元の保存キー（`byRepo` の添え字・IndexedDB 名）は今の `owner/repo` のまま（§1.9）。変換の前後でキーが同じことを単体テストで固定する。
- **期間**: **R2 のリリース日から** 6 か月（推奨）。数え始めは書き換えを始めた日（R1 ではまだ誰の保存値も変わらないので、起点にしない）。日付は R2 の PR で確定し、互換コードのコメント・CHANGELOG・この設計書に同じ日付で書く。
- **目印**: 互換コードは 2 か所だけにまとめる。読みの互換（`parseSyncUrl` の中の `owner/repo` の分岐、R1）と、起動時の変換（`migrateLegacyRepoName`、R2）。どちらにも `// 期間限定の互換（#360）: <終了日> 以降に削除する。削除の Issue: #<番号>` を付ける。テストも同じ目印を付け、一緒に消せるようにする。
- **消す作業の Issue**: R1 の PR の中で「`owner/repo` の互換（`parseSyncUrl` の分岐と `migrateLegacyRepoName`）を <終了日> 以降に消す」Issue を作り、番号を目印に書く（終了日は R2 の PR で Issue に書き足す）。消す作業は、2 か所とその呼び出し・テストを消すだけ。
- **CHANGELOG**: R1 は「リポジトリを URL でも指定できるようになりました」の 1 文。R2 に ja「これまでの『owner/repo』の設定は、更新後の最初の起動で自動的に URL に変わります（<終了日> まで）。」/ en の同文。ユーザーガイドのセットアップにも同じ 1 文を置く。
- **終了後に旧形式が残っていた場合**（期間中に一度も起動しなかった人）: 互換が無いので、`owner/repo` は §3.1 の「未認識」になり、同期しない。欄の下に未認識の 1 行（URL を入れ直す案内）が出るだけ。素の `owner/repo` だった人は、保存キーが同じ `owner/repo` のままなので、URL を入れ直せば手元のデータがそのまま見える（入れ直すときに大文字小文字を変えるとキーが変わる点だけはガイドの 1 文で触れる）。末尾 `/`・`.git` 付きだった人は下の表のとおり別扱い。

**変換の境界**

| 旧値（前後の空白は除く）                            | 変換                                                                                         | 理由・根拠                                                                                                                                                                                                                                                                                                                                                                         |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 空文字・未設定                                      | しない（空のまま）                                                                           | 未設定。今と同じ                                                                                                                                                                                                                                                                                                                                                                   |
| `owner`（`/` なし）                                 | しない                                                                                       | 今も `github.invalidRepoName` で同期していない。未認識のまま（同じ見え方）                                                                                                                                                                                                                                                                                                         |
| `owner/repo`（各段が `[A-Za-z0-9_.-]+`）            | `https://github.com/owner/repo`                                                              | 本来の対象                                                                                                                                                                                                                                                                                                                                                                         |
| `Owner/Repo`（大文字を含む）                        | `https://github.com/Owner/Repo`（**そのまま**）                                              | GitHub は大文字小文字を区別せず今も同期できている（実測）。手元の保存キーがこの表記なので、小文字にしない                                                                                                                                                                                                                                                                          |
| 段が `.`・`..`（`./repo`・`owner/..` など）         | しない                                                                                       | 今も API が意図しないパスになる。パスを正規化しない（§3.1）。未認識のまま                                                                                                                                                                                                                                                                                                          |
| `owner/repo/余分`（3 段以上）                       | しない                                                                                       | 今も API が 404 で同期できていない（`/repos/o/r/x`）。推測で切らない。未認識のまま                                                                                                                                                                                                                                                                                                 |
| `owner/repo/`（末尾 `/`）・`owner/repo.git`         | しない                                                                                       | 今も API が 404 で同期できていない（実測）。変換すると保存キーが変わり、その値の手元データに届かなくなる。未認識のまま。**URL を入れ直せば同期できるが、キーは `owner/repo` に変わるので、旧キー（`owner/repo/`・`owner/repo.git`）の下の未同期のノートは見えなくなる**（データは IndexedDB に残る。今も同期できていない値なので該当者はまれ。救済は作らず、CHANGELOG に触れない） |
| 既に `https://github.com/…`・`https://gitlab.com/…` | しない（URL として §3.1 で解釈）                                                             | 既に URL                                                                                                                                                                                                                                                                                                                                                                           |
| ホスト付きでスキーム無し（`github.com/o/r`）        | しない（§3.1 で GitHub の URL として解釈し、次に設定を保存したときに `https://` 付きになる） | URL の一種として §3.1 が受ける。互換の対象ではない                                                                                                                                                                                                                                                                                                                                 |
| `http://github.com/o/r` など                        | しない（同上）                                                                               | 同上                                                                                                                                                                                                                                                                                                                                                                               |
| 上以外（空白を含む、禁止文字など）                  | しない                                                                                       | 今も同期できていない                                                                                                                                                                                                                                                                                                                                                               |
| **保存に失敗**（localStorage の容量・例外）         | メモリ上は変換後の URL で動く。保存は次の起動でもう一度試みる                                | 変換は読み込みの戻り値に対して行い、保存の成否に依存させない。失敗しても今の起動は GitHub として動き、次の起動で同じ変換が走る（冪等）                                                                                                                                                                                                                                             |

- 同じ規則を `repoHistory` の各要素にもかける（変換しない要素はそのまま残す）。重複したら 1 つにする。
- **複数タブ・旧版のタブ**: R1 より前の版（R0）のタブが開いたまま R2 で変換されたとき（R1 を飛ばして更新した場合だけ起きる）、そのタブは URL の値を `owner/repo` として扱い、API の URL が壊れて（`/repos/https:…`）すべての取得・送信が失敗するので、リモートには何も書けない。手元の保存キーも別になる（URL の文字列がキーになる）ので、新しい版のタブの手元データにも触れない。データは失われない（旧版のタブを閉じれば解消）。

---

## 4. 段階分けと PR 分割

各 PR は単独で `npm run lint` と `npm test` が緑で、**GitHub の挙動を変えない**（通信ゴールデンが一致）。**例外は PR 6a・6b・7 だけ**で、変わる範囲を PR の本文に列挙する:

- PR 6a（R1）: リポ欄の 3 キーの文言（§3.4）、入力の確定のしかた（打っている途中で切り替わらない。§3.1）、URL の綴り違いだけの変更でリポの切替が走らない（§2.3）、未認識の値で「設定済み」にならない（§2.3 の「設定済みか」）。通信は変わらない（ゴールデン一致）。
- PR 6b（R2）: 保存値が起動時に URL に変わる（§3.6）。通信・保存キーは変わらない。
- PR 7: オンボーディングの 2 キー（§3.4）。

GitLab の URL が認識されるのは PR 12 から（それまで `parseSyncUrl` は gitlab.com を「未対応」として返す）。それまで GitLab のコードは画面から到達できない。

**通信ゴールデンの基準点**: main の `5173cb6`（T13・T37・T27・T38 のマージ後）。4 件で GitHub の挙動が変わったので、それより前のコミットでは録らない。以後、意図して GitHub の挙動を変える PR（今のところ無い）が入ったら、その PR の中でゴールデンを更新し、差分をレビューで見せる。

| PR  | 内容                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | GitHub の挙動                                                                               | 依存             |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- | ---------------- |
| 1   | **GitLab の実機プローブ**（開発用スクリプト。付録 A の手順で、§5.1 の C1〜C21（解消済みの C13 を除く）を agasteer-test（GitLab）に対して順に試し、結果を表で出す）。結果をパリティ表と §5.1 の「未確認」に反映                                                                                                                                                                                                                                                                                                                                                                                                                              | 無関係                                                                                      | なし             |
| 2   | **偽リモート**（`FakeRemote` モデル層＋`GitHubWire`。test-matrix §5）と、`5173cb6` 以降の main の**通信ゴールデン**の録画（範囲は §4.4）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | 変更なし                                                                                    | なし             |
| 3〜 | test-matrix の P0（競合）・P1 の特性化テストを偽リモートで（1 テスト 1 観点。別トラックで並行可）。**T13・T27・T37・T38 は U 層で済んでいるので、F 層の結合版だけを足す**（§4.4）                                                                                                                                                                                                                                                                                                                                                                                                                                                           | 変更なし                                                                                    | 2                |
| 4   | **実機の契約テストの土台**（GitHub 側のみ先に。T71・T76・T77）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | 変更なし                                                                                    | 2                |
| 5   | **応答の正規化**: `SyncRemote` を新設し、GitHub 版に今の手順を移す。上の層を `SyncRemote` 経由に（`createHostingProvider` の呼び出しの移し先は §1.1）。ESLint の import 制限。**完了条件**: ゴールデン一致に加えて、既存の `fetch-mock` の特性化テスト（`api/github/__tests__/`）が**無変更で緑**であること。とくに空リポの初期化（`github-push` の empty repository）・tree POST の 422 再送（#326）・アーカイブを含む Push（options overload + archive）・truncated は、移し替えの範囲をこれらが覆う。メディアの畳み込み（`media/history.ts`）は PR 5 では移さない（メディアの移し替えのときに `media/history` のテストを同じ条件にする） | 変更なし（ゴールデン一致）                                                                  | 2・3 の P0       |
| 6a  | **R1（読みの互換）**: `parseSyncUrl`（§3.1、`owner/repo` を GitHub とみなす期間限定の分岐を含む）・`getSyncTarget`・`isSyncConfigured`・`validateSyncSettings`・保存キー（§1.9）・`settings.repoName` の直接参照の全件の置き換えと静的検査・`RepoKey` 型（§2.3）・入力の確定（§3.1）・`gitlabToken` の保存の土台（§3.2）。リポ欄の 3 キーの文言（§3.4）。削除の Issue の作成と CHANGELOG の 1 文                                                                                                                                                                                                                                            | 上の例外のとおり                                                                            | 5                |
| 6b  | **R2（起動時の変換）**: `migrateLegacyRepoName`（§3.6）。**R1 を含むリリースが出たあとの、次のリリース**に入れる。終了日の確定と CHANGELOG の 1 文                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | 保存値が起動時に URL に変わる                                                               | 6a（別リリース） |
| 7   | **文言**: `{provider}` の差し込みと、GitHub で同じ文字列になるテスト。README・ガイドの中立化（`gitlab-setup.md` はまだ骨組み）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | オンボーディングの 2 キーだけ変わる                                                         | 6a               |
| 8   | **GitLab の読み取り**（repo・HEAD・ツリー・raw blob・スナップショット・stale 判定・接続テスト・レート制限）＋`GitLabWire`。シナリオを両方の形式で流す                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | 変更なし                                                                                    | 5・6a・1         |
| 9   | **GitLab の Push**（1.2 の差分・検算・空リポの初期化・保護ブランチの扱い）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | 変更なし                                                                                    | 8                |
| 10  | **まとめ取り（アーカイブ）と 429 の待ち**（GitLab のみ）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | 変更なし                                                                                    | 8                |
| 11  | **メディアの移し替え**（`media.ts`・`media-library.ts`・`media/history.ts` を `SyncRemote` 経由に。GitHub はゴールデンと既存テスト無変更で緑）のあと、**GitLab のメディア**（作成・アップロード・削除・一覧・表示・URL・畳み込みの無効化・容量）                                                                                                                                                                                                                                                                                                                                                                                            | 変更なし（naming の GitHub 部分は不変）                                                     | 8                |
| 12  | **設定画面**（URL の認識に応じたトークン欄の出し分け・認識前の案内・GitLab の説明・アイコン §3.5）と `gitlab-setup.md` の本文。ここで `parseSyncUrl` が gitlab.com を認識するようにする                                                                                                                                                                                                                                                                                                                                                                                                                                                     | 認識前（未入力）の見出しと案内の 1 行が増えるだけ。GitHub と認識した人の画面は PR 6a のまま | 7・9〜11         |
| 13  | **契約テストの GitLab 側を全部有効化**し、パリティ表の全行を実機で確認。ここで初めて「GitLab 対応済み」と言う                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | 変更なし                                                                                    | 12               |

### 4.1 偽リモート（test-matrix §5 との整合）

- test-matrix §5 の 2 層構成（`FakeRemote`＋ワイヤ層）をそのまま採る。GitLabWire は §1 の決定に合わせ、`POST /repository/commits` の `start_sha`・`force`・actions の検証（既存パスへの `create`・無いパスへの `update`/`delete` を拒否）、keyset のページ分割（`Link`）、`empty_repo`、アーカイブの zip、429 を持つ。失敗時のステータスと本文は PR 1 のプローブの実測値に合わせる（推測で作らない）。
- 故障注入（`failNext`・`dropResponse`・`refReadLag`・`rateLimit`）は両方の形式で同じ意味にする。`dropResponse` は GitLab では「コミットは作られ応答だけ失われる」を再現する（E-3 の安全性の根拠をテストで固定する）。
- 「H0 の tree ＋ actions ＝ GitHub が送る目標の tree」を、同じ入力で両ワイヤの結果のファイル集合が一致することで確かめる（1.2 の等価性のテスト）。

### 4.2 GitHub の挙動を守る仕組み

- 通信ゴールデン（PR 2）を全 PR の条件にする。
- **ゴールデンを決定的にする**: URL に入る時刻（Contents API のキャッシュバスター `?t=<Date.now()>`）・乱数・現在時刻（コミットの日時を本文に入れる箇所があればそれも）は、録画の前に偽の時計・固定の乱数で止める（`vi.useFakeTimers`・`vi.setSystemTime`、乱数は注入）。比較の対象から外すのではなく、値を固定して全部を比べる。
- **入力の形を 2 つとも録る**: 保存値が `owner/repo` のときと URL のとき（§3.6）で、同じシナリオのゴールデンが**1 バイトも違わない**ことを確かめる（GitHub への通信は保存値の形に依存しない、の証明）。
- 既存の `vi.mock` の単体テストは消さない。
- `github-provider.test.ts`（第1段階）の URL・ヘッダのテストは残す。

### 4.3 実機の契約テスト

- 置き場所: `tests/contract/`。`npm run test:contract`（専用の vitest 設定）。CI では走らせない（トークンを置かないため）。同期まわりを触る PR の前と、リリースの前に手元で流す。PR の本文に結果を貼る。
- 環境変数: `AGASTEER_CONTRACT_GITHUB_TOKEN`・`AGASTEER_CONTRACT_GITHUB_REPO`・`AGASTEER_CONTRACT_GITLAB_TOKEN`・`AGASTEER_CONTRACT_GITLAB_PROJECT`。片方でも無ければ**失敗**にする（黙って skip しない。kako-jun の「毎回両方を使う」）。トークンはテスト用リポだけに絞ったもの（GitLab の PAT は絞れないので、テスト専用アカウントがあればそちら。無ければ本人の PAT でテスト用プロジェクトだけを触る）。
- **実行ごとの分離**: アプリは常に既定ブランチへ書くので、テストのときだけ `getSyncTarget` にブランチ名の上書き（`branchOverride`。画面からは設定できない、テストからだけ渡せる引数）を入れる。各回の始めに既定ブランチから `contract-<日時>-<乱数>` を作り、終わりに `finally` で消す。GitLab では本番と同じ条件にするため、そのブランチを保護ブランチ API で保護してから流し、終わりに保護を外して消す（保護ブランチでの `force` が通るかを毎回確かめる）。メディアは毎回ちがう内容の小さな画像を上げ、終わりに消す。
- **シナリオ**: `describe.each(['github','gitlab'])` で同じものを流す。test-matrix T71〜T77 に、パリティ表の行番号を対応づける。

| ID          | シナリオ                                                           | 主に確かめる行             |
| ----------- | ------------------------------------------------------------------ | -------------------------- |
| T71         | Pull → 編集 → Push → 別端末で Pull（往復一致）                     | 12・15・18・21・25〜28・35 |
| T72         | 競合 3 種（別ファイル／同じ行／削除×編集）                         | 24・29・49                 |
| T73         | アーカイブ移動 → 別端末で Pull → アーカイブを開く                  | 15・19・27                 |
| T74         | 画像添付 → 別端末で表示 → 削除 →（GitHub のみ）履歴の畳み込み      | 11・20・38〜43             |
| T75         | 空リポジトリの初期化                                               | 22・32                     |
| T76         | 失効トークン・存在しないリポ → エラーの種類                        | 1・2・5・8・50             |
| T77         | 書いた直後の HEAD を N 回読み、古い値の頻度を記録（失敗にしない）  | 47                         |
| T78（追加） | 全ファイル削除 → Pull が「空の成功」になる                         | 14                         |
| T79（追加） | 同じ内容を 2 端末から Push（後着が勝つ・ファイル集合が両方で一致） | 29                         |
| T80（追加） | 31 件以上の本文がある状態で初回 Pull（GitLab はアーカイブ経路）    | 19・46・D-53               |

- **空リポ（T75）**: 毎回はリポの作り直しが要り、テスト用トークンにその権限を持たせたくない。偽リモートでは毎回流す。実機は PR 1 のプローブと、Push の初期化を変えた PR のときだけ、手で作った空のリポ（両方）で流す。

### 4.4 段階2（偽リモートと特性化テスト）の範囲の見直し — 4 件の修正を踏まえて

T13・T37・T27・T38 の 4 PR は、修正と一緒に特性化テストを足した。どれも**純関数か `vi.mock` 越し（U 層）**で、通信（`fetch`）までは通していない。既存の通信レベルの特性化（`api/github/__tests__/` の `fetch-mock` を使う `github-push`・`github-pull`・`github-status`・`github-pull-strict`・`push-tree`・`github-concurrency` の各 characterization、計 170 件あまり）は、1 回の API 関数の呼び出しの URL・本文・順序を固定しているが、**2 端末にまたがる流れ**（Push → 他端末で stale → 比較 → 反映 → Push）は固定していない。これを踏まえて、段階2を次の範囲にする。

| 項目                                     | 範囲                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | 既にあるもの（重ねて書かない）                                                                                                                                                                                          |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **通信ゴールデン**（PR 2）               | 偽リモート上の**複数手順のシナリオ**（test-matrix §4 の F 層・P0 から、T01・T03・T13・T23・T24・T27・T29・T31・T37・T38 を最初の 10 本に）について、全リクエスト（メソッド・URL・本文・順序）を録る。1 回の API 呼び出しの単位は、既存の `fetch-mock` の characterization がゴールデンの役を果たしているので、新しく録らない（`mock.calls` の比較がそのまま GitHub の不変の確認になる）                                                                                                              | `fetch-mock.ts` と上の characterization                                                                                                                                                                                 |
| **T13・T27・T37・T38 の F 層**（PR 3〜） | 偽リモートで 2 端末の流れを通す結合版を 1 本ずつ（test-matrix の「F 層の結合版は偽リモート後」）。観点は、U 層のテストが固定した結果と**同じ結果が通信を通しても出ること**（例: T37 は check_failed の応答を偽リモートで起こし、force の PATCH が 1 回も出ないこと。T38 は空のリモート／中身のあるリモートで最初の Push が通る／止まること。T27 は 2 コミットのスナップショットを本当に読み直して、衝突したリーフだけが置き換わること。T13 は並べ替えだけの Push が metadata.json だけを変えること） | `three-way-merge.test`・`conflict-merge.test`・`conflict-resolve.test`・`conflict-dialog.test`・`git.test`・`sync.test`・`stale-checker.test`・`stale-check-failure.parity.test`・`github-status.characterization.test` |
| **T45 の残り**                           | `checkStaleStatus` の取得失敗の原因別（認証・通信・設定）。U 層で足す                                                                                                                                                                                                                                                                                                                                                                                                                                | `sync.test` の 8 ケース                                                                                                                                                                                                 |
| **競合の特性化（P0 の残り）**            | T01〜T12・T14〜T26・T28〜T36・T39〜T44 は今のまま F 層で書く（優先度・順序は test-matrix のまま）                                                                                                                                                                                                                                                                                                                                                                                                    | —                                                                                                                                                                                                                       |
| **両形式で流す**（PR 8 以降）            | 上の F 層のシナリオを `describe.each(['github','gitlab'])` で GitLabWire にも流す。4 件の結合版も含める（GitLab でも T37 の中止・T38 の Pull 先・T27 の範囲上書き・T13 の手元優先が同じ結果になることの確認）                                                                                                                                                                                                                                                                                        | —                                                                                                                                                                                                                       |

- 4 件の結合版は、**GitHub の挙動を新しく決めるテストではない**（既に U 層で決まっている）。U 層のテストと食い違ったら、結合版でなく実装側の取りこぼしを疑う。
- 録画は `5173cb6` 以降の main で行う（§4 の冒頭）。

---

## 5. リスクと未確認（確認の順序）

### 5.1 最初に実機で確かめるもの（PR 1 のプローブ、この順。手順は付録 A。C5 は必須）

| 順  | ID  | 確かめること                                                                                                                                                            | 結果で変わること                                  |
| --- | --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| 1   | C1  | 保護された既定ブランチに、Commits API の `start_sha`＋`force: true` で書けるか。`force` なしで `start_sha` を付けたときのエラー                                         | Push の方式（§6 の質問 1）。**最大のリスク**      |
| 2   | C2  | 空のプロジェクトに `branch` だけ指定でコミットを作れるか。`empty_repo`・`default_branch` の値                                                                           | 空リポの初期化（1.4）                             |
| 3   | C3  | 全ファイルを削除したコミットのルートのツリーが 200 `[]` か 404 か                                                                                                       | 空 tree の判定（1.4）。誤ると手元のノートが消える |
| 4   | C4  | 既存パスへの `create`、無いパスへの `update`/`delete` のステータスと本文                                                                                                | 偽リモートの忠実さ・エラー文言                    |
| 5   | C5  | 429 を起こしたときの本文、ブラウザから読めるもの（ヘッダは読めないと実測済み）                                                                                          | 1.6 の待ち                                        |
| 6   | C6  | アーカイブ zip の中のパスの形（先頭のディレクトリ名）、BOM・CRLF・不正な UTF-8 のファイルが blob SHA と一致するか、生成に時間がかかる場合の応答                         | 1.6 のまとめ取りが使えるか                        |
| 7   | C7  | raw blob と `encoding: base64` の往復で、BOM・CRLF・不正な UTF-8 が 1 バイトも変わらないか                                                                              | 18・35                                            |
| 8   | C8  | 書いた直後のブランチの読み直しが古い値を返すか                                                                                                                          | 47（#316 の比較材料）                             |
| 9   | C9  | `GET /personal_access_tokens/self` の応答（`expires_at`・`scopes`・`granular_scopes`）                                                                                                     | 期限・スコープの表示                              |
| 10  | C10 | `..` という名前のノートを GitHub と GitLab に Push したときの結果                                                                                                       | 57                                                |
| 11  | C11 | メディア用プロジェクトの作成（同名 2 回目のステータス、グループの namespace に作る権限）                                                                                | 11                                                |
| 12  | C12 | `statistics=true` の `repository_size` が Owner のトークンで読めるか、更新の遅れ                                                                                        | E-1 の容量表示                                    |
| 13  | C13 | ~~Personal access token の接頭辞~~ → **解消**（`glpat-`、公式ドキュメントで確認済み）                                                                                   | プレースホルダ                                    |
| 14  | C14 | 同じ `start_sha` からの 2 つの Commits API を同時に送ったとき（`force` あり・なし）の結果。後着が勝つか、片方が 400 になるか                                            | §1.2 の「後着が勝つ」の前提、T79・R9              |
| 15  | C15 | ツリーの keyset ページ分割: 100 件を超えるツリーで `Link` の `rel="next"` が続くこと、`per_page` の上限（100 を超える値の扱い）、最後のページの形                       | §1.5                                              |
| 16  | C16 | `empty_repo: true` のプロジェクトで、`default_branch` が `null` か何か、`GET /repository/branches/main` のステータス                                                    | §1.4・T38 の空の判定                              |
| 17  | C17 | メディアの表示に使う `GET /projects/:id/repository/files/:file/raw?ref=` の CORS（preflight で `private-token` を許すか）と、private のプロジェクトで認証付きで読めるか | E-2・パリティ表 41                                |
| 18  | C18 | SHA-256 形式のリポジトリを API から見分けられるか（`GET /projects/:id` に形式を示す欄があるか）                                                                         | §5.2 のリスク 12                                  |
| 19  | C19 | Push の直後に、応答の新しいコミット SHA で `GET /repository/tree?ref=<新 SHA>` が読めるか（書いた直後の読み直し）                                                       | 1.8・T77                                          |
| 20  | C20 | `.gitkeep` を `content` 省略の `create` で作れるか（C4 の中で）                                                                                                         | §1.2                                              |
| 21  | C21 | E-2 の Web の raw URL（`…/-/raw/main/{file}`）を、gitlab.com にログイン中のブラウザで開けるか（手で確かめる）                                                           | E-2                                               |

**実施結果（2026-12-10・12-11、詳細は [gitlab-probe-results.md](./gitlab-probe-results.md)）**: 12-10 のトークンは `Repository: Read` が無く読み取り系の一部が 403 `insufficient_granular_scope` だった。12-11 に全権限のトークンで、ブロックされた項目を再実行した。

- **確認済み**: C1（保護ブランチの force は 400 で拒否）、C2・C16（空リポの最初のコミット・`default_branch: "main"`）、C3（空 tree のルートは 200 `[]`）、C4・C20（actions の誤り・順序・`.gitkeep`）、C5（上限 100・429 に CORS あり）、C6（アーカイブ zip の全ファイルが blob SHA と一致）、C7（raw blob が 1 バイトも変わらない）、C8（直後の読み直しは古くならない）、C12・C18（統計・`repository_object_format`）、C14（同時は片方が 400）、C10（GitLab 側のみ。`..` は黙って解決される）、C15（keyset が `Link` で最後まで続く。`per_page=200` も通る）、C17（preflight 許可・認証つき raw が読めてバイト一致）、C19（新しい SHA のツリーが直後に 200）。
- **C9 は確定**（最小権限のトークンで 12-11 に確認。応答の形は §1.9）。`Personal Access Token: Read` が要る。
- **未実施**: C11（一時プロジェクトの作成は今回の条件の外）、C21（手作業）、C10 の GitHub 側（トークンなし）。
- **最小権限（確定）**: 2 本目の最小権限の細粒度トークンで全項目を再実行し、全権限のときと同じ結果だった。必要な権限は §1.9。Branch の Create・Delete は不要。

### 5.2 リスクの一覧

| 順位 | リスク                                                                                                                                                               | 影響                                                                                                                                                             | 対策                                                                                                                                                                                              |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1    | 保護ブランチで `force` が拒否される（**C1 で実測。成立した**）                                                                                                       | GitHub と同じ「後着が勝つ」Push ができない。既定のまま（既定ブランチは自動で保護され `allow_force_push: false`）では Push が全部失敗する                         | §6 の質問 1 の分岐を決める（kako-jun の判断待ち）                                                                                                                                                 |
| 2    | 空 tree・空リポを取り違えて「空の成功」にする                                                                                                                        | 手元のノートが消える                                                                                                                                             | 読めないものを空と推論しない（1.4）。C2・C3 を実機で確定。T75・T78                                                                                                                                |
| 3    | 差分の取りこぼし                                                                                                                                                     | 削除したノートが残る／消したくないものが消える                                                                                                                   | 送る前の検算（1.2）。両ワイヤでファイル集合の一致を確かめる                                                                                                                                       |
| 4    | GitLab.com Free の 1 分 100 回                                                                                                                                       | 初回 Pull・競合の比較で 429                                                                                                                                      | アーカイブ（1.6）。C6 で使えなければ、1 件ずつ＋60 秒待ちだけになり、初回が遅くなる（説明で補う）                                                                                                 |
| 5    | 正規化のリファクタで GitHub が変わる                                                                                                                                 | 決定①に反する                                                                                                                                                    | 通信ゴールデン（§4.2）。P0 の特性化テストを先に入れる                                                                                                                                             |
| 6    | 文言の差し込み漏れで `{provider}` がそのまま出る／GitHub の文が変わる                                                                                                | 見た目の退行                                                                                                                                                     | 差し込みを 1 か所に。GitHub で全キーが今と同じになるテスト                                                                                                                                        |
| 7    | GitLab の API の挙動が版で変わる（例: 17.7 でツリーの `path` が 404 に変わった）                                                                                     | 判定がずれる                                                                                                                                                     | 契約テストを毎回のリリース前に両方で流す                                                                                                                                                          |
| 8    | `api` スコープが全プロジェクトに及ぶ・期限 1 年                                                                                                                      | 利用者の不安・ある日突然 401                                                                                                                                     | 設定画面とガイドで説明。期限の表示                                                                                                                                                                |
| 9    | メディアの容量が減らない                                                                                                                                             | 動画・音声の入れ替えが多い人が 10 GiB に近づく                                                                                                                   | 説明と容量の表示（E-1）                                                                                                                                                                           |
| 10   | `Retry-After` が読めない                                                                                                                                             | 正確な待ち時間を出せない                                                                                                                                         | 60 秒固定（GitHub のセカンダリ制限の既定と同じ）                                                                                                                                                  |
| 11   | GitLab のセットアップ手順のスクリーンショット                                                                                                                        | 2 段階認証のため自動で撮れない                                                                                                                                   | 最初は文章だけの手順で出し、kako-jun が撮ったものを後から足す                                                                                                                                     |
| 12   | SHA-256 形式のリポジトリ                                                                                                                                             | blob SHA の照合が全部ずれる                                                                                                                                      | v1 は対象外と明記する（gitlab.com の既定は SHA-1。接続テストで検出できるかは未確認）                                                                                                              |
| 13   | 今の Push/Pull のアイコン（Ionicons の Octocat＋矢印、`currentColor`）が GitHub のロゴ規定の「マスコットでの代用」「他の図形との組み合わせ」「色の変更」に当たりうる | GitHub から指摘される可能性（GitLab 対応とは無関係の既存の論点）                                                                                                 | 報告のみ。決定①により変えない。見直すなら #370 と一緒に扱う                                                                                                                                       |
| 14   | 保存値の URL 化でキーが変わる（§1.9）                                                                                                                                | 手元のノート・未 Push の変更・同期の基準が見えなくなる。T38 で「一度も同期していない」扱いになり Pull が先になる（データは消えないが、未 Push の変更が見えない） | キーは `getSyncTarget().key` からだけ取る。変換の前後でキーが同じことを単体テストで固定（PR 6a、§2.3）                                                                                            |
| 15   | GitLab の商標ガイドラインがロゴの UI での使用を認めていない。それを承知で tanuki を暫定で使う（kako-jun 決定）                                                       | GitLab から使用の中止を求められる可能性                                                                                                                          | 暫定であることを明記し、#370 で見直す。求められたらアイコンだけ差し替える（出し分けは `provider` 1 か所なので差し替えは小さい）。名前の表示には商標の表記（1.2.2・1.2.3）を文書側で添える（§3.4） |
| 16   | ボタンの幅を増やさない制約で、認識前の 2 つ並べのロゴが約 12px になる                                                                                                | ロゴが判別しにくい。GitLab のコアロゴの最小 20px を下回る                                                                                                        | §3.5 の配分で実画面を確かめる。#370 の見直しに含める                                                                                                                                              |
| 17   | 429 を前段が返して CORS のヘッダが付かない（**C5 で実測。付く。解消**）                                                                                              | （解消）                                                                                                                                                         | 対策不要。§1.6 の 4 の分岐は採らない                                                                                                                                                              |
| 18   | 保存値を URL に書き換えた版をロールバックする                                                                                                                        | 旧版が URL を `owner/repo` として読み、全員の同期が失敗する                                                                                                      | 読みの互換（R1）と書き換え（R2）を別のリリースにする（§3.6）                                                                                                                                      |
| 19   | `settings.repoName` を生のまま使う箇所の置き換え漏れ                                                                                                                 | キーの食い違いで手元のノートが見えない、`lastKnownCommitSha` が記録されず Push が止まり続ける                                                                    | §2.3 の全件一覧・静的検査・`RepoKey` 型・取り違えで落ちるテスト                                                                                                                                   |
| 20   | トークンの権限が足りず、ツリー・ファイル・blob・アーカイブの読み取りだけが 403 `insufficient_granular_scope` になる（実測。細粒度のトークン）                        | 接続テストを `GET /user` にすると 403 を「無効なトークン」と誤読する。Pull が始まらない                                                                          | §1.9。接続テストは `GET /projects/:id`＋ツリー 1 回。`insufficient_granular_scope` を専用文言で出し分け、案内に必要な権限を載せる                                                                 |
| 21   | `..` を含むパスが拒否されず別のパスに解決される（C10 実測。GitLab）                                                                                                  | ノート名・リーフ名が `..` のとき、ファイルが `.agasteer/notes/` の外に作られ、次の Pull で消える                                                                 | `.` と `..` だけの名前を作らせない・読み込まない（`sanitizePathPart`）。GitLab 対応より前に直す                                                                                                   |

---

## 6. kako-jun への質問（本当に迷う点だけ）

**質問 1.（プローブ C1 の結果が「拒否」だった場合だけ）保護ブランチで force が使えないとき**

**実機プローブ C1 の結果は「拒否」だった**（保護ブランチ＝GitLab.com の既定では `force: true` が 400。`allow_force_push` を有効にした場合だけ通る。[gitlab-probe-results.md](./gitlab-probe-results.md)）。この質問に答えが要る。なお `start_sha` なしの通常コミットは、同時に 2 本送ると片方が 400 になる（C14）ので、推奨案の「直前に読み直して、動いていなければ通常コミット」は先頭の比較・更新で守られる。ただし通常コミットは現在の先端に actions を当てるので、読み直しから送信までの間に他端末が進めた場合は、`create` が既存パスに当たって 400 になるか、`update` が新しい先端に当たる（まれ）。

（GitLab のアイコンの質問は kako-jun の決定で解消した。§3.5・#370）

- 推奨: **force を使わず、送る直前にブランチの先端をもう一度読み、読み取り時（H0）から動いていたら Push を中止して、いつもの「リモートが進んでいる」流れ（比較→自動マージかダイアログ）に回す**。設定の手間は増えない。残る差は「最後の読み直しから書き込みまでの 1 往復の間に、別の端末が Push した」ときだけで、そのときは GitHub では後着が勝つところ、GitLab では両方の変更が混ざる（まれ。データは失われない）。
- 代案: セットアップの手順に「既定ブランチの保護設定で Allowed to force push をオンにする」を足す。GitHub と完全に同じ挙動になるが、利用者の手順が 1 つ増え、オフのままだと Push が全部失敗する。

---

## 付録 A. 実機プローブ（段階の 1 段目・PR 1）の手順書

設計書の「未確認」を、GitLab の検証用プロジェクトで 1 回ずつ確かめるための手順。契約テスト（§4.3）とは別物で、毎回は流さない。結果は PR 1 の本文に表で貼り、§5.1・パリティ表の「未確認」を書き換える。

### A.1 対象と前提

- GitLab: `kako-jun/agasteer-test`（gitlab.com、private、作成済み）。**既定ブランチには書かない**。書き込みはすべて、プローブが作る `probe-<日時>-<乱数>` ブランチと、プローブが作って消す一時プロジェクトだけで行う。
- GitHub: `kako-jun/agasteer-test`（private、既存）。C10 の比較のためだけに使い、同じく `probe-…` ブランチだけに書く。
- 実行: `scripts/probe/gitlab-probe.mjs`（Node 20 以上、依存は既存の `jszip` だけ。ビルド・`npm test` には含めない）。ブラウザでなく Node から叩くので、ブラウザ固有の制約（CORS・読めるヘッダ）は、上の「実測済みの事実」の結果を使う。リクエストには、アプリと同じ条件にするため公開オリジンの `Origin` ヘッダを付ける。
- 開始時に両方の既定ブランチの先端 SHA を記録し、終了時に変わっていないことを確かめる（変わっていたら失敗として報告）。

### A.2 必要なトークン（最小権限・短い期限）

| 同期先 | 種類                                                                               | 権限                                                                                       | 期限                 | 理由                                                                                                                                                                                                                                                                            |
| ------ | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GitLab | Personal access token（kako-jun のアカウントで作る。名前 `agasteer-probe-<日付>`） | スコープ `api` だけ                                                                        | 作った翌日〜7 日以内 | Commits API の書き込み・保護ブランチ API・一時プロジェクトの作成と削除・`personal_access_tokens/self` に要る。`read_api` では書けず、`write_repository` は API に使えない。PAT はプロジェクト単位に絞れないので、**期限を短くして、終わったらすぐ失効させる**ことで範囲を抑える |
| GitHub | Fine-grained personal access token                                                 | Repository access: `kako-jun/agasteer-test` だけ。Contents: Read and write、Metadata: Read | 7 日以内             | C10 の比較だけ                                                                                                                                                                                                                                                                  |

### A.3 トークンの渡し方（リポにも履歴にも残さない）

- 環境変数で渡す: `AGASTEER_PROBE_GITLAB_TOKEN`・`AGASTEER_PROBE_GITLAB_PROJECT`（`kako-jun/agasteer-test`）・`AGASTEER_PROBE_GITHUB_TOKEN`・`AGASTEER_PROBE_GITHUB_REPO`（`kako-jun/agasteer-test`）。
- 入れ方（zsh）: `read -rs 'AGASTEER_PROBE_GITLAB_TOKEN?GitLab token: '` → `export AGASTEER_PROBE_GITLAB_TOKEN`（GitHub も同じ）。画面に出ず、シェルの履歴にも残らない。
- 注意: 環境変数は、同じユーザーの別のプロセスからは `/proc/<pid>/environ` で読める（Linux）。プローブは自分だけが使う機械で走らせ、終わったらすぐ `unset` して失効させる。共有の機械では走らせない。
- **しないこと**: `.env` などのファイルに書く、コマンドの引数に書く（`ps` と履歴に出る）、URL に入れる（`?private_token=` は使わない。ヘッダ `PRIVATE-TOKEN` だけ）、Issue・PR・チャットに貼る。
- スクリプトは、トークンを出力しない。リクエストの記録はメソッド・パス・ステータス・必要なフィールドだけを出し、ヘッダは出さない。応答本文はそのまま出さない（利用者名やメールが含まれうるため、表に要る値だけを取り出す）。結果は標準出力だけに出し、ファイルに書かない。
- 終わったら `unset AGASTEER_PROBE_GITLAB_TOKEN AGASTEER_PROBE_GITHUB_TOKEN` し、両方のトークンを Web 画面で失効させる。

### A.4 確かめる項目（設計書の「未確認」全件）

各項目は独立に失敗してよい（1 つの失敗で残りを止めない）。結果は「リクエスト・ステータス・取り出した値・結論」の 1 行にする。

| ID                                  | 手順                                                                                                                                                                                                                                                                                                                   | 記録すること                                                                                          | 反映先                                   |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| C1 保護ブランチの force             | probe ブランチを作り、保護ブランチ API で **`allow_force_push: false`（GitLab の既定）** で保護。ふつうのコミットで先端を X に進めたあと、X の 1 つ前（H0）を `start_sha` にして `force: true` で Commits API。続けて `force` なしで同じ。次に `allow_force_push: true` に変えて両方をもう一度。最後に保護を外して同じ | 各組のステータス・本文の `message`・ブランチの先端がどうなったか                                      | §1.2・§6 の質問 1・パリティ表 25・29・44 |
| C2 空のプロジェクトの最初のコミット | 一時プロジェクト `agasteer-probe-empty-<日時>`（private、README なし）を作る。`GET /projects/:id` の `empty_repo`・`default_branch` を読む。`start_sha` なしで `branch: main` に `.gitkeep` と `.agasteer/notes/x.md` を `create` する Commits API。もう一度 `GET /projects/:id`                                       | ステータス、コミット後の `empty_repo`・`default_branch`                                               | §1.4・T75                                |
| C16 空のプロジェクトの読み取り      | C2 のコミットの前に `GET /repository/branches/main`・`GET /repository/tree`                                                                                                                                                                                                                                            | ステータスと本文の形                                                                                  | §1.4・T38 の空の判定                     |
| C3 空のツリー                       | probe ブランチで全ファイルを `delete` するコミットを作り、`GET /repository/tree?ref=<SHA>`（`path` なし）と `GET /repository/commits/<SHA>`                                                                                                                                                                            | 200 `[]` か 404 か                                                                                    | §1.4・T78                                |
| C4 actions の誤り・順序・`.gitkeep` | 既にあるパスへ `create`、無いパスへ `update`・`delete`。1 コミットの中で「`a.md` を `delete` → `a.md/x.md` を `create`」と、その逆順を送る（actions を順に当てるか）。大文字小文字だけのリネーム（`delete Memo.md` → `create memo.md`）。`content` を省いた `.gitkeep` の `create`（C20）                              | ステータス・`message`・できたツリー                                                                   | §1.2・偽リモートの GitLabWire（§4.1）    |
| C6 アーカイブ                       | probe ブランチに BOM 付き・CRLF・不正な UTF-8（`encoding: base64`）・日本語名・絵文字名のファイルを置き、`GET /repository/archive.zip?sha=<SHA>&path=.agasteer/notes`。展開して各ファイルの Git blob SHA を計算し、ツリーの `id` と比べる。生成に時間がかかる応答（ステータス）も記録                                  | 先頭のディレクトリ名、一致しないファイル、ステータス・所要時間                                        | §1.6                                     |
| C7 raw の往復                       | C6 のファイルを `GET /repository/blobs/:sha/raw` で読み、送ったバイト列と比べる                                                                                                                                                                                                                                        | 1 バイトでも違えば失敗                                                                                | パリティ表 18・35                        |
| C8 書いた直後の読み直し             | probe ブランチにコミットした直後から `GET /repository/branches/:b` を 20 回（間隔 0・100・500 ms）                                                                                                                                                                                                                     | 古い SHA を返した回数                                                                                 | パリティ表 47・T77                       |
| C9 トークン自身の情報               | `GET /personal_access_tokens/self`                                                                                                                                                                                                                                                                                     | `expires_at`・`scopes` があるか（値は出さず、有無と型だけ）                                           | §1.9                                     |
| C10 `..` という名前のノート         | GitLab と GitHub の probe ブランチに、アプリと同じパスの組み立てで `..` という名前のノートの中のリーフを書く（GitHub はアプリと同じ tree POST、GitLab は Commits API）                                                                                                                                                 | 両方のステータス                                                                                      | 1.11 の D-57                             |
| C11 メディア用プロジェクト          | `agasteer-test-media-probe-<日時>` を `POST /projects` で 2 回作る                                                                                                                                                                                                                                                     | 2 回目のステータス・`message`                                                                         | パリティ表 11・E-2                       |
| C12 容量の統計                      | `GET /projects/:id?statistics=true` を C6 の前後で                                                                                                                                                                                                                                                                     | `statistics.repository_size` の有無と、更新までの遅れ（取れる範囲で）                                 | E-1                                      |
| C14 同時の Push                     | 保護なしの probe ブランチで、同じ `start_sha` から 2 つの Commits API を同時に（`force: true`）。次に `force` なしで同じ                                                                                                                                                                                               | 両方のステータス、最後の先端がどちらか                                                                | §1.2・T79                                |
| C15 ページ分割                      | probe ブランチに小さなファイル 250 件を 1 コミットで置き、`recursive=true&pagination=keyset&per_page=100` で最後まで読む。`per_page=200` も試す                                                                                                                                                                        | ページ数、`Link` の形、`per_page` の実際の上限、最後のページ                                          | §1.5                                     |
| C17 メディアの raw                  | probe ブランチに小さな画像を置き、`OPTIONS`（`Access-Control-Request-Headers: private-token`）と `GET /repository/files/:file/raw?ref=<ブランチ>` を `Origin` 付きで                                                                                                                                                   | preflight の許可、200 と本文のバイト一致、ACAO                                                        | E-2・41                                  |
| C18 SHA-256 の見分け                | `GET /projects/:id` の応答のキーの一覧から、オブジェクト形式を示す欄を探す（値は出さない）                                                                                                                                                                                                                             | 欄の有無と名前                                                                                        | リスク 12                                |
| C19 書いた直後のツリー              | C8 の各回で、POST の応答の `id` を `ref` にしてツリーを読む                                                                                                                                                                                                                                                            | 200 になるまでの回数                                                                                  | 1.8                                      |
| C21 Web の raw URL                  | 手で: probe ブランチの画像の `https://gitlab.com/…/-/raw/<ブランチ>/<file>` を、ログイン中のブラウザで開く                                                                                                                                                                                                             | 表示できたか                                                                                          | E-2                                      |
| C5 429（**必須**・最後に）          | `GET /projects/:id` を 1 分に 150 回まで、`Origin` 付きで送り、429 が出たら止める。429 が出るまでの回数を数える                                                                                                                                                                                                        | 実際の上限（回数）、429 の本文、**429 の応答に `Access-Control-Allow-Origin` が付くか**、読めるヘッダ | §1.6 の 4・リスク 17                     |

- C5 はそのトークンの持ち主の API を約 1 分止めるので、最後に走らせ、そのあと 2 分待ってから後始末に入る（後始末の API が 429 にならないように）。
- C13 は公式ドキュメントで解消済み（`glpat-`）なので走らせない。

### A.5 後始末

- スクリプトは作ったもの（ブランチ・保護設定・一時プロジェクト）を一覧で持ち、`finally` で逆順に消す: 保護を外す（`DELETE /protected_branches/:name`）→ ブランチを消す → 一時プロジェクトを消す（`DELETE /projects/:id`。gitlab.com で削除が遅延される設定かどうかは**未確認**。遅延されたら、その旨と残ったプロジェクト名を出力する）→ GitHub の probe ブランチを消す（`DELETE /git/refs/heads/probe-…`）。
- 消せなかったものは最後に一覧で出す（手で消す）。
- 両方の既定ブランチの先端 SHA が開始時と同じことを確かめる。
- 環境変数を `unset` し、両方のトークンを Web 画面で失効させる。作業コピーに何も増えていないこと（`git status`）を確かめる。

### A.6 結果の使い方

- PR 1 の本文に A.4 の表を、結果の列を埋めて貼る。設計書の §5.1・パリティ表の「未確認」を、結果に合わせて「確認済み」に書き換える（同じ PR）。
- **（2026-12-10 の実施結果）C1 は「保護ブランチでは force が拒否される」だった。§6 の質問 1 を kako-jun に聞く。**C2・C3・C16 が §1.4 の想定と違えば、空の判定の規則を直してから PR 8 に進む（T38 の安全に直結するため）。
