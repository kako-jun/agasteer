/**
 * 実機の契約テスト: 空のリポジトリの初期化（#385 / 設計書 §4.3）。T75。
 *
 * §4.3: 毎回はリポの作り直しが要り、テスト用トークンにその権限を持たせたくない。偽リモートでは毎回流す。
 * 実機は、Push の初期化を変えた PR のときだけ、手で作った空のリポ（両方）で流す。
 * そのため、空のリポを環境変数で渡したときだけ流し、無ければ `it.todo` で「未実行」と名前に出す（黙って skip しない）。
 *
 * 渡したリポが空でなければ、何も書かずに失敗する（本物のリポを指す事故の防止。空であることが許可の印）。
 * 流したあとは空でなくなるので、次に流すときは作り直す。空のリポには既定ブランチが無いので、
 * 同期先ブランチの上書きは使わない（アプリの通常どおり、既定ブランチへ最初のコミットを作る）。
 *
 * #385: 下書き。書いたが実機では未実行（トークンが来てから流して直す）。
 */
import 'fake-indexeddb/auto'
import { describe, expect, it } from 'vitest'
import type { Settings } from '../../src/lib/types'
import { GITHUB_ENV, GITLAB_ENV, OPTIONAL_ENV, readEnv, type ContractHostName } from './env'
import { TIMEOUT, baseState, contentByTitle, loadApp, switchToFreshDevice, why } from './harness'
import * as gh from './github-api'
import * as gl from './gitlab-api'
import { HOST_NAMES } from './hosts'

const app = await loadApp()

interface EmptyTarget {
  envName: string
  settings: Settings
  isEmpty(): Promise<boolean>
}

const BASE = { theme: 'yomi', toolName: 'Agasteer', locale: 'ja' } as const

/** 空のリポの指定（無ければ null）。トークンは本体の契約テストと同じもの */
function emptyTarget(name: ContractHostName): EmptyTarget | null {
  if (name === 'github') {
    const repo = readEnv(OPTIONAL_ENV.emptyGithubRepo)
    const token = readEnv(GITHUB_ENV.token)
    if (!repo || !token) return null
    return {
      envName: OPTIONAL_ENV.emptyGithubRepo,
      settings: { ...BASE, token, repoName: repo },
      isEmpty: async () =>
        (await gh.getBranchHead(token, repo, await gh.getDefaultBranch(token, repo))) === null,
    }
  }
  const project = readEnv(OPTIONAL_ENV.emptyGitlabProject)
  const token = readEnv(GITLAB_ENV.token)
  if (!project || !token) return null
  return {
    envName: OPTIONAL_ENV.emptyGitlabProject,
    settings: { ...BASE, token: '', gitlabToken: token, repoName: `https://gitlab.com/${project}` },
    isEmpty: async () => (await gl.getProject({ token, project })).isEmpty,
  }
}

describe.each(HOST_NAMES)('契約テスト（空のリポ）: %s', (name) => {
  const target = emptyTarget(name)
  if (!target) {
    const envName =
      name === 'github' ? OPTIONAL_ENV.emptyGithubRepo : OPTIONAL_ENV.emptyGitlabProject
    it.todo(
      `T75 空のリポジトリの初期化（未実行: ${envName} が無い。§4.3 のとおり手で作った空のリポで流す）`
    )
    return
  }

  it(
    'T75 空のリポジトリの初期化（最初の Push → 別端末で Pull）',
    async () => {
      expect(
        await target.isEmpty(),
        `${target.envName} のリポが空ではありません。何も書かずに止めます（空のリポを作り直して渡してください）`
      ).toBe(true)

      // 空のリポの Pull は「空の成功」
      const emptyPull = await app.pullFromGitHub(target.settings)
      expect(emptyPull.success, `空の Pull: ${why(emptyPull)}`).toBe(true)
      expect(emptyPull.leaves).toEqual([])

      const { leaves, notes, metadata } = baseState(`T75-${Date.now()}`)
      const pushed = await app.pushAllWithTreeAPI({
        leaves,
        notes,
        settings: target.settings,
        localMetadata: metadata,
      })
      expect(pushed.success, `最初の Push: ${why(pushed)}`).toBe(true)

      switchToFreshDevice()
      const pull = await app.pullFromGitHub(target.settings)
      expect(pull.success, `Pull: ${why(pull)}`).toBe(true)
      expect(contentByTitle(pull.leaves)).toEqual(contentByTitle(leaves))
    },
    TIMEOUT
  )
})
