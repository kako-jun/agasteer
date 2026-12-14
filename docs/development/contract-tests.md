# 実機の契約テスト（手元で流す）

実際の GitHub（将来は GitLab も）のテスト用リポに対して、同期（Pull・Push）の往復とエラーの種類を確かめるテストです。偽リモート（`src/lib/api/__tests__/fake-remote/`）が実物と同じ応答をしているかを突き合わせる役目もあります（設計書 `gitlab-design.md` §4.3）。

- 置き場所: `tests/contract/`（`*.contract.ts`）。専用の設定は `vitest.contract.config.ts`。
- 実行: `npm run test:contract`。**通常の `npm test` と CI には入りません**（トークンを置かないため。拡張子を `.test.ts` にしていないので `npm test` は拾いません）。
- **いつ流すか**: 同期まわり（`src/lib/api/`・`src/lib/sync/`）を触る PR の前と、リリースの前に手元で流します。**結果を PR の本文に貼ります**（T77 の観測行を含む）。
- 環境変数が足りないと、テストを始める前に「GitHub のトークンが無い」などと失敗します（黙って skip しません）。

## 現在の範囲

| ID   | 内容                                                                                                                                                                                         | GitHub   | GitLab                       |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- | ---------------------------- |
| T71  | Pull → 編集 → Push → 別端末で Pull（往復一致・再 Push は変更なし）                                                                                                                           | 実装済み | `it.todo`（PR 13）           |
| T76  | 無効トークン → 401、存在しないリポ → 404（Pull・Push）。GitLab の 403 `insufficient_granular_scope` の固定文言は GitLab 側                                                                   | 実装済み | `it.todo`（PR 13）           |
| T77  | 書いた直後のブランチ先頭を 20 回読み、古い値の回数をログに出す（**失敗にしない**。#316 の手がかり）                                                                                          | 実装済み | `it.todo`（PR 13）           |
| T119 | 13 手順の状態遷移で、`base_tree` ＋差分で作った tree の SHA が、全エントリ（`base_tree` なし）で作った tree の SHA と一致する。差分が 422 で拒否された手順は失敗（#426。詳細は下の「T119」） | 実装済み | 不要（GitHub の API の仕様） |

T72〜T75・T78〜T80 とメディア（画像の添付・削除。別リポの作成権限が要る）は、このあとの PR で足します。

## T119: `base_tree` ＋差分の tree が全エントリと一致する（#426）

- **目的**: Push の `POST /git/trees` は、親コミットの tree を `base_tree` にして差分だけを送る（`sync/github-api.md` の「`base_tree` ＋差分で tree を作る」）。GitHub 側の仕様変更や、将来の Push まわりの改修で、差分の組み立て（消すパス・残すパス）が壊れて、できる tree が変わるデグレを検出する。
- **やること**: 小さな状態（ノート 5・リーフ 10・アーカイブのノート 1）から、リーフの編集・追加・削除・リネーム、ノートの追加・空にする・削除・並び順、アーカイブへの移動、既存ノートの中身ごとの削除、ファイル↔ディレクトリの入れ替えまで 13 手順を、本物の Push で流す。各手順で、Push が実際に送った新方式の tree SHA と、同じ目標の全エントリを `base_tree` なしで別に `POST /git/trees` して得た旧方式の tree SHA（tree オブジェクトを作るだけで、ブランチは動かさない）を比べる。
- **失敗になる場合**: tree SHA が違う／差分の `POST /git/trees` が 422 になった（アプリは全エントリで自動で送り直して通るが、それでは差分の検証にならない）／1 枚の編集が差分で送られていない。
- **環境変数**: 上の GitHub の 3 つ（`AGASTEER_CONTRACT_GITHUB_TOKEN`・`_REPO`・`_ALLOW_REPO`）だけ。リポジトリの規模は問わない（README が 1 ファイルあれば足りる）。
- **所要時間**: 約 1〜2 分（Push 13 回＋旧方式の POST 13 回）。
- **注意**: 実書き込みは、他の契約テストと同じ使い捨ての `contract-*` ブランチだけ（既定ブランチの先頭が変わっていないことを終了時に確認し、ブランチは必ず消す）。旧方式の POST が作る tree オブジェクトはどのブランチにも繋がらないので、GitHub が後で回収する。
- 実行: `npm run test:contract -- tests/contract/github-base-tree.contract.ts`（結果の表は `[T119]` の行でログに出る。PR の本文に貼る）。

## 環境変数

