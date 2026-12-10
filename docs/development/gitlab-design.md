# GitLab 対応の設計書（#360 第2段階）

Issue #360「GitLab を同期先に選べるようにする」の第2段階の設計。**実装コードはまだ変えていない。**

- 前提資料: [gitlab-parity.md](./gitlab-parity.md)（パリティ表・全 52 行）、[gitlab-wording-inventory.md](./gitlab-wording-inventory.md)（GitHub 限定の文言）、[test-matrix.md](./test-matrix.md)（回帰テストの棚卸し・偽リモートの設計案）、Issue #360 の全コメント。
- 作成日: 2026-12-10。コードは第1段階（HostingProvider、#361）マージ後の main（`efc1887`）。
- GitLab 側の根拠は公式ドキュメント（docs.gitlab.com）と、**認証なしで行った gitlab.com への実測**（下の「実測済みの事実」）。実トークンでの接続はしていない。確かめられなかったことは「未確認」と書いた。

## 0. 守る決定（kako-jun）

| #   | 決定                                                                          | この設計での扱い                                                                                                   |
| --- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| ①   | GitHub で動いている現在の挙動が仕様。変えない                                 | GitHub の通信（URL・メソッド・本文・順序）を録画した「ゴールデン」を先に作り、以後の全 PR で一致を確かめる（§4）   |
| ②   | GitLab は GitHub との体感差が出ないことが最優先。差が出る点だけ設定画面で説明 | 各行に「体感差」の列を置き、差が出るものだけ画面で説明する（§3）                                                   |
| ③   | テスト用リポを GitHub・GitLab の両方に置き、同じシナリオを両方で流す          | 偽リモート（GitHub 形式・GitLab 形式）と実機の契約テスト（両方の agasteer-test）を、同じシナリオで引数化する（§4） |
| ④   | GitHub 限定に読める文言を残さない                                             | 文言に同期先名を差し込む。GitHub を選んでいる人には今と同じ文字列が出ることをテストで確かめる（§3.3）              |
| ⑤   | 迷うもの以外は Claude の推奨で進める                                          | 本当に迷う点だけ §6 に置いた                                                                                       |

## 実測済みの事実（2026-12-10、gitlab.com、認証なし）

公開プロジェクト（gitlab-org/gitlab-foss）に、`Origin` ヘッダを付けて curl で確かめた。

| 項目                                                                   | 結果                                                                                                                                                                                                                                                                                                                                                                                           | 効く行         |
| ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------- |
| CORS（`/api/v4`）                                                      | `Access-Control-Allow-Origin: *`。preflight は `private-token, content-type` と GET/HEAD/POST/PUT/PATCH/DELETE を許可（親タスクの実測と一致）                                                                                                                                                                                                                                                  | 3・4           |
| **ブラウザから読める応答ヘッダ**（`Access-Control-Expose-Headers`）    | `Link, X-Total, X-Total-Pages, X-Per-Page, X-Page, X-Next-Page, X-Next-Page-Token, X-Prev-Page, X-Gitlab-Blob-Id, X-Gitlab-Commit-Id, X-Gitlab-Content-Sha256, X-Gitlab-Encoding, X-Gitlab-File-Name, X-Gitlab-File-Path, X-Gitlab-Last-Commit-Id, X-Gitlab-Ref, X-Gitlab-Size, X-Request-Id, ETag, X-Streaming-Format`。**`Retry-After`・`RateLimit-*` は含まれない＝ブラウザからは読めない** | 15・20・45     |
| ツリー取得の `ref` にコミット SHA                                      | `GET …/repository/tree?ref=<40桁SHA>` → **200**（パリティ表 行 13 の未確認が解消）                                                                                                                                                                                                                                                                                                             | 13・24         |
| 存在しない SHA・壊れた SHA・存在しないブランチ・存在しないプロジェクト | tree・commit・branch・project いずれも **404**                                                                                                                                                                                                                                                                                                                                                 | 8・22・24・50  |
| 存在しない `path` のツリー                                             | 404（ドキュメントどおり）                                                                                                                                                                                                                                                                                                                                                                      | 14             |
| keyset のページ分割                                                    | `pagination=keyset&per_page=100&recursive=true` で `Link: <…page_token=…>; rel="next"` が返る（ヘッダは読める）                                                                                                                                                                                                                                                                                | 15・52         |
| raw blob                                                               | `GET …/blobs/:sha/raw` → 200、`Cache-Control: … no-store, no-cache`、ACAO `*`。`…/blobs/:sha`（`/raw` なしの誤記）は 308                                                                                                                                                                                                                                                                       | 18・19・23     |
| ファイルの HEAD                                                        | `HEAD …/files/README.md?ref=master` → 200、`X-Gitlab-Blob-Id`・`X-Gitlab-Size`                                                                                                                                                                                                                                                                                                                 | 20             |
| アーカイブ                                                             | `GET …/repository/archive.zip?sha=<SHA>&path=<dir>` → 200、`application/zip`、ACAO `*`                                                                                                                                                                                                                                                                                                         | 19・24（追加） |
| GitLab.com のレート制限（ドキュメント）                                | 認証済み Free: **1 分 100 回**・1 時間 5,000 回。アーカイブ 1 分 5 回。repository files API は IP とパスごとに 1 分 500 回                                                                                                                                                                                                                                                                     | 46             |
| Commits API の `force`（ドキュメント）                                 | 「`start_branch` か `start_sha` を基にした新しいコミットで `branch` を上書きする」。`start_sha` は 40 桁必須。保護ブランチとの関係は**記載なし**                                                                                                                                                                                                                                               | 25・29・44     |

---

## 1. 方式の決定

### 1.1 全体の形

第1段階の `HostingProvider` は「リクエストの組み立て」だけを抽象化し、応答の形（`object.sha`・`tree.sha`・`truncated`・ステータスの意味）は GitHub のまま上の層に漏れている。GitLab は手順そのものが違う（Push が 1 リクエスト、tree SHA が無い、ページ分割）ので、**手順の単位でプロバイダを分ける**。

- **低水準（今の `HostingProvider`）**: GitHub 実装はそのまま残す。GitLab 用に別の低水準インターフェースは作らない。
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

