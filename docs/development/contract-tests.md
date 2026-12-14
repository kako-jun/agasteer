# 実機の契約テスト（手元で流す）

実際の GitHub と GitLab（gitlab.com）のテスト用リポに対して、同期（Pull・Push）の往復・競合・アーカイブ・メディア・エラーの種類を確かめるテストです。偽リモート（`src/lib/api/__tests__/fake-remote/`）が実物と同じ応答をしているかを突き合わせる役目もあります（設計書 `gitlab-design.md` §4.3）。

> **実機で流した結果（2026-12-14、#385・PR #421）。** GitHub は T71〜T74・T76〜T78・T80 が通り、**T79 は #422 のため通らないことがあります**（本当のアプリの不具合。直ると通る）。GitLab は T71〜T74・T76〜T78・T79・T80 が通りました（T75 と T76 の 403、上限の測定は専用の変数が無く未実行）。詳しい記録は PR #421 のコメント。

- 置き場所: `tests/contract/`（`*.contract.ts`）。専用の設定は `vitest.contract.config.ts`。
- 実行: `npm run test:contract`。**通常の `npm test` と CI には入りません**（トークンを置かないため。拡張子を `.test.ts` にしていないので `npm test` は拾いません。`tests/contract/*.test.ts` は通信しない単体テストで、`npm test` が流します）。
- **いつ流すか**: 同期まわり（`src/lib/api/`・`src/lib/sync/`）を触る PR の前と、リリースの前に手元で流します。**結果を PR の本文に貼ります**（`[T77]` などの観測の行を含む）。
- **GitHub と GitLab の両方が必須**です。どちらかの環境変数が 1 つでも欠けていると、テストを始める前に（ネットワークに出る前に）、足りない変数を全部挙げて失敗します（黙って skip しません）。
- 型検査は `npm run check:contract`（`tsconfig.contract.json`。`npm run lint` に含まれる）が `tests/contract/` の全ファイルを見ます。

## 現在の範囲

番号は設計書 §4.3 の表のものです（T78〜T80 は §4.3 で足した 3 本。test-matrix の 4.4 の T78〜T80 とは別物）。どのシナリオも `describe.each(['github','gitlab'])` で同じ形に流します。

| ID  | 内容                                                                                                           | ファイル                 | GitHub                                    | GitLab                                   |
| --- | -------------------------------------------------------------------------------------------------------------- | ------------------------ | ----------------------------------------- | ---------------------------------------- |
| T71 | Pull → 編集 → Push → 別端末で Pull（往復一致・再 Push は変更なし）                                             | `sync.contract.ts`       | 実機で確認済み                            | 下書き                                   |
| T72 | 競合 3 種（別ファイル → 自動でマージ／同じ行 → 行の競合／削除×編集 → 削除と編集の競合）                        | `conflict.contract.ts`   | 下書き                                    | 下書き                                   |
| T73 | アーカイブへ移動 → 別端末で Pull → アーカイブを開く                                                            | `archive.contract.ts`    | 下書き                                    | 下書き                                   |
| T74 | 画像添付 → 別端末で表示 → 削除 →（GitHub のみ）履歴の畳み込み                                                  | `media.contract.ts`      | 下書き                                    | 下書き（畳み込みは `unsupported`）       |
| T75 | 空のリポジトリの初期化（最初の Push → 別端末で Pull）                                                          | `empty-repo.contract.ts` | 空のリポを渡したときだけ（下書き）        | 空のプロジェクトを渡したときだけ         |
| T76 | 無効なトークン → 401、存在しないリポ → 404（Pull・Push の E コードと文言）。GitLab は権限不足の 403 → 固定文言 | `sync.contract.ts`       | 401・404 は実機で確認済み（文言は下書き） | 下書き（403 は任意のトークンがあるとき） |
| T77 | 書いた直後のブランチ先頭を 20 回読み、古い値の回数をログに出す（**失敗にしない**。#316 の手がかり）            | `sync.contract.ts`       | 実機で確認済み                            | 下書き                                   |
| T78 | 全ファイル削除（アプリの外で）→ Pull が「空の成功」→ そのあと Push できる                                      | `sync.contract.ts`       | 下書き                                    | 下書き                                   |
| T79 | 2 端末から同時に Push → 片方は競合として取得し直し、先着の編集が残り、ファイル集合が両方で一致                 | `conflict.contract.ts`   | 下書き                                    | 下書き                                   |
| T80 | 35 件の本文がある状態で初回 Pull（GitLab はまとめ取り＝archive.zip の経路）                                    | `archive.contract.ts`    | 下書き                                    | 下書き                                   |

