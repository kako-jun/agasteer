import { afterEach, describe, expect, it, vi } from 'vitest'
import { branchCreatedAt, makeBranchName, sweepStaleContractBranches } from './github-api'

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
      return new Response(JSON.stringify(branches.map((b) => ({ ref: `refs/heads/${b}` }))), {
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

  it('makeBranchName の時刻を branchCreatedAt が読み戻せる', () => {
    const d = new Date('2026-01-02T03:04:05Z')
    expect(branchCreatedAt(makeBranchName(d))).toBe(d.getTime())
  })
})