- **リネーム・移動**: `delete`＋`create` にする。`move` は v1 では使わない（送るバイト数は増えるが、取り違えの余地が無い。後で `move`＋`previous_path` の最適化を足しても結果の tree は同じ）。
- **複数ファイル**: 1 コミットに全部入れる。GitHub と同じく 1 Push＝1 コミット。
- **変更ゼロ**: 今の `hasAnyChanges` の早期 return をそのまま通る（空コミットは作らない）。
- **mode**: GitHub は作り直すエントリを `100644` で書く。GitLab は `update` で mode を変えない。`.agasteer/` 配下に実行属性のファイルがある場合だけ差が残る（アプリはそういうファイルを作らない。差は記録だけして対処しない）。
- **送る前の自己検査**: 「H0 の tree ＋ actions ＝ 目標の tree」を、送る直前に純関数で検算し、合わなければ送らずに失敗にする（差分の取りこぼしで削除漏れのゴミが残るのを防ぐ。パリティ表 行 27）。この純関数は単体テストで固定する。
- **サイズ**: 20MB を超えるリクエストは 30 秒に 3 回まで、上限は 300MB（ドキュメント）。ノートの Push が 20MB を超えるのは稀で、超えても連打しない限り当たらない。
- **作者**: `author_name`/`author_email` は付けない（GitLab ではトークンの持ち主になる）。GitHub の `agasteer@users.noreply.github.com` は GitHub 専用のドメインなので持ち込まない。履歴上の見分けはコミットメッセージ（今と同じ文言）でつく。アプリの動作には影響しない。

**採らなかった案**: `force` を付けず、ブランチの先端に積む（パリティ表の初期案）。他端末のコミットを消さない点では安全だが、(1) 読み取り後に他端末が新しいノートを足すと、ファイルはあるのに metadata.json（後着が上書き）に載らない状態が生まれ、ID が読むたびに変わる（untracked）、(2) Push した端末の手元にそのファイルが無いのに、手元の「最後に同期したコミット」は最新になるので、誰も気づかない。GitHub には無い状態を GitLab だけに作るので採らない。

**保護ブランチ**: GitLab は既定ブランチを既定で保護する。保護ブランチは force push 禁止が既定（UI のトグルは「Allowed to force push」）。**Commits API の `force` がこの保護に止められるかはドキュメントに無い（未確認・最優先で実機確認、§5 の C1）**。止められる場合の扱いは §6 の質問 2。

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

### 1.4 空リポジトリ・空 tree

- **空リポの判定**: GitLab は `GET /projects/:id` の `empty_repo` で決める（Push も Pull も最初にこの応答を読むので、リクエストは増えない）。`empty_repo: false` なのにブランチが 404 なら、空とは見なさず失敗（E-1005）にする。GitHub は 404/409 を空とみなすが、GitLab でブランチ名の誤りや権限不足を空扱いにすると、Pull が「空の成功」を返して手元が消えうるので、確かな方だけを使う。GitHub 側は変えない。
- **空リポへの最初の Push**: GitHub は `.gitkeep` だけの初期コミット → 本体のコミットの 2 つを作る。GitLab は `start_sha` も `force` も付けずに `branch`＝`default_branch ?? 'main'` へ 1 コミットで、**ルートの `.gitkeep` を含めた**全ファイルを `create` する。できあがるファイルの集合は GitHub と同じ（契約テストで両方の最終ファイル一覧を比べられる）。空リポにコミットを作れるかはドキュメントに無い（未確認、§5 の C2）。作れなかった場合は、空リポを検知した時点で「README 付きで作り直すか、何かファイルを 1 つ置いてください」と出す（初回だけの体感差）。
- **全ファイルを削除したあとの空 tree**: GitHub は空 tree SHA（`4b825dc…`）で判定している。GitLab は SHA を返さないので、**ルート（`path` なし）を `ref=<コミット SHA>` で読み、200 で 0 件のときだけ空**とする。404 は空と推論せず失敗にする（#326・#332 の「読めないのに空扱い」で手元が消える事故を GitLab で再現させない）。空 tree のコミットでルートが 200 `[]` になるかは未確認（§5 の C3）。もし 404 が返るなら、`GET /repository/commits/:sha` が 200 であることを確かめた場合に限り空とする。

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
  - 理由: 独自スキーム（`agasteer-media:`）は、ノートの Markdown を GitLab の Web 画面や他のビューアで見たときに画像として扱われない。Web の raw URL の形なら、GitLab にログイン中のブラウザで開けば表示できる見込みがある（未確認。表示できなくても、private の GitHub と同じ条件）。
  - `/-/raw/` が「プロジェクトのパス」と「ブランチ以降」の区切りになるので、サブグループ（複数階層）でも一意に解析できる。
  - ブランチのセグメントは GitHub と同じく `main` 固定で、取得には使わない（#264 の契約をそのまま持ち込む。取得は既定ブランチ追従）。
- **判別と共存**: URL のホストで決める。`raw.githubusercontent.com` → GitHub、`gitlab.com` → GitLab。それ以外は今と同じく「メディアではない」。解析した URL は、**そのプロバイダのトークンが設定されているときだけ**認証付きで取りに行く（トークンを別のホストへ送らない）。設定はプロバイダごとにトークンを持つ（§3.1）ので、GitHub から GitLab へ移ったあとも、ノート内に残った GitHub の URL は GitHub のトークンで表示できる。トークンが無ければ今の「未設定」と同じ表示。
- **厳格な正規表現**（GitLab 版）: `^https://gitlab\.com/((?:SEG/)+SEG-media)/-/raw/main/(FILE)$`。`SEG` は GitLab のパスの文字 `[A-Za-z0-9_.-]+`（`.` だけのセグメントは拒否）、`FILE` は今と同じ。スキャン用（孤児検出・ZIP の書き出しと取り込み）は GitHub と GitLab の 2 つのパターンを両方かける。
- **取得**: Web の raw URL は叩かない（Cookie 前提で CORS も通らない見込み）。`GET /projects/:id/repository/files/:file/raw?ref=<既定ブランチ>` に読み替える（GitHub が raw URL を Contents API に読み替えているのと同じ）。MIME は今と同じく拡張子から決める（応答の `Content-Type` は使わない。実測で raw は `text/plain` が返る）。
- **メディアリポの名前**: `{notes のパス}-media`（同じ namespace）。作成は `POST /projects`（`name`・`path`・`namespace_id`＝ノートのプロジェクトの `namespace.id`・`visibility: private`・`initialize_with_readme: true`）。作成が失敗したら、ステータスによらず `GET /projects/:id` で存在を確かめ、あれば成功扱い（今の「422＝並行作成なので成功」の代わり）。

