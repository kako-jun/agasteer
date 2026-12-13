import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ContractWriteBlocked,
  checkWrite,
  installWriteGuard,
  type WriteGuardScope,
} from './write-guard'

// ネットワークには出ない。契約テストの書き込みの見張りが、契約用ブランチ以外への書き込みを止めることの確認
const BRANCH = 'contract-20260101T000000Z-abc123'
const OLD = 'contract-20200101T000000Z-old111'
const GH: WriteGuardScope = { host: 'github', target: 'o/r', branch: BRANCH }
const GL: WriteGuardScope = { host: 'gitlab', target: 'g/sub/p', branch: BRANCH }
const GH_API = 'https://api.github.com'
const GL_PROJECT = `https://gitlab.com/api/v4/projects/${encodeURIComponent('g/sub/p')}`
const GL_MEDIA = `https://gitlab.com/api/v4/projects/${encodeURIComponent('g/sub/p-media')}`

function req(method: string, url: string, body?: Record<string, unknown>) {
  return { method, url, body }
}

const allowed = (scope: WriteGuardScope, r: ReturnType<typeof req>) =>
  expect(checkWrite(scope, r)).toBeNull()
const blocked = (scope: WriteGuardScope, r: ReturnType<typeof req>) =>
  expect(checkWrite(scope, r)).toEqual(expect.any(String))

describe('checkWrite（GitHub）', () => {
  it('読み取りは止めない', () => {
    allowed(GH, req('GET', `${GH_API}/repos/o/r/git/ref/heads/main`))
    allowed(GH, req('HEAD', `${GH_API}/repos/other/x`))
  })

  it('Contents API の PUT・DELETE は branch が契約用ブランチのときだけ通す', () => {
    allowed(GH, req('PUT', `${GH_API}/repos/o/r/contents/.gitkeep`, { branch: BRANCH }))
    allowed(GH, req('DELETE', `${GH_API}/repos/o/r/contents/a.md`, { branch: BRANCH }))
  })

  it('branch なしの Contents API の PUT（initEmptyRepo の形＝既定ブランチへ書く）を止める', () => {
    blocked(GH, req('PUT', `${GH_API}/repos/o/r/contents/.gitkeep`, { message: 'Initialize' }))
    blocked(GH, req('PUT', `${GH_API}/repos/o/r/contents/.gitkeep`, undefined))
  })

  it('別のブランチへ向いた Contents API の PUT・DELETE を止める', () => {
    blocked(GH, req('PUT', `${GH_API}/repos/o/r/contents/a.md`, { branch: 'main' }))
    blocked(GH, req('DELETE', `${GH_API}/repos/o/r/contents/a.md`, { branch: OLD }))
  })

  it('ref の更新は契約用ブランチだけ、作成も契約用ブランチだけ', () => {
    allowed(GH, req('PATCH', `${GH_API}/repos/o/r/git/refs/heads/${BRANCH}`, { sha: 'x' }))
    blocked(GH, req('PATCH', `${GH_API}/repos/o/r/git/refs/heads/main`, { sha: 'x' }))
    blocked(GH, req('PATCH', `${GH_API}/repos/o/r/git/refs/heads/${OLD}`, { sha: 'x' }))
    allowed(GH, req('POST', `${GH_API}/repos/o/r/git/refs`, { ref: `refs/heads/${BRANCH}` }))
    blocked(GH, req('POST', `${GH_API}/repos/o/r/git/refs`, { ref: 'refs/heads/main' }))
  })

  it('ref の削除は contract- で始まるものだけ（古い契約用ブランチの掃除は通す）', () => {
    allowed(GH, req('DELETE', `${GH_API}/repos/o/r/git/refs/heads/${OLD}`))
    blocked(GH, req('DELETE', `${GH_API}/repos/o/r/git/refs/heads/main`))
    blocked(GH, req('DELETE', `${GH_API}/repos/o/r/git/refs/heads/my-contract-x`))
  })

  it('ref を動かさないオブジェクトの作成は通す', () => {
    allowed(GH, req('POST', `${GH_API}/repos/o/r/git/trees`, { tree: [] }))
    allowed(GH, req('POST', `${GH_API}/repos/o/r/git/commits`, { tree: 't' }))
  })

  it('契約用の -media だけはブランチを見ずに通し、メディアのリポの作成も名前が一致するときだけ', () => {
    allowed(GH, req('PUT', `${GH_API}/repos/o/r-media/contents/a.png`, { content: '' }))
    allowed(GH, req('DELETE', `${GH_API}/repos/o/r-media/contents/a.png`, { sha: 's' }))
    allowed(GH, req('PATCH', `${GH_API}/repos/o/r-media/git/refs/heads/main`, { force: true }))
    allowed(GH, req('POST', `${GH_API}/user/repos`, { name: 'r-media' }))
    blocked(GH, req('POST', `${GH_API}/user/repos`, { name: 'r' }))
    blocked(GH, req('DELETE', `${GH_API}/repos/o/r-media/git/refs/heads/main`))
  })

  it('対象外のリポ・知らない API・別の同期先への書き込みを止める', () => {
    blocked(GH, req('PUT', `${GH_API}/repos/o/other/contents/a.md`, { branch: BRANCH }))
    blocked(GH, req('PUT', `${GH_API}/repos/x/r-media/contents/a.png`, {}))
    blocked(GH, req('DELETE', `${GH_API}/repos/o/r`))
    blocked(GH, req('POST', `${GL_PROJECT}/repository/commits`, { branch: BRANCH }))
  })

  it('branch: null（メディアだけのテスト）はノートのリポへの書き込みをすべて止める', () => {
    const scope = { ...GH, branch: null }
    blocked(scope, req('PUT', `${GH_API}/repos/o/r/contents/a.md`, { branch: BRANCH }))
    blocked(scope, req('DELETE', `${GH_API}/repos/o/r/git/refs/heads/${OLD}`))
    allowed(scope, req('PUT', `${GH_API}/repos/o/r-media/contents/a.png`, {}))
  })
})