- T72・T79 の競合は、ストアと画面（`actions/conflict-*`）を通さず、アプリが stale のときに通るのと同じ部品（`checkStaleStatus` → `fetchCommitSnapshot` → `mergeWorld` → Push）を順に呼びます。画面の層は偽リモートの通しシナリオが固定しています。
- T79 は 2 本の Push を同時に始めますが、実機では同時にならないことがあります（後着の Push が、先着の着地のあとに先端を読む）。そのときは `[T79] … 同時にならなかった` と出して終えます（失敗にしない）。もう一度流してください。
- どのシナリオも、通信はアプリのコード（`src/lib/api/`）をそのまま通します。テストの補助の関数（`github-api.ts`・`gitlab-api.ts`）が触るのは、ブランチの作成・保護・削除と、T78 の前提（全ファイルの削除）だけです。

## 環境変数

必須（どれか 1 つでも無い・食い違うと、始める前に失敗）:

| 変数                               | 中身                                                                                                                                                 |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AGASTEER_CONTRACT_GITHUB_TOKEN`   | テスト用リポだけに **Contents: Read and write**（**Metadata: Read** は自動で付く）を付けた fine-grained PAT                                          |
| `AGASTEER_CONTRACT_GITHUB_REPO`    | テスト用リポ（`owner/repo`）                                                                                                                         |
| `AGASTEER_CONTRACT_ALLOW_REPO`     | 上の `REPO` と**完全一致**する同じリポ名。「テスト専用で中身が消えてよい」と確認した印（誤って本物のノート用リポを指す事故の防止）。無い・違うと失敗 |
| `AGASTEER_CONTRACT_GITLAB_TOKEN`   | テスト用プロジェクトを触れる GitLab の Personal access token（権限は下の「GitLab 側のテスト用プロジェクトの条件」）                                  |
| `AGASTEER_CONTRACT_GITLAB_PROJECT` | テスト用プロジェクトのパス（`namespace/project`。サブグループ可。`https://gitlab.com/` は付けない）                                                  |
| `AGASTEER_CONTRACT_ALLOW_PROJECT`  | 上の `PROJECT` と**完全一致**する同じパス。GitHub 側の `ALLOW_REPO` と同じ意味。無い・違うと失敗                                                     |

任意（動作の調整・記録用）:

| 変数                               | 中身                                                                                                                                                                          |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AGASTEER_CONTRACT_GITLAB_PACE_MS` | GitLab のシナリオの前に待つ時間（ミリ秒、既定 62000）。gitlab.com の無料プランは利用者ごとに 1 分 100 件が上限で、競合のシナリオは 1 本で 50〜60 件使う（#423）。0 で待たない |
| `AGASTEER_CONTRACT_TRACE`          | `1` のとき、通信を 1 件ずつ標準エラーへ出す（メソッド・URL（クエリなし）・状態コード。422 は本文の先頭も）。通信回数を数える・失敗の理由を見るため。トークンは出さない        |

任意（無ければ、その確かめを `it.todo` で「未実行」と名前に出して進む。毎回は要らない・別のトークンやリポが要るもの）:

| 変数                                     | 中身                                                                                                                                    |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `AGASTEER_CONTRACT_GITLAB_NARROW_TOKEN`  | T76 の権限不足の 403 用。テスト用プロジェクトに **`Repository: Read` を付けていない** GitLab のトークン                                 |
| `AGASTEER_CONTRACT_EMPTY_GITHUB_REPO`    | T75 用。手で作った**空の** GitHub リポ（`owner/repo`）。`AGASTEER_CONTRACT_GITHUB_TOKEN` が触れること。空でなければ何も書かずに失敗     |
| `AGASTEER_CONTRACT_EMPTY_GITLAB_PROJECT` | T75 用。手で作った**空の** GitLab プロジェクト（`namespace/project`）。`AGASTEER_CONTRACT_GITLAB_TOKEN` が触れること。同上              |
| `AGASTEER_CONTRACT_MEASURE_MEDIA_LIMIT`  | `1` のとき、メディアのアップロードの上限を 1・5・10・25・50・100MB の順に試し、最初に失敗した大きさを記録する（通信量が多い。記録だけ） |

T75 のリポは、流すと空でなくなります。次に流すときは作り直してください（§4.3: 実機の T75 は、Push の初期化を変えた PR のときだけ流す）。

## トークンの渡し方（履歴に残さない）

ふつうの端末で、RAM 上のファイルに書いてから渡します（設計書 `gitlab-design.md` 付録 A.3 と同じ考え方）。

```sh
umask 077
read -rs 'T?GitHub token: ' && printf '%s' "$T" > "$XDG_RUNTIME_DIR/agasteer-contract-gh-token"; unset T
read -rs 'T?GitLab token: ' && printf '%s' "$T" > "$XDG_RUNTIME_DIR/agasteer-contract-gl-token"; unset T
AGASTEER_CONTRACT_GITHUB_TOKEN="$(cat "$XDG_RUNTIME_DIR/agasteer-contract-gh-token")" \
  AGASTEER_CONTRACT_GITHUB_REPO=owner/agasteer-test \
  AGASTEER_CONTRACT_ALLOW_REPO=owner/agasteer-test \
  AGASTEER_CONTRACT_GITLAB_TOKEN="$(cat "$XDG_RUNTIME_DIR/agasteer-contract-gl-token")" \
  AGASTEER_CONTRACT_GITLAB_PROJECT=group/agasteer-test \
  AGASTEER_CONTRACT_ALLOW_PROJECT=group/agasteer-test \
  npm run test:contract