#### E-3 tree POST の 422 再送と ref の force 付け替え

- **再送しない**（kako-jun の既定案どおり）。GitLab の Push は 1 リクエストで、失敗したら今と同じ失敗の表示になり、次の手動 Push か自動 Push の周期でやり直される。
- **安全性**: 失敗の応答が返った場合、ブランチは動いていないか（拒否）、動いていても中身は自分の目標の tree（`start_sha`＋`force` なので、成功したなら必ず「H0＋自分の差分」）。応答が届かなかった（タイムアウト・回線断）場合は、GitHub の「PATCH の応答が途切れた」場合と同じ状態になり、次の stale 判定で `stale-dirty` → ハング復旧（R6）→ 比較でリモートと手元が同じ内容なので自動で解決（test-matrix の決定表 C05・C06）。どちらも GitHub と同じ経路・同じ見え方で、データは失われない。
- **体感**: GitHub で 422 が 1 回だけ出て再送で通るケース（原因未確定、#326）は、GitLab では「1 回失敗して次の周期で通る」になる。GitLab で同じ種類の一時的な失敗が起きるかはわからないので、失敗の応答本文の先頭を診断ログ（新しい種別 `commit-failed`）に残す。もし頻発するなら、`start_sha`＋`force` は同じ内容で送り直しても結果の tree が同じになる（冪等）ので、GitHub と同じ「1 回だけ再送」を後から安全に足せる。
- **ref の force 付け替え**: Push では 1.2 の `start_sha`＋`force` で同じ結果を得る。メディアの畳み込みは E-1 のとおり行わない。

### 1.8 ref 検証（#316 系）・stale 診断

- ref 検証: Push 成功後、`GET /repository/branches/:b` の `commit.id` と、POST の応答の `id` を比べて `ref-verify` に記録する（記録専用、Push の成否に影響しない。今の `recordRefVerification` を `SyncRemote.verifyHead` 経由にする）。
- stale 診断: `GET /repository/commits/:sha` の `parent_ids[0]` と `committed_date` を、今の `parents[0].sha`・`committer.date` と同じ欄に入れる。
- 書いた直後に古い値が返るか（#316 の GitLab 版）は、契約テスト T77 で両方を同じ回数読んで比べる（失敗にはしない、観測だけ）。

### 1.9 認証・指定・保存キー

- **トークン**: Personal access token、スコープ `api`（`read_api` では書けない。`write_repository` は API に使えない）。ヘッダは `PRIVATE-TOKEN`（preflight の許可を実測済み）。URL には載せない。Project/Group access token も同じヘッダで動くが、GitLab.com では Premium 以上なので案内は Personal access token にする。
- **期限**: 最長 1 年（既定）。接続テストのときに `GET /personal_access_tokens/self` で `expires_at` と `scopes` を読み、期限の日付と、`api` が無いことを表示する（この API の応答の形は未確認、§5 の C9。読めなければ表示しないだけ）。
- **保存**: トークンは今の GitHub トークンと同じ所（`localStorage` の `settings`）に同じ扱いで置く。安全度を変えない。
- **ホスト**: v1 は gitlab.com だけ（設定欄を出さない）。セルフホストは、インスタンスごとに CORS・版・レート制限が違い、体感を保証できないため。ただし保存キー・URL の判定・設定の形はホストを含めて作り、後から足すときに移行を要らなくする。
- **プロジェクトの指定**: `namespace/…/project`（2 階層以上。サブグループ可）。各セグメントは `[A-Za-z0-9_.-]+`、空のセグメント・先頭末尾の `/` は不可。API では全体を `encodeURIComponent` して `:id` に入れる（`/`→`%2F`）。数値 ID は受け付けない（URL の判定と保存キーに使えないため）。
- **ブランチ名**: GitHub と同じく、プロジェクトの `default_branch`（無ければ `main`）。ブランチ名も URL に入れるときはエンコードする。
- **ローカル保存のキー**（パリティ表 行 51）: GitHub は今の `owner__repo` のまま（変えない）。GitLab は `gitlab.com~group~sub~project`（ホスト＋`/` を `~` に置換）。`~` は GitHub にも GitLab のパスにも使えない文字なので、GitHub のキーとも、GitLab の別のプロジェクトとも衝突しない。

### 1.10 パリティ表 全 52 行の採用方式

「体感差」: なし＝利用者から見て同じ／説明＝画面か文書で説明する差がある／内部＝利用者には見えない違い。