| 変数                               | 中身                                                                                                                                                 | 今回 |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| `AGASTEER_CONTRACT_GITHUB_TOKEN`   | テスト用リポだけに **Contents: Read and write**（**Metadata: Read** は自動で付く）を付けた fine-grained PAT                                          | 必須 |
| `AGASTEER_CONTRACT_GITHUB_REPO`    | テスト用リポ（`owner/repo`）                                                                                                                         | 必須 |
| `AGASTEER_CONTRACT_ALLOW_REPO`     | 上の `REPO` と**完全一致**する同じリポ名。「テスト専用で中身が消えてよい」と確認した印（誤って本物のノート用リポを指す事故の防止）。無い・違うと失敗 | 必須 |
| `AGASTEER_CONTRACT_GITLAB_TOKEN`   | GitLab 側（PR 13 で必須になる）                                                                                                                      | 不要 |
| `AGASTEER_CONTRACT_GITLAB_PROJECT` | GitLab 側（PR 13 で必須になる）                                                                                                                      | 不要 |

## トークンの渡し方（履歴に残さない）

ふつうの端末で、RAM 上のファイルに書いてから渡します（設計書 `gitlab-design.md` 付録 A.3 と同じ考え方）。

```sh
umask 077
read -rs 'T?GitHub token: ' && printf '%s' "$T" > "$XDG_RUNTIME_DIR/agasteer-contract-gh-token"; unset T
AGASTEER_CONTRACT_GITHUB_TOKEN="$(cat "$XDG_RUNTIME_DIR/agasteer-contract-gh-token")" \
  AGASTEER_CONTRACT_GITHUB_REPO=owner/agasteer-test \
  AGASTEER_CONTRACT_ALLOW_REPO=owner/agasteer-test \
  npm run test:contract
rm -f "$XDG_RUNTIME_DIR/agasteer-contract-gh-token"
```

- `read -rs` は画面にもシェル履歴にも出ません。`$(cat …)` はシェルが展開し、トークンはコマンドライン引数ではなく環境に入るので、履歴や `ps` の引数には出ません。
- ただし環境変数は、同じユーザーの別プロセスから `/proc/<pid>/environ` で読めます。**共用マシンでは使わない**。終わったらファイルを消し、PAT も失効させてください。
- トークンをファイル（リポ内）・Issue・PR に書かない。

## GitHub 側のテスト用リポの条件

- 中身が消えてよい使い捨てリポ（本物の notes リポは**絶対に使わない**。Push はツリーを上書き再構築します）。private 可。
- **本物のノート用リポでないこと**（`AGASTEER_CONTRACT_ALLOW_REPO` で確認させています）。
- **既定ブランチがあること**（README など 1 ファイルを置いておく。空リポでは、ブランチを切れず最初に失敗します）。
- トークンはそのリポだけ、権限は Contents: Read and write のみ。`.github/workflows` は触りません。
- 既存の `tests/e2e/github-sync.e2e.test.ts`（`AGASTEER_E2E_*`、手順は [e2e-setup.md](./e2e-setup.md)）とは別物です。同じリポを使い回してかまいません。

## 実行ごとの分離（ブランチ上書き）

アプリは常に既定ブランチへ書くので、契約テストは実行ごとに既定ブランチから `contract-<日時>-<乱数>` を作り、そこへ向けて流し、終わりに `afterAll` で消します。**既定ブランチへ書いていないことは、テストの中で確かめます**（実行前の先頭 SHA を記録し、T71 の最後と終了時に同じであることを `expect`。変わっていれば失敗。ブランチ削除は必ず実行）。実行の開始時に、24 時間より古い `contract-*` ブランチ（中断で残ったもの）も消します（`contract-` で始まるものだけ）。それでも残ったら手で消してください。向け先の切り替えは `src/lib/api/github/sync-target.ts` の `setBranchOverrideForTest` だけ。画面・設定・保存値からは設定できません。上書きが無いとき（アプリの通常動作）は従来の `default_branch || 'main'` と同じ値です（`sync-target.test.ts` と、通信ゴールデンが無変更で通ることで確認）。

## 検証済みの点

**検証済み（2026-12-11、GitHub の使い捨てテスト用リポ）**: T71 の `changedLeafCount`=1 と `noChanges`、`switchToFreshDevice` が localStorage だけの切り替えで足りること、T76 の 401/404 のエラーコード、T77 は 20 回読んで古い値 0 回。

## 既定ブランチへ書かない保証

- 最初の書き込みの前に、`getSyncBranch(既定ブランチ)` が使い捨てブランチを返すことと、読み取り（`fetchRemoteHeadSha`）が上書きに従うこと（存在しないブランチへ向けると `empty_repository`、使い捨てブランチへ向けるとその先頭 SHA と一致）を確かめる。効かない経路があれば、書き込み前に失敗する。
- `github.ts` が `getSyncBranch` を使っていることは、この読み取りの確認と、T71 末尾・終了時の既定ブランチ先頭 SHA の確認で担保する。
- **テスト用リポには、実行中に誰も push しないこと。** 起きたら「既定ブランチの先頭が実行中に変わりました」で失敗する。

## 結果の読み方

- T71・T76 が赤: 偽リモートか実装が実物とずれている。偽（`fake-remote/`）を実物に合わせて直す。
- T77 の行（例 `[T77] github: 書いた直後の HEAD を 20 回読んで古い値 0 回`）: 観測だけ。値を PR の本文に貼る。