describe('checkWrite（GitLab）', () => {
  it('Commits API は branch が契約用ブランチのときだけ通す', () => {
    allowed(GL, req('POST', `${GL_PROJECT}/repository/commits`, { branch: BRANCH }))
    blocked(GL, req('POST', `${GL_PROJECT}/repository/commits`, { branch: 'main' }))
    blocked(GL, req('POST', `${GL_PROJECT}/repository/commits`, { actions: [] }))
  })

  it('ブランチの作成・保護は契約用ブランチだけ', () => {
    allowed(GL, req('POST', `${GL_PROJECT}/repository/branches?branch=${BRANCH}&ref=main`))
    blocked(GL, req('POST', `${GL_PROJECT}/repository/branches?branch=main&ref=x`))
    allowed(GL, req('POST', `${GL_PROJECT}/protected_branches`, { name: BRANCH }))
    blocked(GL, req('POST', `${GL_PROJECT}/protected_branches`, { name: 'main' }))
  })

  it('ブランチの削除・保護の解除は contract- で始まるものだけ', () => {
    allowed(GL, req('DELETE', `${GL_PROJECT}/repository/branches/${OLD}`))
    allowed(GL, req('DELETE', `${GL_PROJECT}/protected_branches/${BRANCH}`))
    blocked(GL, req('DELETE', `${GL_PROJECT}/repository/branches/main`))
    blocked(GL, req('DELETE', `${GL_PROJECT}/protected_branches/main`))
  })

  it('契約用の -media は Commits API とプロジェクトの作成（名前が一致）だけ通す', () => {
    allowed(GL, req('POST', `${GL_MEDIA}/repository/commits`, { branch: 'main' }))
    allowed(GL, req('POST', 'https://gitlab.com/api/v4/projects', { path: 'p-media' }))
    blocked(GL, req('POST', 'https://gitlab.com/api/v4/projects', { path: 'p' }))
    blocked(GL, req('DELETE', `${GL_MEDIA}/repository/branches/main`))
  })

  it('対象外のプロジェクト・知らない書き込み・別の同期先への書き込みを止める', () => {
    const other = `https://gitlab.com/api/v4/projects/${encodeURIComponent('g/other')}`
    blocked(GL, req('POST', `${other}/repository/commits`, { branch: BRANCH }))
    blocked(GL, req('PUT', `${GL_PROJECT}/repository/files/a.md`, { branch: BRANCH }))
    blocked(GL, req('PUT', `${GH_API}/repos/o/r/contents/a.md`, { branch: BRANCH }))
  })
})

describe('installWriteGuard', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('止める書き込みは送る前に投げて記録し、許す書き込みと読み取りは元の fetch へ渡す。uninstall で戻す', async () => {
    const inner = vi.fn(async () => new Response('{}', { status: 200 }))
    vi.stubGlobal('fetch', inner)
    const guard = installWriteGuard(GH)
    const body = JSON.stringify({ message: 'Initialize repository', content: '' })
    await expect(
      fetch(`${GH_API}/repos/o/r/contents/.gitkeep`, { method: 'PUT', body })
    ).rejects.toBeInstanceOf(ContractWriteBlocked)
    expect(inner).not.toHaveBeenCalled()
    expect(guard.violations).toHaveLength(1)
    expect(guard.violations[0]).toContain('/repos/o/r/contents/.gitkeep')

    await fetch(`${GH_API}/repos/o/r/contents/a.md`, {
      method: 'PUT',
      body: JSON.stringify({ branch: BRANCH }),
    })
    await fetch(`${GH_API}/repos/o/r/git/ref/heads/main`)
    expect(inner).toHaveBeenCalledTimes(2)

    guard.uninstall()
    expect(globalThis.fetch).toBe(inner)
  })

  it('本文が JSON でない書き込みはブランチを確かめられないので止める', async () => {
    const inner = vi.fn(async () => new Response('{}'))
    vi.stubGlobal('fetch', inner)
    const guard = installWriteGuard(GL)
    await expect(
      fetch(`${GL_PROJECT}/repository/commits`, { method: 'POST', body: 'not json' })
    ).rejects.toBeInstanceOf(ContractWriteBlocked)
    expect(inner).not.toHaveBeenCalled()
    guard.uninstall()
  })
})

describe('installWriteGuard とアプリの経路', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('GitHub の空のブランチの初回コミット（initEmptyRepo）が既定ブランチへ書く PUT を、送る前に止める', async () => {
    const inner = vi.fn(async () => new Response('{}'))
    vi.stubGlobal('fetch', inner)
    const { GithubRemote } = await import('../../src/lib/api/remote/github-remote')
    const guard = installWriteGuard(GH)
    try {
      const result = await new GithubRemote({ token: 't', repoName: 'o/r' })
        .initEmptyRepo()
        .catch((e: unknown) => e)
      expect(result).toBeInstanceOf(ContractWriteBlocked)
      expect(inner).not.toHaveBeenCalled()
      expect(guard.violations).toHaveLength(1)
    } finally {
      guard.uninstall()
    }
  })
})