| #   | 機能                   | GitLab での採用方式                                                                                              | 理由                                                                        | 体感差                       |
| --- | ---------------------- | ---------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- | ---------------------------- |
| 1   | トークンの種類         | Personal access token を案内（他の種類も同じヘッダで動く）                                                       | Free で作れるのは PAT だけ                                                  | 説明（ガイド）               |
| 2   | スコープ               | `api` 必須。接続テストで不足を表示                                                                               | 書き込める最小スコープが `api`                                              | 説明（全プロジェクトに及ぶ） |
| 3   | CORS                   | ブラウザから直接（実測で許可）                                                                                   | サーバーなしの前提が保てる                                                  | なし                         |
| 4   | 認証ヘッダー           | `PRIVATE-TOKEN`                                                                                                  | preflight の許可を実測済み。Bearer は未実測                                 | なし                         |
| 5   | 期限                   | 接続テストで期限日を表示。401 の文言に期限切れの可能性                                                           | 最長 1 年で必ず切れる                                                       | 説明                         |
| 6   | ホスト                 | v1 は gitlab.com 固定。データはホストを含めて設計                                                                | セルフホストの体感を保証できない                                            | 説明（対応範囲）             |
| 7   | 指定形式               | `namespace/…/project`。全体をエンコード                                                                          | サブグループ対応                                                            | 説明（入力例）               |
| 8   | 接続テスト             | `GET /user` → `GET /projects/:id`。404 は「見つからないか、権限がありません」                                    | GitLab は権限なしを 404 で隠す                                              | 文言のみ                     |
| 9   | 既定ブランチ           | `default_branch ?? 'main'`                                                                                       | GitHub と同じ規則                                                           | なし                         |
| 10  | ブランチ名             | Push と Pull で同じ値                                                                                            | 今と同じ                                                                    | なし                         |
| 11  | リポ作成（メディア）   | `POST /projects`（ノートと同じ namespace、private、README 付き）。失敗時は存在を再確認                           | 「同名あり」のステータスに依存しない                                        | なし                         |
| 12  | HEAD                   | `branches/:b` の `commit.id`                                                                                     | 対応する API                                                                | なし                         |
| 13  | commit → tree          | 不要化。ツリーを `ref=<コミット SHA>` で直接読む                                                                 | 実測で SHA を ref に取れる                                                  | なし                         |
| 14  | 空 tree                | ルートを SHA 指定で読み、200 で 0 件のときだけ空                                                                 | 読めないものを空と推論しない                                                | なし（要実機 C3）            |
| 15  | ツリー全件             | keyset・100 件ずつ最後まで。失敗は全体失敗、10 万件で打ち切り扱い                                                | 完全性の規律を保つ                                                          | なし（大きいと少し遅い）     |
| 16  | エントリの形           | `id` を `blobSha` に正規化                                                                                       | 上の層を共通にする                                                          | 内部                         |
| 17  | blob SHA               | 同じ算法（SHA-1）。SHA-256 形式のリポは非対応                                                                    | Git の定義どおり                                                            | なし                         |
| 18  | blob 取得              | `blobs/:sha/raw` のみ（JSON 版は使わない）                                                                       | JSON 版は UTF-8 に変換され SHA 照合が壊れる                                 | なし                         |
| 19  | 本文取得（Pull）       | 30 件以下は raw blob、超えたらアーカイブ（1.6）                                                                  | レート制限 1 分 100 回                                                      | なし                         |
| 20  | 単一ファイルの確認     | `HEAD files/:path?ref=` の `X-Gitlab-Blob-Id`                                                                    | 本文なしで軽い。ヘッダは読める（実測）                                      | なし                         |
| 21  | pushCount              | tree の metadata.json の `id` を raw blob で                                                                     | 同じコミットから読む規律                                                    | なし                         |
| 22  | 空リポ判定             | `empty_repo` で決める。ブランチ 404 だけでは空としない                                                           | 誤判定で手元が消えるのを防ぐ                                                | なし                         |
| 23  | キャッシュ回避         | `cache: 'no-store'` を維持。`?t=` は付けない（SHA 固定の取得なので不要）                                         | 安全側                                                                      | なし                         |
| 24  | スナップショット       | SHA 指定のツリー＋raw blob／アーカイブ。`notFound` はツリー 404 かつコミット 404                                 | 3 方向マージの入力を同じ形に                                                | なし                         |
| 25  | Push 全体              | Commits API 1 回（`start_sha`＝H0、`force: true`、差分の actions）                                               | GitHub と同じ結果（1.2）                                                    | なし（要実機 C1）            |
| 26  | 差分送信               | 変わらないファイルは送らない                                                                                     | SHA 再利用と同じ                                                            | なし                         |
| 27  | 削除・リネーム         | 2 つの接頭辞の範囲で delete＋create。送る前に検算                                                                | 取りこぼしでゴミが残らない                                                  | なし                         |
| 28  | `.gitkeep`             | `create`（content なし）                                                                                         | 空ファイル                                                                  | なし                         |
| 29  | 親指定・force          | `start_sha`＋`force`（後着が勝つ。GitHub と同じ）                                                                | 決定①                                                                       | なし                         |
| 30  | 進捗 5 段階            | 5・4 は今と同じ時点、3 は POST の直前、2 と 1 は応答受信後に続けて通知                                           | 表示の段数を変えない                                                        | なし                         |
| 31  | 422 再送               | 再送しない（E-3）                                                                                                | commit 作成はブランチを動かす                                               | ほぼなし（E-3）              |
| 32  | 空リポの初期化         | 1 コミットでルートの `.gitkeep` ごと作る                                                                         | 最終のファイル集合を GitHub と揃える                                        | なし（要実機 C2）            |
| 33  | 作者                   | 指定しない                                                                                                       | GitHub 専用ドメインを持ち込まない                                           | 内部（履歴の表示だけ）       |
| 34  | 旧 `saveToGitHub`      | GitLab では実装しない                                                                                            | 本線で使っていない                                                          | なし                         |
| 35  | Base64                 | 全 action で `encoding: base64`、取得は raw                                                                      | 改行・文字コードを変えない                                                  | なし                         |
| 36  | パスのエンコード       | URL に入る値（プロジェクト・ブランチ・ファイル）はプロバイダの中で一元的にエンコード。actions の JSON はそのまま | 呼び出し側に漏らさない                                                      | なし                         |
| 37  | サイズ上限             | 今の上限（メディア 100MB）のまま。20MB 超は直列のアップロード列で自然に間隔が空く                                | GitLab の 300MB 以内                                                        | 大きな添付が続くと待つ       |
| 38  | メディアのアップロード | Commits API の `create` 1 件（応答にコミット ID がある）。失敗時は HEAD で存在確認し、あれば成功                 | Files API は応答にコミット SHA が無い。「同名あり」のステータスに依存しない | なし                         |
| 39  | メディアの削除         | Commits API の `delete`                                                                                          | アップロードと揃える                                                        | なし                         |
| 40  | メディア一覧           | 非 recursive のツリーを keyset で最後まで                                                                        | 20 件で黙って切れるのを防ぐ                                                 | なし                         |
| 41  | メディアの表示         | `files/:file/raw?ref=<既定ブランチ>`。MIME は拡張子から                                                          | 既定ブランチ追従（#264 と同じ）                                             | なし                         |
| 42  | メディア URL           | `https://gitlab.com/{ns…}/{project}-media/-/raw/main/{file}`（E-2）                                              | GitHub の形式を壊さず共存                                                   | 内部                         |
| 43  | 履歴の畳み込み         | 無効化＋設定画面で説明と容量（E-1）                                                                              | API が無い                                                                  | **説明**                     |
| 44  | 保護ブランチ           | force が止められるかを最初に実機確認。止められたら §6 の質問 2                                                   | ドキュメントに無い                                                          | 結果次第                     |
| 45  | レート制限の判定       | 429 のみ。待ち時間はヘッダが読めないので 60 秒                                                                   | `Retry-After` が expose されていない（実測）                                | なし                         |
| 46  | レート制限の大きさ     | アーカイブでまとめ取り＋429 で 1 回 60 秒待つ（1.6）                                                             | Free は 1 分 100 回                                                         | 大量の初回 Pull で少し待つ   |
| 47  | ref 検証               | POST 応答の `id` と branches の `commit.id`                                                                      | 記録専用                                                                    | なし                         |
| 48  | stale 診断             | `parent_ids[0]`・`committed_date`                                                                                | 読み替えだけ                                                                | なし                         |
| 49  | 競合検知               | SHA の比較（変更なし）                                                                                           | ホスト非依存                                                                | なし                         |
| 50  | ステータスの分類       | プロバイダ内で正規化し、同じ段階に同じ E コード（1.3）                                                           | 409/422 の意味は GitHub 固有                                                | なし                         |
| 51  | ローカル保存のキー     | GitHub は今のまま、GitLab は `gitlab.com~…`（1.9）                                                               | 衝突なし・既存利用者の移行なし                                              | なし                         |
| 52  | ページ分割の既定       | 一覧系は必ず `per_page=100` と keyset／次ページ追従                                                              | 黙って切れるのを防ぐ                                                        | なし                         |