rm -f "$XDG_RUNTIME_DIR/agasteer-contract-gh-token" "$XDG_RUNTIME_DIR/agasteer-contract-gl-token"
```

- `read -rs` は画面にもシェル履歴にも出ません（例は zsh の書き方。bash では `read -rsp 'GitHub token: ' T`）。`$(cat …)` はシェルが展開し、トークンはコマンドライン引数ではなく環境に入るので、履歴や `ps` の引数には出ません。
- ただし環境変数は、同じユーザーの別プロセスから `/proc/<pid>/environ` で読めます。**共用マシンでは使わない**。終わったらファイルを消し、トークンも失効させてください。
- トークンをファイル（リポ内）・Issue・PR に書かない。
- 1 つのファイルだけ流すときは `npm run test:contract -- tests/contract/sync.contract.ts`（環境変数は同じく両方が要ります）。

## GitHub 側のテスト用リポの条件

- 中身が消えてよい使い捨てリポ（本物の notes リポは**絶対に使わない**。Push はツリーを上書き再構築します）。private 可。
- **本物のノート用リポでないこと**（`AGASTEER_CONTRACT_ALLOW_REPO` で確認させています）。
- **既定ブランチがあること**（README など 1 ファイルを置いておく。空リポでは、ブランチを切れず最初に失敗します）。
- トークンは、そのリポと、メディア用の `<リポ名>-media`（T74）だけ。権限は Contents: Read and write。`.github/workflows` は触りません。
- **T74 のメディア**: `<リポ名>-media` に小さな画像を上げて消し、履歴を 1 コミットに畳みます（`-media` の履歴は消えます）。無ければアプリが作ろうとしますが、fine-grained PAT ではリポを作れないので、**先に `<リポ名>-media` を（private で）作り、トークンの対象に含めて**ください。
- 既存の `tests/e2e/github-sync.e2e.test.ts`（`AGASTEER_E2E_*`、手順は [e2e-setup.md](./e2e-setup.md)）とは別物です。同じリポを使い回してかまいません。

## GitLab 側のテスト用プロジェクトの条件

- 中身が消えてよい使い捨てプロジェクト（本物のノートのプロジェクトは**絶対に使わない**）。Private 可。本人が **Maintainer 以上**であること（使い捨てブランチを保護するため）。
- **既定ブランチがあること**（README など 1 ファイルを置いておく）。
- メディア（T74）は、同じ namespace の `<プロジェクト名>-media` を使います。**先に Private で作り、トークンの対象に含めて**ください（`docs/user-guide/ja/gitlab-setup.md` の「添付を使う場合の注意」）。
- トークン（Fine-grained token を想定。対象はテスト用プロジェクトと `-media` に絞る）に要る権限:
  - アプリの同期が使うもの: `gitlab-setup.md` の「3. トークンの権限」の表（Commit: Create・Commit: Read・Project: Read・Branch: Read・Repository: Read）。
  - 契約テストの準備・後始末が使うもの: **Branch: Create・Branch: Delete**（使い捨てブランチ）、**保護ブランチの作成・読み取り・削除**（`POST`・`GET`・`DELETE /protected_branches`）、T78 の全ファイル削除（Commit: Create）。
  - **保護ブランチの API とメディアの `-media` に要る権限の、画面の名前と組は実機で未確認**です。流して 403 になったら、本文の `error_description` に出る権限を足し、確かめた組をここに書き足してください。
- T76 の権限不足（任意）: 同じプロジェクトを対象にして、`Repository: Read` だけを外したトークンを `AGASTEER_CONTRACT_GITLAB_NARROW_TOKEN` に渡します。

## 実行ごとの分離（ブランチ上書き）

アプリは常に既定ブランチへ書くので、契約テストは、ファイル（`*.contract.ts`）と同期先ごとに既定ブランチから `contract-<日時>-<乱数>` を作り、そこへ向けて流し、終わりに `afterAll` の `finally` で消します（`harness.ts` の `useIsolatedBranch`）。

- **GitLab では、作ったブランチを保護してから流します**（gitlab.com が既定ブランチに付けるのと同じ条件: push・merge は Maintainers、force push は不可）。保護が付いて push・merge が Maintainers（40）だけ・force を許していないことを読み直して確かめ、その上でアプリの Push が通ることを確かめます。後始末では、保護を外してから消します。
- **既定ブランチへ書いていないことは、テストの中で確かめます**（実行前の先頭 SHA を記録し、各シナリオの最後と終了時に同じであることを `expect`。変わっていれば失敗。ブランチの後始末は必ず実行）。
- 実行の開始時に、24 時間より古い `contract-*` ブランチ（中断で残ったもの）も消します（`contract-` で始まるものだけ。GitLab は保護を外してから）。一覧の前方一致（GitHub の `matching-refs`・GitLab の `search=^contract-`）が効かずに全ブランチが返っても、消すかどうかは名前で判断します。それでも残ったら手で消してください。
- 壊す補助関数（ブランチの削除、GitLab の保護の解除、T78 の全ファイル削除）は、名前が `contract-` で始まらなければ通信の前に投げます。全ファイル削除は既定ブランチでないことも確かめます。
- 向け先の切り替えは `src/lib/api/remote/sync-branch.ts` の `setBranchOverrideForTest` だけです（#385 で `api/github/sync-target.ts` から移した。`GithubRemote` と `GitLabRemote` の両方がここで同期先ブランチを決める）。画面・設定・保存値からは設定できません。上書きが無いとき（アプリの通常動作）は従来の `default_branch || 'main'` と同じ値です（`sync-branch.test.ts` と、通信ゴールデンが無変更で通ることで確認）。
- メディア（`-media`）は上書きが効きません（メディアリポの既定ブランチに置く）。T74 は書き込みの前に、置き場が `<対象>-media` と完全に一致することを確かめ、毎回ちがう内容の小さな画像を上げ、`finally` で消します。
- T75 は空のリポを使うので、上書きを使いません（アプリの通常どおり既定ブランチへ最初のコミットを作る）。

## 既定ブランチへ書かない保証

- 最初の書き込みの前に、`getSyncBranch(既定ブランチ)` が使い捨てブランチを返すことと、読み取り（`fetchRemoteHeadSha`）が上書きに従うことを確かめる。存在しないブランチへ向けると、GitHub は `empty_repository`（ref が無い）、GitLab は 404 の失敗（`network_error`。空でないプロジェクトのブランチ 404 を空と推論しない。§1.4）になり、使い捨てブランチへ向けるとその先頭 SHA と一致する。読み取りが上書きに従わなければ、書き込み前に失敗する。
- 書き込みは、上書きの確かめだけでは守れない（上書きを通らない書き込みの経路がある。例: GitHub で同期先のブランチが無いとき、アプリは空のリポとみなして `initEmptyRepo` で Contents API の PUT を `branch` なしで送り、既定ブランチへ `.gitkeep` を書く）。そのため実行中は `write-guard.ts` の見張りで fetch を包み、書き込み（GET・HEAD 以外）を 1 件ずつ宛先とブランチで確かめ、**許す範囲の外へ向いたものは送る前に投げて止めます**。アプリが例外を握りつぶして失敗に読み替えても、止めた記録を各テストの後と終了時に確かめて失敗にします。許す範囲:
  - ノートのリポ（プロジェクト）: 契約用ブランチへの書き込み（GitHub は Contents API の PUT・DELETE の `branch` と `git/refs/heads/<ブランチ>` の PATCH、GitLab は Commits API の `branch`）と、ref を動かさない GitHub のオブジェクトの作成（`git/blobs`・`git/trees`・`git/commits`）。
  - 準備: 契約用ブランチの作成と GitLab の保護（名前が今回の契約用ブランチと一致するものだけ）。後始末: `contract-` で始まるブランチの削除と GitLab の保護の解除（古い契約用ブランチの掃除も通すため）。
  - メディアのリポ（`<対象>-media` と完全に一致するもの）: アプリのメディアの書き込み（リポの作成・アップロード・削除・GitHub の履歴の畳み込み）。上書きが効かず、アプリは常に既定ブランチへ書くので、ブランチは見ません。T74 はノートのリポへは一切書かせません。
  - これ以外（別のリポ・別の同期先・知らない API）はすべて止めます。T75（空のリポ）は既定ブランチへ書くのが目的なので、見張りを付けません。
- **テスト用リポには、実行中に誰も push しないこと。** 起きたら「既定ブランチの先頭が実行中に変わりました」で失敗する。

## 記録だけにする値（失敗にしない）

設計書で「PR 13 の実測で見直す」とした値は、測って行に出すだけです。値（定数）は変えません。見直すかどうかは、貼った結果を見て別に決めます。

| 行の頭  | 記録するもの                                                                                                                                                   | 見直す候補                                                                  |
| ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `[T77]` | 書いた直後のブランチ先頭を 20 回読んで、古い値が返った回数                                                                                                     | #316                                                                        |
| `[T80]` | 35 件の初回 Pull の時間・通信の回数（まとめ取り・1 件ずつの本文・429）と、今のしきい値・待ち秒数                                                               | `GITLAB_ARCHIVE_THRESHOLD`（30 件）・`GITLAB_RATE_LIMIT_WAIT_SECONDS`（60） |
| `[T74]` | メディアの一覧の件数と時間（途中で切れたか）、GitHub の畳み込みの結果。任意でアップロードの上限                                                                | 一覧の打ち切り・429 の待ち・大きいファイルの扱い（§4.11 の後続）            |
| `[T71]` | 編集の Push の通信の回数（GitLab は metadata.json の照合値 `last_commit_id` の読み取りの回数）                                                                 | C22                                                                         |
| `[T79]` | 同時 Push の 2 本の結果（着地／競合／送る前に stale）と E コード。GitLab で `last_commit_id` の食い違い（400「The file has changed…」）が出たら、その E コード | C22・C14                                                                    |

## 実機で流さないと分からない所（#385 の下書きで推測したもの）

トークンが来て流したときに、まずここを疑ってください。

- GitLab の保護ブランチ API（`POST /protected_branches` の引数、`GET` の `allow_force_push`・`push_access_levels`・`merge_access_levels`）と、ブランチの検索（`search=^contract-`）の応答。
- T78 の全ファイル削除: GitHub で、全 blob を消した tree（空の tree）を Git Data API で作れるか。GitLab で、全ファイルを `delete` するコミットが通るか。そのあとのアプリの Pull が「空の成功」になるか（C3 の実測では、全ファイル削除のコミットのルートのツリーは 200 の `[]`）。
- T76 の GitLab の E コードと文言（コードから読んだ期待値: Pull は E-2003／E-2001、Push は E-1002。文言は `settings.gitlab.invalidToken`・`github.repoNotFoundOrNoAccess`）。GitHub の文言（`github.noPermission`・`github.repoNotFound`・`github.repoFetchFailed`）と Push の E-1002 も、コードから読んだもので実機では未確認。権限不足の 403 で、どの段階で止まるか（E コードは見ずに文言だけ確かめる）。
- T74 の `-media` の確保・アップロード・削除・一覧が、このトークンの権限で通るか。削除の直後の存在確認が `absent` になるか（遅れて消える場合がある）。GitHub の畳み込みの結果。
- T79 で実際に同時になるか、GitLab の負けた側が `raced`（読み直しの `head-moved`）になるか 400 になるか。
- T80 で GitLab がまとめ取り（archive.zip）を通るか、1 分 5 回の枠に当たるか。

## 検証済みの点

**検証済み（2026-12-11、GitHub の使い捨てテスト用リポ）**: T71 の `changedLeafCount`=1 と `noChanges`、`switchToFreshDevice` が localStorage だけの切り替えで足りること、T76 の 401/404 のステータスと Pull の E-2003、T77 は 20 回読んで古い値 0 回。これ以外（#385 で足した分と GitLab 側の全部）は未実行です。

## 結果の読み方

- `[T…]` で始まる行: 観測だけ。値を PR の本文に貼る。
- それ以外の赤: 偽リモートか実装が実物とずれている、または下書きの期待値が違う。実装の不具合か、偽（`fake-remote/`）のずれか、下書きの推測の誤りかを切り分けてから直す（偽は実物に合わせる）。
