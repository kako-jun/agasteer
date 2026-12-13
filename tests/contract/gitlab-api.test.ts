import { afterEach, describe, expect, it, vi } from 'vitest'
import { makeBranchName } from './branch-name'
import { sweepStaleContractBranches } from './gitlab-api'

// ネットワークには出ない（fetch をスタブ）。GitLab の契約テストの後始末が消す対象と順序（保護を外してから消す）の確認。
const HOUR = 60 * 60 * 1000
const PROJECT = '/api/v4/projects/g%2Fp'

function stubFetch(branches: string[], defaultBranch: string) {
  const ops: string[] = []
  const fn = vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    const u = new URL(String(url))
    expect(init?.redirect).toBe('error')
    if (method === 'GET' && u.pathname === PROJECT) {
      return new Response(JSON.stringify({ default_branch: defaultBranch, empty_repo: false }))
    }
    if (method === 'GET' && u.pathname === `${PROJECT}/repository/branches`) {
      expect(u.searchParams.get('search')).toBe('^contract-')
      const page = Number(u.searchParams.get('page') ?? '1')
      const slice = branches.slice((page - 1) * 100, page * 100)
      return new Response(JSON.stringify(slice.map((name) => ({ name }))))
    }
    if (method === 'DELETE' && u.pathname.startsWith(`${PROJECT}/protected_branches/`)) {
      ops.push(`unprotect ${decodeURIComponent(u.pathname.split('/').pop()!)}`)
      return new Response(null, { status: 404 })
    }
    if (method === 'DELETE' && u.pathname.startsWith(`${PROJECT}/repository/branches/`)) {
      ops.push(`delete ${decodeURIComponent(u.pathname.split('/').pop()!)}`)
      return new Response(null, { status: 204 })
    }
    return new Response('unexpected', { status: 500 })
  })
  vi.stubGlobal('fetch', fn)
  return ops
}

describe('sweepStaleContractBranches（GitLab）', () => {
  afterEach(() => vi.unstubAllGlobals())
  const t = { token: 't', project: 'g/p' }

  it('24 時間より古い contract-* だけを、保護を外してから消す（保護が無い 404 は無視）', async () => {
    const old = makeBranchName(new Date(Date.now() - 48 * HOUR))
    const fresh = makeBranchName(new Date(Date.now() - 1 * HOUR))
    const ops = stubFetch([old, fresh, 'contract-notadate'], 'main')
    await sweepStaleContractBranches(t)
    expect(ops).toEqual([`unprotect ${old}`, `delete ${old}`])
  })

  it('既定ブランチは、名前が contract- で始まっても消さない', async () => {
    const old = makeBranchName(new Date(Date.now() - 48 * HOUR))
    const ops = stubFetch([old], old)
    await sweepStaleContractBranches(t)
    expect(ops).toEqual([])
  })

  it('100 件を超えるブランチ（2 ページ）でも 2 ページ目の古いものを消す', async () => {
    const fresh = Array.from({ length: 100 }, (_, i) => makeBranchName(new Date(Date.now() - i)))
    const old = makeBranchName(new Date(Date.now() - 72 * HOUR))
    const ops = stubFetch([...fresh, old], 'main')
    await sweepStaleContractBranches(t)
    expect(ops).toEqual([`unprotect ${old}`, `delete ${old}`])
  })
})