### 1.11 表に無かった項目（今回の確認で追加）

| #   | 項目                                                                  | 決定                                                                                                                                                                                                             |
| --- | --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 53  | アーカイブ（zip）でのまとめ取り                                       | 1.6 のとおり。展開後に blob SHA を照合し、合わないものは raw blob で取り直す                                                                                                                                     |
| 54  | 「設定済みか」の判定が `token && repoName` で 23 ファイルに散っている | `getSyncTarget(settings)`（下の §3.1）1 か所に集める。GitHub では今と同じ真偽を返す                                                                                                                              |
| 55  | Push/Pull ボタンの Octocat                                            | GitHub 選択時は今のまま。GitLab 選択時は §6 の質問 1                                                                                                                                                             |
| 56  | 診断ログとバグレポート                                                | 各記録に `provider`（`github`/`gitlab`）を足す。トークン・プロジェクトの中身は今と同じく載せない。スキーマの docs（`docs-schema-sync.test.ts` が守る）も同じ PR で更新                                           |
| 57  | `..` という名前のノート                                               | GitLab はパスに `..` を含むと失敗する（ドキュメント）。GitHub でも同じ名前で何が起きるかを C10 で確かめ、同じなら今のまま（同じ失敗）。GitHub が通るなら、GitLab だけ失敗する差として記録し対処を別 Issue にする |

---

## 2. 競合解決・アーカイブ・メディアの層がプロバイダ非依存であることの確認

### 2.1 変える箇所（挙動が変わらない根拠つき）

| 箇所                                                                                                     | 変更                                                                            | GitHub の挙動が変わらない根拠                                                            |
| -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `api/github/snapshot.ts`（commit→tree→blob）                                                             | `SyncRemote.readTree`／`readBlobRaw` を使う                                     | GitHub 版の高水準操作が同じリクエストを同じ順に出すことを通信ゴールデンで確認            |
| `api/github/pull-base.ts`（空 tree・truncated）                                                          | 判定をプロバイダの中へ移す。上の層は `empty`／`truncated`／成功だけを見る       | 同上。空 tree SHA の判定は GitHub 版の中にそのまま残る                                   |
| `api/github.ts` の `pushAllWithTreeAPI`                                                                  | 読み取り 1〜5 と差分計算は共通、最後を `SyncRemote.commitTree` に               | GitHub 版の `commitTree` は今の tree POST（422 再送つき）→ commit → PATCH をそのまま実行 |
| `diagnostics/ref-verify.ts`・`stale-extras.ts`                                                           | `GitHubProvider` の直接生成をやめ `SyncRemote` を受け取る                       | 同じ URL・同じ記録項目                                                                   |
| `api/github/rate-limit.ts`                                                                               | プロバイダごとの判定に分ける（GitHub は今の関数をそのまま使う）                 | 関数本体は不変                                                                           |
| `media.ts`・`media-library.ts`・`media/history.ts`・`media/naming.ts`                                    | プロバイダごとの操作に分ける。URL の解析は「ホストで振り分け→各形式の正規表現」 | GitHub の正規表現・ファイル名・URL は不変（`naming.test.ts` は無変更で緑）               |
| `data/storage.ts`・`archive-cache.ts`・`actions/conflict-merge.ts`（`repoName` をキーに使う所）          | キーを `getSyncTarget(settings).key` から取る                                   | GitHub の `key` は `sanitizeRepoKey(repoName)` と同じ文字列（単体テストで固定）          |
| 「設定済みか」を見る 23 ファイル（`pane-navigation`・`core-state`・`move`・`git-pull`・`git-push` ほか） | `isSyncConfigured(settings)` に置き換え                                         | GitHub では `!!(token && repoName)` と同じ（単体テスト）                                 |

**変えない箇所**: `sync.ts` の `checkStaleStatus`、`actions/conflict-merge.ts` の比較と反映、`sync/three-way-merge.ts`、`resolveConflict` の全経路（R1〜R8）、アーカイブの状態遷移（test-matrix §7）、Push 時のアーカイブ自動読み込み、メディアの pending キュー・直列化・LRU。これらは「コミット SHA」「ファイルの集合」「ステータスの意味」だけを扱っていて、正規化後の形を受け取れば GitHub 固有の情報に触れない。

### 2.2 確かめ方

