import { afterEach, describe, expect, it, vi } from 'vitest'
import { branchCreatedAt, makeBranchName } from './branch-name'
import { deleteAllFiles, deleteBranch, sweepStaleContractBranches } from './github-api'

// ネットワークには出ない（fetch をスタブ）。契約テストの後始末が消す対象の確認。
const HOUR = 60 * 60 * 1000

function stubFetch(branches: string[], defaultBranch: string) {
  const deleted: string[] = []
  const fn = vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    const u = String(url)
    if (method === 'GET' && u.endsWith('/repos/o/r')) {
      return new Response(JSON.stringify({ default_branch: defaultBranch }), { status: 200 })
    }
    if (method === 'GET' && u.includes('/git/matching-refs/heads/contract-')) {
      const page = Number(new URL(u).searchParams.get('page') ?? '1')
      const slice = branches.slice((page - 1) * 100, page * 100)
      return new Response(JSON.stringify(slice.map((b) => ({ ref: `refs/heads/${b}` }))), {
        status: 200,
      })
    }
    if (method === 'DELETE' && u.includes('/git/refs/heads/')) {
      deleted.push(decodeURIComponent(u.split('/git/refs/heads/')[1]))
      return new Response(null, { status: 204 })
    }
    return new Response('unexpected', { status: 500 })
  })
  vi.stubGlobal('fetch', fn)
  return deleted
}

describe('sweepStaleContractBranches', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('24 時間より古い contract-* だけを消す', async () => {
    const old = makeBranchName(new Date(Date.now() - 48 * HOUR))
    const fresh = makeBranchName(new Date(Date.now() - 1 * HOUR))
    const deleted = stubFetch([old, fresh, 'contract-notadate', 'contract-x-y'], 'main')
    await sweepStaleContractBranches('t', 'o/r')
    expect(deleted).toEqual([old])
  })

  it('既定ブランチは、名前が contract- で始まっても消さない', async () => {
    const old = makeBranchName(new Date(Date.now() - 48 * HOUR))
    const deleted = stubFetch([old], old)
    await sweepStaleContractBranches('t', 'o/r')
    expect(deleted).toEqual([])
  })

  it('contract- で始まらないブランチは一覧に出ても消さない', async () => {
    const deleted = stubFetch(['main', 'feature-old', 'xcontract-20200101T000000Z-abc'], 'main')
    await sweepStaleContractBranches('t', 'o/r')
    expect(deleted).toEqual([])
  })

  it('100 件を超えるブランチ（2 ページ）でも 2 ページ目の古いものを消す', async () => {
    const fresh = Array.from({ length: 100 }, (_, i) => makeBranchName(new Date(Date.now() - i)))
    const old = makeBranchName(new Date(Date.now() - 72 * HOUR))
    const deleted = stubFetch([...fresh, old, 'main'], 'main')
    await sweepStaleContractBranches('t', 'o/r')
    expect(deleted).toEqual([old])
  })

  it('matching-refs が前方一致を効かせず全ブランチを返しても、古い契約用ブランチだけを消す', async () => {
    const old = makeBranchName(new Date(Date.now() - 48 * HOUR))
    const fresh = makeBranchName(new Date(Date.now() - 1 * HOUR))
    const deleted = stubFetch(
      ['main', 'feature-x', 'my-contract-20200101T000000Z-x', old, fresh],
      'main'
    )
    await sweepStaleContractBranches('t', 'o/r')
    expect(deleted).toEqual([old])
  })

  it('makeBranchName の時刻を branchCreatedAt が読み戻せる', () => {
    const d = new Date('2026-01-02T03:04:05Z')
    expect(branchCreatedAt(makeBranchName(d))).toBe(d.getTime())
  })
})

describe('壊す補助関数はブランチ名を確かめる（GitHub）', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('deleteBranch は contract- で始まらない名前を、通信の前に拒む', async () => {
    const fn = vi.fn(async () => new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', fn)
    for (const name of ['main', 'feature-x', 'my-contract-20200101T000000Z-x']) {
      await expect(deleteBranch('t', 'o/r', name)).rejects.toThrow('contract-')
    }
    expect(fn).not.toHaveBeenCalled()
  })

  it('deleteAllFiles は contract- で始まらない名前を、通信の前に拒む', async () => {
    const fn = vi.fn(async () => new Response('{}'))
    vi.stubGlobal('fetch', fn)
    await expect(deleteAllFiles('t', 'o/r', 'main')).rejects.toThrow('contract-')
    expect(fn).not.toHaveBeenCalled()
  })

  it('deleteAllFiles は既定ブランチ（名前が contract- で始まっても）を、書き込みの前に拒む', async () => {
    const def = makeBranchName(new Date(Date.now() - HOUR))
    const fn = vi.fn(async (_url: string, init?: RequestInit) => {
      expect(init?.method ?? 'GET').toBe('GET')
      return new Response(JSON.stringify({ default_branch: def }))
    })
    vi.stubGlobal('fetch', fn)
    await expect(deleteAllFiles('t', 'o/r', def)).rejects.toThrow('既定ブランチ')
    expect(fn).toHaveBeenCalledTimes(1)
  })
})
