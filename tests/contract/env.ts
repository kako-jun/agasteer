/**
 * 契約テストの環境変数（設計書 §4.3）。
 * 値（トークン）は process.env からだけ読む。ファイル・ログ・エラー文に値を出さない。
 *
 * GitHub と GitLab の両方が必須（kako-jun の「毎回両方を使う」）。片方でも欠けていれば、
 * テストを始める前に、足りない変数を全部挙げて失敗する（黙って skip しない）。
 */

export const GITHUB_ENV = {
  token: 'AGASTEER_CONTRACT_GITHUB_TOKEN',
  repo: 'AGASTEER_CONTRACT_GITHUB_REPO',
  /** 対象リポ名と完全一致したときだけ実行する（本物のリポの誤指定を防ぐオプトイン） */
  allowRepo: 'AGASTEER_CONTRACT_ALLOW_REPO',
} as const

export const GITLAB_ENV = {
  token: 'AGASTEER_CONTRACT_GITLAB_TOKEN',
  /** `namespace/…/project`（URL でなくパス） */
  project: 'AGASTEER_CONTRACT_GITLAB_PROJECT',
  /** 対象プロジェクトのパスと完全一致したときだけ実行する（GitHub 側の ALLOW_REPO と同じ考え方） */
  allowProject: 'AGASTEER_CONTRACT_ALLOW_PROJECT',
} as const

/**
 * 任意（無くても失敗しない。無いときは、その確かめを `it.todo` で「未実行」と名前に出す）。
 * 必須にしないのは、どれも別のトークン・別のリポを要するか、通信量が多く毎回は流さないものだから
 */
export const OPTIONAL_ENV = {
  /** T76: `Repository: Read` を付けていない GitLab のトークン（403 `insufficient_granular_scope` の確認） */
  gitlabNarrowToken: 'AGASTEER_CONTRACT_GITLAB_NARROW_TOKEN',
  /** T75: 手で作った空の GitHub リポ（owner/repo）。実行の始めに空であることを確かめる */
  emptyGithubRepo: 'AGASTEER_CONTRACT_EMPTY_GITHUB_REPO',
  /** T75: 手で作った空の GitLab プロジェクト（namespace/project）。実行の始めに空であることを確かめる */
  emptyGitlabProject: 'AGASTEER_CONTRACT_EMPTY_GITLAB_PROJECT',
  /** `1` のとき、メディアのアップロードの上限を大きさを変えて測る（記録だけ。通信量が多い） */
  measureMediaLimit: 'AGASTEER_CONTRACT_MEASURE_MEDIA_LIMIT',
} as const

export type ContractHostName = 'github' | 'gitlab'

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

/** 足りない GitLab 側の変数名（無ければ空配列） */
export function missingGitlabEnv(): string[] {
  const missing: string[] = [GITLAB_ENV.token, GITLAB_ENV.project].filter((k) => !readEnv(k))
  const project = readEnv(GITLAB_ENV.project)
  if (project && readEnv(GITLAB_ENV.allowProject) !== project) {
    missing.push(GITLAB_ENV.allowProject)
  }
  return missing
}

/** 両方の不足（GitHub が先） */
export function missingContractEnv(): string[] {
  return [...missingGithubEnv(), ...missingGitlabEnv()]
}

function describeMissing(k: string): string {
  switch (k) {
    case GITHUB_ENV.token:
      return `  - ${k}: GitHub のトークンが無い（テスト用リポだけに Contents: Read and write（Metadata: Read は自動で付く）を付けた fine-grained PAT）`
    case GITHUB_ENV.repo:
      return `  - ${k}: GitHub のテスト用リポが無い（owner/repo の形。中身が消えてよい使い捨てリポ）`
    case GITHUB_ENV.allowRepo:
      return `  - ${k}: テスト専用のリポで、中身が消えてよいことを確認して ${GITHUB_ENV.allowRepo}=<同じリポ名> を指定してください`
    case GITLAB_ENV.token:
      return `  - ${k}: GitLab のトークンが無い（テスト用プロジェクトを触れる Personal access token。要る権限は手順書）`
    case GITLAB_ENV.project:
      return `  - ${k}: GitLab のテスト用プロジェクトが無い（namespace/project の形。URL でなくパス。中身が消えてよい使い捨てプロジェクト）`
    case GITLAB_ENV.allowProject:
      return `  - ${k}: テスト専用のプロジェクトで、中身が消えてよいことを確認して ${GITLAB_ENV.allowProject}=<同じパス> を指定してください`
    default:
      return `  - ${k}`
  }
}

export function contractMissingMessage(missing: string[]): string {
  return [
    '契約テストを実行できません。環境変数が足りません（GitHub と GitLab の両方が要ります。黙って skip はしません）。',
    ...missing.map(describeMissing),
    '手順: docs/development/contract-tests.md',
  ].join('\n')
}

export interface GithubContractEnv {
  token: string
  /** owner/repo */
  repo: string
}

export interface GitlabContractEnv {
  token: string
  /** namespace/…/project */
  project: string
}

/** 足りなければ明確なエラーで投げる */
export function requireGithubEnv(): GithubContractEnv {
  const missing = missingGithubEnv()
  if (missing.length > 0) throw new Error(contractMissingMessage(missing))
  const repo = readEnv(GITHUB_ENV.repo) as string
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) {
    throw new Error(`${GITHUB_ENV.repo} は owner/repo の形で指定してください`)
  }
  return { token: readEnv(GITHUB_ENV.token) as string, repo }
}

/** 足りなければ明確なエラーで投げる */
export function requireGitlabEnv(): GitlabContractEnv {
  const missing = missingGitlabEnv()
  if (missing.length > 0) throw new Error(contractMissingMessage(missing))
  const project = readEnv(GITLAB_ENV.project) as string
  // URL を入れる誤りを止める（アプリの保存値は URL だが、ここはパス）
  if (!/^[\w.-]+(\/[\w.-]+)+$/.test(project)) {
    throw new Error(
      `${GITLAB_ENV.project} は namespace/project の形（https:// を付けないパス）で指定してください`
    )
  }
  return { token: readEnv(GITLAB_ENV.token) as string, project }
}