1. **静的**: 上の「変えない箇所」と `actions/`・`stores/`・`sync/` から、`GitHubProvider`・`api/hosting/github-provider`・`api/github/` の低水準関数への import が無いことを ESLint の `no-restricted-imports` で機械的に禁止する。GitHub の応答の形（`object.sha`・`tree.sha`・`truncated`・`x-ratelimit`）の文字列が、プロバイダの外に無いことを grep のテストで確かめる。
2. **GitHub の挙動が変わっていない**: 偽リモート（GitHubWire）に、リファクタ前の main で全シナリオを流し、**全リクエスト（メソッド・URL・ヘッダ・本文）と順序**を録画してゴールデンに保存する。以後のリファクタ PR は、同じシナリオで録画が 1 バイトも変わらないことを条件にする（意図した差はゴールデンの更新として PR に現れ、レビューで見える）。
3. **層がプロバイダに依存していない**: 同じシナリオ（test-matrix §4 の T01〜、決定表 C01〜C24・U01〜U12・状況 (c)）を、GitHubWire と GitLabWire の両方で流し、(a) リモートの最終のファイル集合と内容、(b) 手元の最終状態、(c) ダイアログ・トーストの種類と回数、が一致することを確かめる（`describe.each(['github','gitlab'])`）。
4. **偽リモートが実物と同じであること**: 実機の契約テスト（§4.3）で、同じシナリオを両方の実リポに流し、偽と実機の結果を突き合わせる。ずれたら偽を直す。

---

## 3. 設定画面とオンボーディング

### 3.1 設定の持ち方（キーは直交）

```ts
interface Settings {
  token: string             // GitHub のトークン（今のまま・意味を変えない）
  repoName: string          // GitHub のリポ（今のまま）
  repoHistory?: string[]    // GitHub の履歴（今のまま）
  syncProvider?: 'github' | 'gitlab'  // 新設。未設定＝'github'
  gitlabToken?: string      // 新設
  gitlabProject?: string    // 新設（namespace/…/project）
  gitlabProjectHistory?: string[]     // 新設
  …
}
```

- 既存の利用者は `syncProvider` が無い＝GitHub で、保存データの移行は要らない。
- 同期先を切り替えても、もう一方のトークン・リポは消えない（戻すと元どおり）。ノート内の GitHub のメディア URL も GitHub のトークンで表示できる（E-2）。
- 切り替えは「リポを切り替える」と同じ扱い（今のリポ切替の経路・ローカル保存のキーの分離をそのまま使う）。
- 実際に使う値は `getSyncTarget(settings)` が返す `{ provider, host, token, repoName, key }` だけから読む。GitHub のとき `{ 'github', 'github.com', token, repoName, sanitizeRepoKey(repoName) }`。

### 3.2 画面（GitHub の見た目と手順を壊さない）

今の「GitHub連携」の欄（`GitHubSettings.svelte`）の構成はそのまま。足すのは次だけ。

1. 欄の見出しは `{provider}連携`。**GitHub を選んでいる人には今と同じ「GitHub連携」が出る。**
2. 見出しのすぐ下に「同期先」の 1 行を足す。部品は言語選択（`LanguageSelector`）と同じ select を使い、見た目を揃える。選択肢は「GitHub」「GitLab」。既存の利用者は GitHub が選ばれた状態で、ほかの行は今と同じ。装飾（枠・色・アイコン）は足さない。
3. リポ名・トークン・ガイドへのリンク・リポ名の確かめ方は、選ばれた同期先に合わせて文言・例・プレースホルダ・リンク先を差し替える（項目の並び・部品は同じ）。
4. GitLab のときだけ出す行（どれも文 1 行、隣の説明文と同じ体裁）:
   - トークン欄の下: スコープと期限の説明。
   - 接続テストの結果: 期限の日付（読めたときだけ）。
   - メディア（画像最適化のトグルの下）: E-1 の説明と容量。

### 3.3 文言（日英）

- アプリ内の文言は `{provider}` に同期先の表示名（`GitHub`/`GitLab`）を差し込む（gitlab-wording-inventory の差し込み方針どおり）。差し込みは、`$_` を包む 1 つの関数で**常に** `provider` を渡す形にし、呼び出し側ごとに渡し忘れる余地を作らない。
- **GitHub の利用者に見える文字列は変えない**: `provider = 'GitHub'` で全キーを描画した結果が、今の main の ja.json・en.json の値と一致することをテストで確かめる。例外は次の、同期先がまだ決まっていない場面の 2 キーだけで、ここは中立の文にする。
  - `guide.saveToGitHub` ja: 「GitHub か GitLab に保存してデータを残しましょう」 en: "Save to GitHub or GitLab to keep your data"
  - `…message1` ja: 「ノートを保存するために、GitHub か GitLab の設定が必要です。」 en: "To save your notes, set up GitHub or GitLab."
- i18n のキー名（`github.*`）は変えない（画面に出ない。改名は差分が大きく、得るものが無い）。
- README・ユーザーガイドは静的なので、見出しと導入は「GitHub / GitLab」併記、本文は中立の語（「同期先」「リポジトリ」）にする。手順が違うもの（セットアップ・トークンの権限・レート制限・メディアの履歴）は同期先ごとに分ける。`github-setup.md` はそのまま残し、`gitlab-setup.md` を新設、入口（`setup.md`）から両方へ案内する。既存の `github-setup.md` へのリンクは切らない。
- 開発者向け docs（`sync/github-api.md`・`architecture.md`・`data-model.md`・ADR 0001）は、GitLab の実装を入れる PR で同期先に依存しない書き方に直す。

### 3.4 GitLab のときだけの文言（案）

