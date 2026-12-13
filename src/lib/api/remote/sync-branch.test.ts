import { afterEach, describe, expect, it, vi } from 'vitest'
import { getSyncBranch, setBranchOverrideForTest } from './sync-branch'
import { GithubRemote } from './github-remote'
import { GitLabRemote } from './gitlab-remote'

describe('getSyncBranch（契約テスト用の注入点）', () => {
  afterEach(() => setBranchOverrideForTest(null))

  it('上書きが無ければ既定ブランチをそのまま返す（従来どおり）', () => {
    expect(getSyncBranch('develop')).toBe('develop')
    expect(getSyncBranch('main')).toBe('main')
  })

  it('既定ブランチが無ければ main（従来の `|| main` と同じ）', () => {
    expect(getSyncBranch(undefined)).toBe('main')
    expect(getSyncBranch(null)).toBe('main')
    expect(getSyncBranch('')).toBe('main')
  })

  it('上書きがあればそれを返し、解除すれば元に戻る', () => {
    setBranchOverrideForTest('contract-x')
    expect(getSyncBranch('main')).toBe('contract-x')
    expect(getSyncBranch(undefined)).toBe('contract-x')
    setBranchOverrideForTest(null)
    expect(getSyncBranch('main')).toBe('main')
  })

  it('空文字の上書きは解除と同じ', () => {
    setBranchOverrideForTest('')
    expect(getSyncBranch('trunk')).toBe('trunk')
  })
})

/** 既定ブランチ `trunk` を返すリポ情報の応答（GitHub は default_branch、GitLab は default_branch・empty_repo） */
function stubRepoInfo(): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () =>
        new Response(JSON.stringify({ default_branch: 'trunk', empty_repo: false }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
    )
  )
}

describe('同期先ブランチの上書きは GitHub 版・GitLab 版の SyncRemote の両方に効く（#385）', () => {
  afterEach(() => {
    setBranchOverrideForTest(null)
    vi.unstubAllGlobals()
  })

  const remotes = {
    github: () => new GithubRemote({ repoName: 'owner/repo', token: 't' }),
    gitlab: () => new GitLabRemote({ projectPath: 'group/project', token: 't' }),
  }

  it.each(Object.keys(remotes) as (keyof typeof remotes)[])(
    '%s: 上書きが無ければ既定ブランチ、あればそのブランチ',
    async (host) => {
      stubRepoInfo()
      const before = await remotes[host]().getRepoInfo()
      expect(before.kind === 'ok' && before.branch).toBe('trunk')
      setBranchOverrideForTest('contract-x')
      const after = await remotes[host]().getRepoInfo()
      expect(after.kind === 'ok' && after.branch).toBe('contract-x')
    }
  )
})
