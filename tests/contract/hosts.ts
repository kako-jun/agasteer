/**
 * 契約テストの同期先（GitHub・GitLab）を同じ形で扱うための窓口（#385 / 設計書 §4.3）。
 *
 * アプリの設定（`Settings`）の作り方と、テストの準備・後始末（ブランチの作成・保護・削除・全ファイル削除）を
 * 同期先ごとに持つ。テストが確かめる通信（Pull・Push・スナップショット・メディア）は、ここを通さず
 * アプリのコード（`src/lib/api/`）をそのまま呼ぶ。
 *
 * 失敗の期待値（T76）は、アプリのコード（`api/github.ts` の `pushFailure`・`gitlabRepoInfoWording`、
 * `api/github/pull-base.ts` の `repoInfoPullFailure`）から読んだもの。GitLab の分は実機では未確認。
 */
import type { Settings } from '../../src/lib/types'
import { requireGithubEnv, requireGitlabEnv, type ContractHostName } from './env'
import * as gh from './github-api'
import * as gl from './gitlab-api'

export const HOST_NAMES = ['github', 'gitlab'] as const satisfies readonly ContractHostName[]

export interface ExpectedFailure {
  httpStatus: number
  errorCode: string
  message: string
}

export interface ContractHost {
  name: ContractHostName
  /** API に渡すパス（GitHub は owner/repo、GitLab は namespace/project） */
  target: string
  token: string
  /** アプリの設定。トークンは同期先ごとの欄に入れる（GitLab は gitlabToken）。保存値は URL */
  settings(token?: string): Settings
  /** 有効なトークンで、存在しないリポ（プロジェクト）を指す設定 */
  ghostSettings(): Settings
  getDefaultBranch(): Promise<string>
  getBranchHead(branch: string): Promise<string | null>
  createBranchFromDefault(name: string): Promise<void>
  /**
   * GitLab: ブランチを保護し、本番の既定ブランチと同じ条件（push・merge は Maintainers、force push 不可）に
   * なったことを確かめる。
   * GitHub: 何もしない（GitHub の Push は保護の有無で手順が変わらない）
   */
  protectBranch(name: string): Promise<void>
  /** 後始末: 保護を外して消す（GitHub は消すだけ） */
  cleanupBranch(name: string): Promise<void>
  /** 中断で残った 24 時間より古い contract-* ブランチを消す */
  sweepStaleBranches(): Promise<void>
  /** 使い捨てブランチの全ファイルを消すコミットを作る（T78 の前提）。新しい先頭を返す */
  deleteAllFiles(branch: string): Promise<string>
  /** 存在しないブランチを読ませたときの `fetchRemoteHeadSha` の結果（読み取りが上書きに従うかの確かめ） */
  missingBranchHead: { status: string; httpStatus?: number }
  /** T76 の期待値 */
  expected: {
    pull401: ExpectedFailure
    push401: ExpectedFailure
    pull404: ExpectedFailure
    push404: ExpectedFailure
  }
  /** 形だけの無効なトークン（実在しない値） */
  invalidToken: string
}

const BASE_SETTINGS = { theme: 'yomi', toolName: 'Agasteer', locale: 'ja' } as const

function githubHost(): ContractHost {
  const { token, repo } = requireGithubEnv()
  const owner = repo.split('/')[0]
  return {
    name: 'github',
    target: repo,
    token,
    settings: (t = token) => ({ ...BASE_SETTINGS, token: t, repoName: repo }),
    ghostSettings: () => ({
      ...BASE_SETTINGS,
      token,
      repoName: `${owner}/agasteer-contract-no-such-repo-${Date.now()}`,
    }),
    getDefaultBranch: () => gh.getDefaultBranch(token, repo),
    getBranchHead: (b) => gh.getBranchHead(token, repo, b),
    createBranchFromDefault: (b) => gh.createBranchFromDefault(token, repo, b),
    protectBranch: async () => {},
    cleanupBranch: (b) => gh.deleteBranch(token, repo, b),
    sweepStaleBranches: () => gh.sweepStaleContractBranches(token, repo),
    deleteAllFiles: (b) => gh.deleteAllFiles(token, repo, b),
    missingBranchHead: { status: 'empty_repository' },
    expected: {
      pull401: { httpStatus: 401, errorCode: 'E-2003', message: 'github.noPermission' },
      push401: { httpStatus: 401, errorCode: 'E-1002', message: 'github.repoFetchFailed' },
      pull404: { httpStatus: 404, errorCode: 'E-2001', message: 'github.repoNotFound' },
      push404: { httpStatus: 404, errorCode: 'E-1002', message: 'github.repoFetchFailed' },
    },
    invalidToken: 'github_pat_contract_test_invalid_token',
  }
}

function gitlabHost(): ContractHost {
  const { token, project } = requireGitlabEnv()
  const t = { token, project }
  const namespace = project.split('/').slice(0, -1).join('/')
  const url = (path: string) => `https://gitlab.com/${path}`
  return {
    name: 'gitlab',
    target: project,
    token,
    settings: (tok = token) => ({
      ...BASE_SETTINGS,
      token: '',
      gitlabToken: tok,
      repoName: url(project),
    }),
    ghostSettings: () => ({
      ...BASE_SETTINGS,
      token: '',
      gitlabToken: token,
      repoName: url(`${namespace}/agasteer-contract-no-such-project-${Date.now()}`),
    }),
    getDefaultBranch: () => gl.getDefaultBranch(t),
    getBranchHead: (b) => gl.getBranchHead(t, b),
    createBranchFromDefault: (b) => gl.createBranchFromDefault(t, b),
    protectBranch: async (b) => {
      await gl.protectBranch(t, b)
      // 読み直して、本番の既定ブランチと同じ条件（push・merge は Maintainers、force push は不可）か確かめる
      const problem = gl.protectionProblem(await gl.getBranchProtection(t, b))
      if (problem) throw new Error(`ブランチ ${b}: ${problem}`)
    },
    cleanupBranch: (b) => gl.unprotectAndDeleteBranch(t, b),
    sweepStaleBranches: () => gl.sweepStaleContractBranches(t),
    deleteAllFiles: (b) => gl.deleteAllFiles(t, b),
    // GitLab は空でないプロジェクトのブランチ 404 を空と推論しない（§1.4）。読み取りの段階の 404 として返る
    missingBranchHead: { status: 'network_error', httpStatus: 404 },
    expected: {
      pull401: { httpStatus: 401, errorCode: 'E-2003', message: 'settings.gitlab.invalidToken' },
      push401: { httpStatus: 401, errorCode: 'E-1002', message: 'settings.gitlab.invalidToken' },
      pull404: { httpStatus: 404, errorCode: 'E-2001', message: 'github.repoNotFoundOrNoAccess' },
      push404: { httpStatus: 404, errorCode: 'E-1002', message: 'github.repoNotFoundOrNoAccess' },
    },
    invalidToken: 'glpat-contract-test-invalid-token',
  }
}

/** 同期先の窓口を作る（環境変数が無ければ、足りない変数を挙げて投げる） */
export function createHost(name: ContractHostName): ContractHost {
  return name === 'github' ? githubHost() : gitlabHost()
}
