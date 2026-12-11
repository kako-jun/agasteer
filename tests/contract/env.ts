/**
 * 契約テストの環境変数（設計書 §4.3）。
 * 値（トークン）は process.env からだけ読む。ファイル・ログ・エラー文に値を出さない。
 *
 * 今回（PR 4）は GitHub 側だけが有効。GitLab 側の変数は PR 13 で必須になる
 * （今は無くても GitHub 側は落ちない）。
 */

export const GITHUB_ENV = {
  token: 'AGASTEER_CONTRACT_GITHUB_TOKEN',
  repo: 'AGASTEER_CONTRACT_GITHUB_REPO',
  /** 対象リポ名と完全一致したときだけ実行する（本物のリポの誤指定を防ぐオプトイン） */
  allowRepo: 'AGASTEER_CONTRACT_ALLOW_REPO',
} as const

export const GITLAB_ENV = {
  token: 'AGASTEER_CONTRACT_GITLAB_TOKEN',
  project: 'AGASTEER_CONTRACT_GITLAB_PROJECT',
} as const

export function readEnv(name: string): string | undefined {
  const v = process.env[name]
  return v && v.trim().length > 0 ? v.trim() : undefined
}

/** 足りない GitHub 側の変数名（無ければ空配列） */
export function missingGithubEnv(): string[] {
  const missing: string[] = [GITHUB_ENV.token, GITHUB_ENV.repo].filter((k) => !readEnv(k))
  const repo = readEnv(GITHUB_ENV.repo)
  // リポ名があるのに、許可の指定が無い・食い違うときも失敗（値は出さない）
  if (repo && readEnv(GITHUB_ENV.allowRepo) !== repo) missing.push(GITHUB_ENV.allowRepo)
  return missing
}

export function githubMissingMessage(missing: string[]): string {
  const lines = missing.map((k) => {
    if (k === GITHUB_ENV.token)
      return `  - ${k}: GitHub のトークンが無い（テスト用リポだけに Contents: Read and write（Metadata: Read は自動で付く）を付けた fine-grained PAT）`
    if (k === GITHUB_ENV.repo)
      return `  - ${k}: GitHub のテスト用リポが無い（owner/repo の形。中身が消えてよい使い捨てリポ）`
    return `  - ${k}: テスト専用のリポで、中身が消えてよいことを確認して ${GITHUB_ENV.allowRepo}=<同じリポ名> を指定してください`
  })
  return [
    '契約テストを実行できません。GitHub 側の環境変数が足りません（黙って skip はしません）。',
    ...lines,
    '手順: docs/development/contract-tests.md',
  ].join('\n')
}

export interface GithubContractEnv {
  token: string
  /** owner/repo */
  repo: string
}

/** 足りなければ明確なエラーで投げる */
export function requireGithubEnv(): GithubContractEnv {
  const missing = missingGithubEnv()
  if (missing.length > 0) throw new Error(githubMissingMessage(missing))
  const repo = readEnv(GITHUB_ENV.repo) as string
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) {
    throw new Error(`${GITHUB_ENV.repo} は owner/repo の形で指定してください`)
  }
  return { token: readEnv(GITHUB_ENV.token) as string, repo }
}
