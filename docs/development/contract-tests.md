# 実機の契約テスト（手元で流す）

実際の GitHub（将来は GitLab も）のテスト用リポに対して、同期（Pull・Push）の往復とエラーの種類を確かめるテストです。偽リモート（`src/lib/api/__tests__/fake-remote/`）が実物と同じ応答をしているかを突き合わせる役目もあります（設計書 `gitlab-design.md` §4.3）。

- 置き場所: `tests/contract/`（`*.contract.ts`）。専用の設定は `vitest.contract.config.ts`。
- 実行: `npm run test:contract`。**通常の `npm test` と CI には入りません**（トークンを置かないため。拡張子を `.test.ts` にしていないので `npm test` は拾いません）。
- **いつ流すか**: 同期まわり（`src/lib/api/`・`src/lib/sync/`）を触る PR の前と、リリースの前に手元で流します。**結果を PR の本文に貼ります**（T77 の観測行を含む）。
- 環境変数が足りないと、テストを始める前に「GitHub のトークンが無い」などと失敗します（黙って skip しません）。

## 現在の範囲

| ID  | 内容                                                                                                                       | GitHub   | GitLab             |
| --- | -------------------------------------------------------------------------------------------------------------------------- | -------- | ------------------ |
| T71 | Pull → 編集 → Push → 別端末で Pull（往復一致・再 Push は変更なし）                                                         | 実装済み | `it.todo`（PR 13） |
| T76 | 無効トークン → 401、存在しないリポ → 404（Pull・Push）。GitLab の 403 `insufficient_granular_scope` の固定文言は GitLab 側 | 実装済み | `it.todo`（PR 13） |
| T77 | 書いた直後のブランチ先頭を 20 回読み、古い値の回数をログに出す（**失敗にしない**。#316 の手がかり）                        | 実装済み | `it.todo`（PR 13） |

T72〜T75・T78〜T80 とメディア（画像の添付・削除。別リポの作成権限が要る）は、このあとの PR で足します。

## 環境変数

| 変数                               | 中身                                                                      | 今回 |
| ---------------------------------- | ------------------------------------------------------------------------- | ---- |
| `AGASTEER_CONTRACT_GITHUB_TOKEN`   | テスト用リポだけに **Contents: Read and write** を付けた fine-grained PAT | 必須 |
| `AGASTEER_CONTRACT_GITHUB_REPO`    | テスト用リポ（`owner/repo`）                                              | 必須 |
| `AGASTEER_CONTRACT_GITLAB_TOKEN`   | GitLab 側（PR 13 で必須になる）                                           | 不要 |
| `AGASTEER_CONTRACT_GITLAB_PROJECT` | GitLab 側（PR 13 で必須になる）                                           | 不要 |

トークンの値はコマンドラインの環境変数としてだけ渡し、ファイル・ログ・PR・Issue に書かないでください。

```sh
AGASTEER_CONTRACT_GITHUB_TOKEN=... AGASTEER_CONTRACT_GITHUB_REPO=owner/agasteer-test npm run test:contract
```

## GitHub 側のテスト用リポの条件

- 中身が消えてよい使い捨てリポ（本物の notes リポは**絶対に使わない**。Push はツリーを上書き再構築します）。private 可。
- **既定ブランチがあること**（README など 1 ファイルを置いておく。空リポでは、ブランチを切れず最初に失敗します）。
- トークンはそのリポだけ、権限は Contents: Read and write のみ。`.github/workflows` は触りません。
- 既存の `tests/e2e/github-sync.e2e.test.ts`（`AGASTEER_E2E_*`、手順は [e2e-setup.md](./e2e-setup.md)）とは別物です。同じリポを使い回してかまいません。

## 実行ごとの分離（ブランチ上書き）

アプリは常に既定ブランチへ書くので、契約テストは実行ごとに既定ブランチから `contract-<日時>-<乱数>` を作り、そこへ向けて流し、終わりに `afterAll` で消します（既定ブランチは触りません）。向け先の切り替えは `src/lib/api/github/sync-target.ts` の `setBranchOverrideForTest` だけ。画面・設定・保存値からは設定できません。上書きが無いとき（アプリの通常動作）は従来の `default_branch || 'main'` と同じ値です（`sync-target.test.ts` と、通信ゴールデンが無変更で通ることで確認）。

## 結果の読み方

- T71・T76 が赤: 偽リモートか実装が実物とずれている。偽（`fake-remote/`）を実物に合わせて直す。
- T77 の行（例 `[T77] github: 書いた直後の HEAD を 20 回読んで古い値 0 回`）: 観測だけ。値を PR の本文に貼る。
