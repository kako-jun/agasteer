/**
 * #360 T37: 手動 Push を check_failed で中止するときのコード・文言キーが、
 * 旧実装（送信側 pushAllWithTreeAPI が同じ原因で返していたもの）と一致することを確認する。
 * 同じ fetch 応答を (1) fetchRemoteHeadSha → describeStaleCheckFailure と
 * (2) pushAllWithTreeAPI に与え、両者の errorCode・message・httpStatus を比べる。
 */
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest'
import { createFetchMock, makeSettings, makeNote, makeLeaf, type FetchMock } from './fetch-mock'

const storageBacking = new Map<string, string>()
;(globalThis as any).localStorage = {
  getItem: (k: string) => storageBacking.get(k) ?? null,
  setItem: (k: string, v: string) => void storageBacking.set(k, v),
  removeItem: (k: string) => void storageBacking.delete(k),
  clear: () => storageBacking.clear(),
  key: (i: number) => Array.from(storageBacking.keys())[i] ?? null,
  get length() {
    return storageBacking.size
  },
}

const { fetchRemoteHeadSha, pushAllWithTreeAPI } = await import('../../github')
const { describeStaleCheckFailure } = await import('../../../actions/stale-check-failure')

let mock: FetchMock
beforeEach(() => {
  mock = createFetchMock()
  vi.stubGlobal('fetch', mock.fn)
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const RL = { 'X-RateLimit-Remaining': '0' }
type Spec = { status: number; headers?: Record<string, string> }
const cases: Array<[string, Spec | null, Spec | null]> = [
  ['repo 401', { status: 401 }, null],
  ['repo 403（権限）', { status: 403 }, null],
  ['repo 404', { status: 404 }, null],
  ['repo 500', { status: 500 }, null],
  ['repo 403＋レート制限', { status: 403, headers: RL }, null],
  ['repo 429', { status: 429 }, null],
  ['ref 401', null, { status: 401 }],
  ['ref 403（権限）', null, { status: 403 }],
  ['ref 500', null, { status: 500 }],
  ['ref 403＋レート制限', null, { status: 403, headers: RL }],
  ['ref 429', null, { status: 429 }],
]

function stub(repo: Spec | null, ref: Spec | null) {
  const m = createFetchMock()
  if (repo) m.on('GET', '/repos/owner/repo', { ...repo, json: {} })
  else m.on('GET', '/repos/owner/repo', { json: { default_branch: 'main' } })
  if (ref) m.on('GET', '/git/ref/heads/main', { ...ref, json: {} })
  vi.stubGlobal('fetch', m.fn)
}

describe('中止時のコード・文言キーは旧 Push の送信側と同じ', () => {
  it.each(cases)('%s', async (_n, repo, ref) => {
    stub(repo, ref)
    const head = await fetchRemoteHeadSha(makeSettings())
    const failure = describeStaleCheckFailure(head, makeSettings())

    stub(repo, ref)
    const old = await pushAllWithTreeAPI([makeLeaf()], [makeNote()], makeSettings())

    expect(old.success).toBe(false)
    expect(failure.messageKey).toBe(old.message)
    expect(failure.errorCode).toBe(old.errorCode)
    expect(failure.httpStatus).toBe(old.httpStatus)
  })

  it('設定不正（トークン未設定）', async () => {
    const s = makeSettings({ token: '' })
    const head = await fetchRemoteHeadSha(s)
    const failure = describeStaleCheckFailure(head, s)
    const old = await pushAllWithTreeAPI([makeLeaf()], [makeNote()], s)
    expect(failure.messageKey).toBe(old.message)
    expect(failure.errorCode).toBe(old.errorCode)
  })

  it('通信例外（fetch が throw）', async () => {
    const throwing = vi.fn(async () => {
      throw new Error('offline')
    })
    vi.stubGlobal('fetch', throwing)
    const head = await fetchRemoteHeadSha(makeSettings())
    const failure = describeStaleCheckFailure(head, makeSettings())
    const old = await pushAllWithTreeAPI([makeLeaf()], [makeNote()], makeSettings())
    expect(failure.messageKey).toBe(old.message)
    expect(failure.errorCode).toBe(old.errorCode)
    expect(failure.httpStatus).toBe(old.httpStatus)
  })
})
