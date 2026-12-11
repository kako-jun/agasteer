/**
 * 同期先ブランチの決定（#376 / 実機の契約テスト用の注入点）
 *
 * アプリは常にリポの既定ブランチへ書く。契約テストだけが「実行ごとの使い捨てブランチ」
 * へ向けるために、ブランチ名の上書き（branchOverride）をここに 1 か所だけ持つ。
 * 画面・設定・保存値からは設定できない。テスト（tests/contract/）が
 * setBranchOverrideForTest で入れる。上書きが無ければ（通常はこちら）既定ブランチをそのまま返す
 * ＝従来の `repoData.default_branch || 'main'` と同じ。
 */

let branchOverride: string | null = null

/** 契約テスト専用。null で解除。空文字は解除と同じ扱い */
export function setBranchOverrideForTest(branch: string | null): void {
  branchOverride = branch && branch.length > 0 ? branch : null
}

/** 同期先ブランチ名。上書きが無ければ既定ブランチ（無ければ 'main'） */
export function getSyncBranch(defaultBranch: string | null | undefined): string {
  return branchOverride ?? (defaultBranch || 'main')
}
