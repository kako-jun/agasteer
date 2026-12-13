import { afterEach, describe, expect, it, vi } from 'vitest'
import { makeBranchName } from './branch-name'
import {
  deleteAllFiles,
  deleteBranch,
  protectionProblem,
  sweepStaleContractBranches,
  unprotectAndDeleteBranch,
  unprotectBranch,
} from './gitlab-api'

// ネットワークには出ない（fetch をスタブ）。GitLab の契約テストの後始末が消す対象と順序（保護を外してから消す）の確認。
// スタブはブランチの一覧を search で絞らずにそのまま返す（前方一致が効かない・違う読み方をされた場合の形）。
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

  it('search の前方一致が効かず（部分一致・無視）全ブランチが返っても、古い契約用ブランチだけを消す', async () => {
    const old = makeBranchName(new Date(Date.now() - 48 * HOUR))
    const fresh = makeBranchName(new Date(Date.now() - 1 * HOUR))
    const ops = stubFetch(
      ['main', 'feature-x', 'my-contract-20200101T000000Z-x', old, fresh],
      'main'
    )
    await sweepStaleContractBranches(t)
    expect(ops).toEqual([`unprotect ${old}`, `delete ${old}`])
  })
})

describe('壊す補助関数はブランチ名を確かめる（GitLab）', () => {
  afterEach(() => vi.unstubAllGlobals())
  const t = { token: 't', project: 'g/p' }

  it('deleteBranch・unprotectBranch・unprotectAndDeleteBranch は contract- で始まらない名前を、通信の前に拒む', async () => {
    const fn = vi.fn(async () => new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', fn)
    for (const name of ['main', 'feature-x', 'my-contract-20200101T000000Z-x']) {
      await expect(deleteBranch(t, name)).rejects.toThrow('contract-')
      await expect(unprotectBranch(t, name)).rejects.toThrow('contract-')
      await expect(unprotectAndDeleteBranch(t, name)).rejects.toThrow('contract-')
    }
    expect(fn).not.toHaveBeenCalled()
  })

  it('deleteAllFiles は contract- で始まらない名前を、通信の前に拒む', async () => {
    const fn = vi.fn(async () => new Response('{}'))
    vi.stubGlobal('fetch', fn)
    await expect(deleteAllFiles(t, 'main')).rejects.toThrow('contract-')
    expect(fn).not.toHaveBeenCalled()
  })

  it('deleteAllFiles は既定ブランチ（名前が contract- で始まっても）を、書き込みの前に拒む', async () => {
    const def = makeBranchName(new Date(Date.now() - HOUR))
    const fn = vi.fn(async (_url: string, init?: RequestInit) => {
      expect(init?.method ?? 'GET').toBe('GET')
      return new Response(JSON.stringify({ default_branch: def, empty_repo: false }))
    })
    vi.stubGlobal('fetch', fn)
    await expect(deleteAllFiles(t, def)).rejects.toThrow('既定ブランチ')
    expect(fn).toHaveBeenCalledTimes(1)
  })

  it('unprotectAndDeleteBranch は両方失敗したとき、両方の理由を伝える', async () => {
    const name = makeBranchName()
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        String(url).includes('/protected_branches/')
          ? new Response(null, { status: 403 })
          : new Response(null, { status: 500 })
      )
    )
    const err = await unprotectAndDeleteBranch(t, name).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(AggregateError)
    expect((err as Error).message).toContain('保護を外せません（HTTP 403）')
    expect((err as Error).message).toContain('消せません（HTTP 500）')
  })

  it('unprotectAndDeleteBranch は保護を外すのに失敗しても消すのは試し、保護の失敗を伝える', async () => {
    const name = makeBranchName()
    const ops: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const isUnprotect = String(url).includes('/protected_branches/')
        ops.push(isUnprotect ? 'unprotect' : 'delete')
        return new Response(null, { status: isUnprotect ? 403 : 204 })
      })
    )
    await expect(unprotectAndDeleteBranch(t, name)).rejects.toThrow('保護を外せません（HTTP 403）')
    expect(ops).toEqual(['unprotect', 'delete'])
  })
})

describe('protectionProblem（GitLab の保護が本番と同じ条件か）', () => {
  const ok = { allowForcePush: false, pushAccessLevels: [40], mergeAccessLevels: [40] }

  it('push・merge が Maintainers（40）だけで force push 不可なら問題なし', () => {
    expect(protectionProblem(ok)).toBeNull()
  })

  it('保護が無い・force push を許す・push や merge が 40 以外・空なら理由を返す', () => {
    expect(protectionProblem(null)).toContain('保護が効いていません')
    expect(protectionProblem({ ...ok, allowForcePush: true })).toContain('force push')
    expect(protectionProblem({ ...ok, pushAccessLevels: [30] })).toContain('push')
    expect(protectionProblem({ ...ok, pushAccessLevels: [40, 30] })).toContain('push')
    expect(protectionProblem({ ...ok, pushAccessLevels: [] })).toContain('push')
    expect(protectionProblem({ ...ok, mergeAccessLevels: [0] })).toContain('merge')
    expect(protectionProblem({ ...ok, mergeAccessLevels: [] })).toContain('merge')
  })
})