| キー（仮）                               | ja                                                                                                                  | en                                                                                                               |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `settings.github.repoName`（例）         | リポジトリ名（例: group/project）                                                                                   | Repository (e.g. group/project)                                                                                  |
| `settings.gitlab.tokenNote`              | `api` スコープのトークンが必要です。このトークンはあなたのすべてのプロジェクトに使えます。有効期限は最長 1 年です。 | Requires a token with the `api` scope. It can access all of your projects. Tokens expire after at most one year. |
| `settings.gitlab.tokenExpires`           | トークンの有効期限: {date}                                                                                          | Token expires on {date}                                                                                          |
| `settings.gitlab.scopeMissing`           | このトークンには `api` スコープがありません。ノートを保存できません。                                               | This token lacks the `api` scope, so notes cannot be saved.                                                      |
| `github.invalidToken`（GitLab 版の補足） | トークンが無効か、有効期限が切れています。                                                                          | The token is invalid or has expired.                                                                             |
| `github.repoNotFoundOrNoAccess`          | リポジトリが見つからないか、アクセス権がありません。                                                                | The repository was not found, or you do not have access to it.                                                   |
| `github.protectedBranch`（必要なら）     | ブランチが保護されていて書き込めません。GitLab のプロジェクトの「保護ブランチ」の設定を確認してください。           | The branch is protected and cannot be written. Check the project's protected branch settings on GitLab.          |
| `settings.gitlab.mediaHistory`           | E-1 の文                                                                                                            | E-1 の文                                                                                                         |

トークンのプレースホルダ: GitHub は今の `ghp_...` のまま。GitLab は `glpat-...` を候補とし、公式ドキュメントで接頭辞を確かめてから入れる（未確認の間は空）。

---

## 4. 段階分けと PR 分割

各 PR は単独で `npm run lint` と `npm test` が緑で、**GitHub の挙動を変えない**（通信ゴールデンが一致）。GitLab の選択肢が画面に出るのは PR 12 から。それまで GitLab のコードは画面から到達できない。

| PR  | 内容                                                                                                                                                        | GitHub の挙動                           | 依存       |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- | ---------- |
| 1   | **GitLab の実機プローブ**（開発用スクリプト。§5 の C1〜C13 を agasteer-test（GitLab）に対して順に試し、結果を表で出す）。結果をパリティ表の「未確認」に反映 | 無関係                                  | なし       |
| 2   | **偽リモート**（`FakeRemote` モデル層＋`GitHubWire`。test-matrix §5）と、今の main の**通信ゴールデン**の録画                                               | 変更なし                                | なし       |
| 3〜 | test-matrix の P0（競合）・P1 の特性化テストを偽リモートで（1 テスト 1 観点。別トラックで並行可）                                                           | 変更なし                                | 2          |
| 4   | **実機の契約テストの土台**（GitHub 側のみ先に。T71・T76・T77）                                                                                              | 変更なし                                | 2          |
| 5   | **応答の正規化**: `SyncRemote` を新設し、GitHub 版に今の手順を移す。上の層を `SyncRemote` 経由に。ESLint の import 制限                                     | 変更なし（ゴールデン一致）              | 2・3 の P0 |
| 6   | **同期先の設定と `getSyncTarget`・`isSyncConfigured`・保存キー**（画面は変えない）                                                                          | 変更なし                                | 5          |
| 7   | **文言**: `{provider}` の差し込みと、GitHub で同じ文字列になるテスト。README・ガイドの中立化（`gitlab-setup.md` はまだ骨組み）                              | オンボーディングの 2 キーだけ変わる     | 6          |
| 8   | **GitLab の読み取り**（repo・HEAD・ツリー・raw blob・スナップショット・stale 判定・接続テスト・レート制限）＋`GitLabWire`。シナリオを両方の形式で流す       | 変更なし                                | 5・6・1    |
| 9   | **GitLab の Push**（1.2 の差分・検算・空リポの初期化・保護ブランチの扱い）                                                                                  | 変更なし                                | 8          |
| 10  | **まとめ取り（アーカイブ）と 429 の待ち**（GitLab のみ）                                                                                                    | 変更なし                                | 8          |
| 11  | **GitLab のメディア**（作成・アップロード・削除・一覧・表示・URL・畳み込みの無効化・容量）                                                                  | 変更なし（naming の GitHub 部分は不変） | 8          |
| 12  | **設定画面**（同期先の選択・GitLab の欄・説明・アイコン）と `gitlab-setup.md` の本文                                                                        | 見出しの下に「同期先」1 行が増えるだけ  | 7・9〜11   |
| 13  | **契約テストの GitLab 側を全部有効化**し、パリティ表の全行を実機で確認。ここで初めて「GitLab 対応済み」と言う                                               | 変更なし                                | 12         |

### 4.1 偽リモート（test-matrix §5 との整合）

- test-matrix §5 の 2 層構成（`FakeRemote`＋ワイヤ層）をそのまま採る。GitLabWire は §1 の決定に合わせ、`POST /repository/commits` の `start_sha`・`force`・actions の検証（既存パスへの `create`・無いパスへの `update`/`delete` を拒否）、keyset のページ分割（`Link`）、`empty_repo`、アーカイブの zip、429 を持つ。失敗時のステータスと本文は PR 1 のプローブの実測値に合わせる（推測で作らない）。
- 故障注入（`failNext`・`dropResponse`・`refReadLag`・`rateLimit`）は両方の形式で同じ意味にする。`dropResponse` は GitLab では「コミットは作られ応答だけ失われる」を再現する（E-3 の安全性の根拠をテストで固定する）。
- 「H0 の tree ＋ actions ＝ GitHub が送る目標の tree」を、同じ入力で両ワイヤの結果のファイル集合が一致することで確かめる（1.2 の等価性のテスト）。

### 4.2 GitHub の挙動を守る仕組み

- 通信ゴールデン（PR 2）を全 PR の条件にする。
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
| T80（追加） | 31 件以上の本文がある状態で初回 Pull（GitLab はアーカイブ経路）    | 19・46・53                 |

- **空リポ（T75）**: 毎回はリポの作り直しが要り、テスト用トークンにその権限を持たせたくない。偽リモートでは毎回流す。実機は PR 1 のプローブと、Push の初期化を変えた PR のときだけ、手で作った空のリポ（両方）で流す。

---

## 5. リスクと未確認（確認の順序）

### 5.1 最初に実機で確かめるもの（PR 1 のプローブ、この順）

