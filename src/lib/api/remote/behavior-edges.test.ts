/**
 * #377: GitHub の正常応答では起きない形の本文のときだけ、挙動が安全側に変わる箇所の固定
 *
 * 旧実装との差（いずれも到達不能な形の応答のときだけ。設計書 gitlab-design.md §4.5）:
 * - D1 Push: base commit 応答に tree.sha が無い → 旧は空 tree として続行（リモートの全ファイルを消す
 *   コミットができる危険）、新は例外で中止（E-1017）
 * - D2 stale 判定: ref 応答に object.sha が無い → 旧は success（commitSha なし）、新は network_error
 * - D3 Push: ref 応答に object はあるが sha が無い → 旧は /git/commits/undefined の 404（E-1007）、新は E-1017
 * - D4 競合比較: blob 応答に content が無い → 旧は空文字として成功、新は失敗（本文は network、metadata は metadataInvalid）
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Settings } from '../../types'

// github.ts はバレル経由で stores を読み、モジュール読み込み時に localStorage に触れる。
// 既存の特性化テストに倣い、スタブしてから動的 import する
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
const { pushAllWithTreeAPI, fetchRemoteHeadSha } = await import('../github')
const { fetchCommitSnapshot } = await import('../github/snapshot')

const settings = { token: 't', repoName: 'o/r' } as Settings
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })

let urls: string[]
function route(table: Array<[RegExp, () => Response]>) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      urls.push(`${init?.method ?? 'GET'} ${url}`)
      for (const [re, make] of table) if (re.test(url)) return make()
      throw new Error(`unexpected request: ${url}`)
    })
  )
}

beforeEach(() => {
  urls = []
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('D1 Push: base commit に tree.sha が無い', () => {
  it('tree の作成に進まず E-1017 で中止する（全ファイルを消すコミットを作らない）', async () => {
    route([
      [/\/repos\/o\/r$/, () => json({ default_branch: 'main' })],
      [/git\/ref\/heads\/main/, () => json({ object: { sha: 'H' } })],
      [/git\/commits\/H/, () => json({ tree: {} })],
    ])
    const r = await pushAllWithTreeAPI([], [], settings)
    expect(r).toMatchObject({ success: false, errorCode: 'E-1017' })
    expect(urls.some((u) => u.startsWith('POST'))).toBe(false)
    expect(urls.some((u) => /git\/trees/.test(u))).toBe(false)
  })
})

describe('D3 Push: ref 応答に sha が無い', () => {
  it('コミットを読みに行かず E-1017', async () => {
    route([
      [/\/repos\/o\/r$/, () => json({ default_branch: 'main' })],
      [/git\/ref\/heads\/main/, () => json({ object: {} })],
    ])
    const r = await pushAllWithTreeAPI([], [], settings)
    expect(r).toMatchObject({ success: false, errorCode: 'E-1017' })
    expect(urls.some((u) => /git\/commits/.test(u))).toBe(false)
  })
})

describe('D2 stale 判定: ref 応答に sha が無い', () => {
  it('success にせず network_error', async () => {
    route([
      [/\/repos\/o\/r$/, () => json({ default_branch: 'main' })],
      [/git\/ref\/heads\/main/, () => json({ object: {} })],
    ])
    const r = await fetchRemoteHeadSha(settings)
    expect(r.status).toBe('network_error')
  })
})

describe('D4 競合比較: blob 応答に content が無い', () => {
  const base = (entryPath: string) =>
    route([
      [/git\/commits\/C/, () => json({ tree: { sha: 'T' } })],
      [
        /git\/trees\/T/,
        () =>
          json({
            truncated: false,
            tree: [{ path: entryPath, mode: '100644', type: 'blob', sha: 'B' }],
          }),
      ],
      [/git\/blobs\/B/, () => json({})],
    ])
  const opts = () => ({ includeArchive: false, contentCache: new Map<string, string>() })

  it('リーフ本文なら network', async () => {
    base('.agasteer/notes/n/a.md')
    expect(await fetchCommitSnapshot(settings, 'C', opts())).toMatchObject({
      status: 'error',
      reason: 'network',
    })
  })

  it('metadata.json なら metadataInvalid', async () => {
    base('.agasteer/notes/metadata.json')
    expect(await fetchCommitSnapshot(settings, 'C', opts())).toMatchObject({
      status: 'error',
      reason: 'metadataInvalid',
    })
  })
})