| 順  | ID  | 確かめること                                                                                                                                    | 結果で変わること                                  |
| --- | --- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| 1   | C1  | 保護された既定ブランチに、Commits API の `start_sha`＋`force: true` で書けるか。`force` なしで `start_sha` を付けたときのエラー                 | Push の方式（§6 の質問 2）。**最大のリスク**      |
| 2   | C2  | 空のプロジェクトに `branch` だけ指定でコミットを作れるか。`empty_repo`・`default_branch` の値                                                   | 空リポの初期化（1.4）                             |
| 3   | C3  | 全ファイルを削除したコミットのルートのツリーが 200 `[]` か 404 か                                                                               | 空 tree の判定（1.4）。誤ると手元のノートが消える |
| 4   | C4  | 既存パスへの `create`、無いパスへの `update`/`delete` のステータスと本文                                                                        | 偽リモートの忠実さ・エラー文言                    |
| 5   | C5  | 429 を起こしたときの本文、ブラウザから読めるもの（ヘッダは読めないと実測済み）                                                                  | 1.6 の待ち                                        |
| 6   | C6  | アーカイブ zip の中のパスの形（先頭のディレクトリ名）、BOM・CRLF・不正な UTF-8 のファイルが blob SHA と一致するか、生成に時間がかかる場合の応答 | 1.6 のまとめ取りが使えるか                        |
| 7   | C7  | raw blob と `encoding: base64` の往復で、BOM・CRLF・不正な UTF-8 が 1 バイトも変わらないか                                                      | 18・35                                            |
| 8   | C8  | 書いた直後のブランチの読み直しが古い値を返すか                                                                                                  | 47（#316 の比較材料）                             |
| 9   | C9  | `GET /personal_access_tokens/self` の応答（`expires_at`・`scopes`）                                                                             | 期限・スコープの表示                              |
| 10  | C10 | `..` という名前のノートを GitHub と GitLab に Push したときの結果                                                                               | 57                                                |
| 11  | C11 | メディア用プロジェクトの作成（同名 2 回目のステータス、グループの namespace に作る権限）                                                        | 11                                                |
| 12  | C12 | `statistics=true` の `repository_size` が Owner のトークンで読めるか、更新の遅れ                                                                | E-1 の容量表示                                    |
| 13  | C13 | Personal access token の接頭辞（`glpat-`）を公式ドキュメントで確認                                                                              | プレースホルダ                                    |

### 5.2 リスクの一覧

| 順位 | リスク                                                                           | 影響                                           | 対策                                                                                              |
| ---- | -------------------------------------------------------------------------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| 1    | 保護ブランチで `force` が拒否される（C1）                                        | GitHub と同じ「後着が勝つ」Push ができない     | §6 の質問 2 の分岐を先に決めておく                                                                |
| 2    | 空 tree・空リポを取り違えて「空の成功」にする                                    | 手元のノートが消える                           | 読めないものを空と推論しない（1.4）。C2・C3 を実機で確定。T75・T78                                |
| 3    | 差分の取りこぼし                                                                 | 削除したノートが残る／消したくないものが消える | 送る前の検算（1.2）。両ワイヤでファイル集合の一致を確かめる                                       |
| 4    | GitLab.com Free の 1 分 100 回                                                   | 初回 Pull・競合の比較で 429                    | アーカイブ（1.6）。C6 で使えなければ、1 件ずつ＋60 秒待ちだけになり、初回が遅くなる（説明で補う） |
| 5    | 正規化のリファクタで GitHub が変わる                                             | 決定①に反する                                  | 通信ゴールデン（§4.2）。P0 の特性化テストを先に入れる                                             |
| 6    | 文言の差し込み漏れで `{provider}` がそのまま出る／GitHub の文が変わる            | 見た目の退行                                   | 差し込みを 1 か所に。GitHub で全キーが今と同じになるテスト                                        |
| 7    | GitLab の API の挙動が版で変わる（例: 17.7 でツリーの `path` が 404 に変わった） | 判定がずれる                                   | 契約テストを毎回のリリース前に両方で流す                                                          |
| 8    | `api` スコープが全プロジェクトに及ぶ・期限 1 年                                  | 利用者の不安・ある日突然 401                   | 設定画面とガイドで説明。期限の表示                                                                |
| 9    | メディアの容量が減らない                                                         | 動画・音声の入れ替えが多い人が 10 GiB に近づく | 説明と容量の表示（E-1）                                                                           |
| 10   | `Retry-After` が読めない                                                         | 正確な待ち時間を出せない                       | 60 秒固定（GitHub のセカンダリ制限の既定と同じ）                                                  |
| 11   | GitLab のセットアップ手順のスクリーンショット                                    | 2 段階認証のため自動で撮れない                 | 最初は文章だけの手順で出し、kako-jun が撮ったものを後から足す                                     |
| 12   | SHA-256 形式のリポジトリ                                                         | blob SHA の照合が全部ずれる                    | v1 は対象外と明記する（gitlab.com の既定は SHA-1。接続テストで検出できるかは未確認）              |

---

## 6. kako-jun への質問（本当に迷う点だけ）

**質問 1. GitLab を選んだときの Push/Pull ボタンのアイコン**

いまは GitHub のマスコット（Octocat）で、画面で一番目立つ位置にある。GitHub を選んでいる人には今のまま出す。GitLab のとき何を出すか。

- 推奨: **GitLab の公式ロゴ（タヌキ）を、Octocat と同じ大きさ・同じ色の扱い**で出す。どこへ同期しているかが一目でわかり、GitHub のときと体験が対称になる。ただし、ロゴの色や形の変え方には GitLab の利用規定があるはずで、未確認。規定で単色化が許されない場合は、次の案にする。
- 代案: 同期先に依存しない矢印のアイコン（両方の同期先で同じものにはしない。GitHub は Octocat のまま）。

**質問 2.（プローブ C1 の結果が「拒否」だった場合だけ）保護ブランチで force が使えないとき**

- 推奨: **force を使わず、送る直前にブランチの先端をもう一度読み、読み取り時（H0）から動いていたら Push を中止して、いつもの「リモートが進んでいる」流れ（比較→自動マージかダイアログ）に回す**。設定の手間は増えない。残る差は「最後の読み直しから書き込みまでの 1 往復の間に、別の端末が Push した」ときだけで、そのときは GitHub では後着が勝つところ、GitLab では両方の変更が混ざる（まれ。データは失われない）。
- 代案: セットアップの手順に「既定ブランチの保護設定で Allowed to force push をオンにする」を足す。GitHub と完全に同じ挙動になるが、利用者の手順が 1 つ増え、オフのままだと Push が全部失敗する。
