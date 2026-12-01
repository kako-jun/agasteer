/**
 * Pull の読み込みを厳しくする（#332 A）
 *
 * Pull は「1 つのコミットの完全な状態を全部読めた時だけ成功」とする。
 * - ブランチの ref は必須（404/409 は空リポジトリ、それ以外の失敗は Pull の失敗）
 * - tree と本文は、ref で得たコミットに固定して読む
 * - tree の 404/409 は、そのコミットの tree が空 tree の場合だけ空の成功
 * - metadata.json が読めなければ失敗（ファイル自体が壊れている場合だけ初期値）
 * - 失敗した Pull は、コールバック（= ストア・キャッシュへの反映）も commitSha も残さない
 */

import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest'

import { createFetchMock, makeSettings, b64, type FetchMock } from './fetch-mock'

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

const { pullFromGitHub, pullArchive } = await import('../../github')
const { calculateGitBlobSha, calculateGitBlobShaFromBytes } = await import('../sha')

const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'
const REPO = 'https://api.github.com/repos/owner/repo'
const NOTES = '.agasteer/notes'
const ARCHIVE = '.agasteer/archive'
const C = 'commit-C'

let mock: FetchMock

beforeEach(() => {
  mock = createFetchMock()
  vi.stubGlobal('fetch', mock.fn)
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  mock.assertDrained()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function stageRepoRef(sha = C) {
  mock.on('GET', REPO, { json: { default_branch: 'main' } })
  mock.on('GET', '/git/ref/heads/main', { json: { object: { sha } } })
}

function stageTree(entries: { path: string; sha: string }[], sha = C) {
  mock.on('GET', `/git/trees/${sha}?recursive=1`, {
    json: { truncated: false, tree: entries.map((e) => ({ ...e, type: 'blob' })) },
  })
}

function callbacks() {
  return { onStructure: vi.fn(), onLeaf: vi.fn(), onPriorityComplete: vi.fn() }
}

/** 失敗した Pull は何も反映させない（コールバック・commitSha・データ） */
function expectNothingLeft(res: Awaited<ReturnType<typeof pullFromGitHub>>, cb: object) {
  expect(res.success).toBe(false)
  expect(res.commitSha).toBeUndefined()
  expect(res.notes).toEqual([])
  expect(res.leaves).toEqual([])
  for (const fn of Object.values(cb)) expect(fn).not.toHaveBeenCalled()
}

const variants = [
  {
    name: 'pullFromGitHub',
    run: (cb?: object) => pullFromGitHub(makeSettings(), cb),
    base: NOTES,
    codes: {
      ref: 'E-2011',
      refRate: 'E-2012',
      commit: 'E-2013',
      missing: 'E-2014',
      metaFetch: 'E-2015',
      metaBad: 'E-2016',
    },
  },
  {
    name: 'pullArchive',
    run: (cb?: object) => pullArchive(makeSettings(), cb as any),
    base: ARCHIVE,
    codes: {
      ref: 'E-4010',
      refRate: 'E-4011',
      commit: 'E-4012',
      missing: 'E-4013',
      metaFetch: 'E-4014',
      metaBad: 'E-4015',
    },
  },
] as const

for (const v of variants) {
  describe(`${v.name}: strict loading (#332 A)`, () => {
    // ---- ref
    it('fails when the ref fetch fails with a non-404/409 status', async () => {
      mock.on('GET', REPO, { json: { default_branch: 'main' } })
      mock.on('GET', '/git/ref/heads/main', { status: 500, json: {} })
      const cb = callbacks()
      const res = await v.run(cb)
      expectNothingLeft(res, cb)
      expect(res.errorCode).toBe(v.codes.ref)
      expect(res.httpStatus).toBe(500)
      // ref が読めないのに tree や本文へ進まない
      expect(mock.calls).toHaveLength(2)
    })

    it('fails when the ref response has no commit sha', async () => {
      mock.on('GET', REPO, { json: { default_branch: 'main' } })
      mock.on('GET', '/git/ref/heads/main', { json: {} })
      const res = await v.run(callbacks())
      expect(res.success).toBe(false)
      expect(res.errorCode).toBe(v.codes.ref)
    })

    it('fails (rateLimited) when the ref fetch is rate limited', async () => {
      mock.on('GET', REPO, { json: { default_branch: 'main' } })
      mock.on('GET', '/git/ref/heads/main', {
        status: 403,
        json: {},
        headers: { 'X-RateLimit-Remaining': '0' },
      })
      const res = await v.run()
      expect(res.success).toBe(false)
      expect(res.message).toBe('github.rateLimited')
      expect(res.errorCode).toBe(v.codes.refRate)
    })

    // ---- tree だけ 404/409
    for (const status of [404, 409]) {
      it(`fails when only the tree is ${status} and the commit's tree is not the empty tree`, async () => {
        stageRepoRef()
        mock.on('GET', `/git/trees/${C}?recursive=1`, { status, json: {} })
        mock.on('GET', `/git/commits/${C}`, { json: { tree: { sha: 'some-real-tree' } } })
        const cb = callbacks()
        const res = await v.run(cb)
        expectNothingLeft(res, cb)
        expect(res.errorCode).toBe(v.codes.missing)
      })
    }

    it('fails when only the tree is 404 and the commit cannot be read', async () => {
      stageRepoRef()
      mock.on('GET', `/git/trees/${C}?recursive=1`, { status: 404, json: {} })
      mock.on('GET', `/git/commits/${C}`, { status: 500, json: {} })
      const cb = callbacks()
      const res = await v.run(cb)
      expectNothingLeft(res, cb)
      expect(res.errorCode).toBe(v.codes.commit)
    })

    it('succeeds as empty when the tree is 404 and the commit has the empty tree (all files deleted)', async () => {
      stageRepoRef()
      mock.on('GET', `/git/trees/${C}?recursive=1`, { status: 404, json: {} })
      mock.on('GET', `/git/commits/${C}`, { json: { tree: { sha: EMPTY_TREE } } })
      const res = await v.run()
      expect(res.success).toBe(true)
      expect(res.notes).toEqual([])
      expect(res.leaves).toEqual([])
      expect(res.commitSha).toBe(C)
    })

    // ---- 空リポ
    for (const status of [404, 409]) {
      it(`succeeds as empty without reading a tree when the ref is ${status} (empty repository)`, async () => {
        mock.on('GET', REPO, { json: { default_branch: 'main' } })
        mock.on('GET', '/git/ref/heads/main', { status, json: {} })
        const res = await v.run()
        expect(res.success).toBe(true)
        expect(res.commitSha).toBeUndefined()
        expect(mock.calls).toHaveLength(2)
      })
    }

    it('succeeds with defaults when the tree has no metadata.json', async () => {
      stageRepoRef()
      stageTree([{ path: `${v.base}/N/L.md`, sha: 's1' }])
      mock.on('GET', `/contents/${v.base}/N/L.md`, { text: 'body' })
      const res = await v.run()
      expect(res.success).toBe(true)
      expect(res.metadata.pushCount).toBe(0)
      expect(res.leaves[0].content).toBe('body')
      expect(res.commitSha).toBe(C)
    })

    // ---- metadata 失敗 3 通り
    it('fails when the metadata blob request fails (HTTP error)', async () => {
      stageRepoRef()
      stageTree([
        { path: `${v.base}/metadata.json`, sha: 'meta' },
        { path: `${v.base}/N/L.md`, sha: 's1' },
      ])
      mock.on('GET', '/git/blobs/meta', { status: 500, json: {} })
      const cb = callbacks()
      const res = await v.run(cb)
      expectNothingLeft(res, cb)
      expect(res.message).toBe('github.metadataFetchFailed')
      expect(res.errorCode).toBe(v.codes.metaFetch)
      // 本文は 1 つも取りに行かない
      expect(mock.callsMatching('GET', '/contents/')).toHaveLength(0)
    })

    it('fails when the metadata blob response body is broken', async () => {
      stageRepoRef()
      stageTree([{ path: `${v.base}/metadata.json`, sha: 'meta' }])
      mock.on('GET', '/git/blobs/meta', { text: '<html>not json</html>' })
      const cb = callbacks()
      const res = await v.run(cb)
      expectNothingLeft(res, cb)
      expect(res.errorCode).toBe(v.codes.metaBad)
    })

    it('fails when the metadata content is not JSON and its sha does not match the tree (damaged transfer)', async () => {
      stageRepoRef()
      stageTree([{ path: `${v.base}/metadata.json`, sha: 'sha-of-the-real-file' }])
      mock.on('GET', '/git/blobs/sha-of-the-real-file', { json: { content: b64('{"version":1,') } })
      const cb = callbacks()
      const res = await v.run(cb)
      expectNothingLeft(res, cb)
      expect(res.errorCode).toBe(v.codes.metaBad)
    })

    it('fails (networkError) when the metadata request throws', async () => {
      stageRepoRef()
      stageTree([{ path: `${v.base}/metadata.json`, sha: 'meta' }])
      // キューに無い URL への fetch は例外になる（通信失敗の代用）
      const cb = callbacks()
      const res = await v.run(cb)
      expectNothingLeft(res, cb)
      expect(res.message).toBe('github.networkError')
    })

    it('keeps the legacy behavior when the file itself is broken (sha matches): defaults', async () => {
      const text = '{ broken'
      const sha = await calculateGitBlobSha(text)
      stageRepoRef()
      stageTree([
        { path: `${v.base}/metadata.json`, sha },
        { path: `${v.base}/N/L.md`, sha: 's1' },
      ])
      mock.on('GET', `/git/blobs/${sha}`, { json: { content: b64(text) } })
      mock.on('GET', `/contents/${v.base}/N/L.md`, { text: 'body' })
      const res = await v.run()
      expect(res.success).toBe(true)
      expect(res.metadata.pushCount).toBe(0)
      expect(res.commitSha).toBe(C)
    })

    // ---- 元のバイト列で照合する（BOM・不正な UTF-8）
    it.each([
      [
        'BOM 付きで壊れた JSON',
        Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{ broken')]),
      ],
      [
        '不正な UTF-8 を含み壊れた JSON',
        Buffer.concat([
          Buffer.from('{ "a": "'),
          Buffer.from([0xff, 0xfe, 0xc3]),
          Buffer.from('" broken'),
        ]),
      ],
    ])('treats %s as a broken file (defaults), not a failure', async (_name, raw) => {
      const sha = await calculateGitBlobShaFromBytes(new Uint8Array(raw))
      stageRepoRef()
      stageTree([
        { path: `${v.base}/metadata.json`, sha },
        { path: `${v.base}/N/L.md`, sha: 's1' },
      ])
      mock.on('GET', `/git/blobs/${sha}`, { json: { content: raw.toString('base64') } })
      mock.on('GET', `/contents/${v.base}/N/L.md`, { text: 'body' })
      const res = await v.run()
      expect(res.success).toBe(true)
      expect(res.metadata.pushCount).toBe(0)
      expect(res.commitSha).toBe(C)
    })

    it('reads valid JSON that starts with a BOM', async () => {
      const raw = Buffer.concat([
        Buffer.from([0xef, 0xbb, 0xbf]),
        Buffer.from(JSON.stringify({ version: 1, notes: {}, leaves: {}, pushCount: 5 })),
      ])
      const sha = await calculateGitBlobShaFromBytes(new Uint8Array(raw))
      stageRepoRef()
      stageTree([{ path: `${v.base}/metadata.json`, sha }])
      mock.on('GET', `/git/blobs/${sha}`, { json: { content: raw.toString('base64') } })
      const res = await v.run()
      expect(res.success).toBe(true)
      expect(res.metadata.pushCount).toBe(5)
    })

    it('uses the "unreadable" message (retry may not fix it) for a damaged metadata response', async () => {
      stageRepoRef()
      stageTree([{ path: `${v.base}/metadata.json`, sha: 'meta' }])
      mock.on('GET', '/git/blobs/meta', { json: { content: b64('{ broken') } })
      const res = await v.run()
      expect(res.success).toBe(false)
      expect(res.message).toBe('github.metadataUnreadable')
    })

    // ---- 同じコミットに固定
    it('reads the tree and every body at the commit from the ref, never at the branch name', async () => {
      stageRepoRef('commit-X')
      stageTree(
        [
          { path: `${v.base}/N/A.md`, sha: 'a' },
          { path: `${v.base}/N/B.md`, sha: 'b' },
        ],
        'commit-X'
      )
      mock.on('GET', `/contents/${v.base}/N/A.md`, { text: 'A' })
      mock.on('GET', `/contents/${v.base}/N/B.md`, { text: 'B' })
      const res = await v.run()
      expect(res.success).toBe(true)
      expect(res.commitSha).toBe('commit-X')
      expect(mock.callsMatching('GET', '/git/trees/main')).toHaveLength(0)
      const contents = mock.callsMatching('GET', '/contents/')
      expect(contents).toHaveLength(2)
      for (const c of contents) expect(c.url).toMatch(/&ref=commit-X$/)
    })

    it('fails (and does not mix commits) when a body cannot be read at the pinned commit', async () => {
      stageRepoRef()
      stageTree([{ path: `${v.base}/N/A.md`, sha: 'a' }])
      // ref で固定した先に本文が無い（= 別コミットの内容に差し替えない）
      mock.on('GET', `/contents/${v.base}/N/A.md`, { status: 404, json: {} })
      const res = await v.run()
      expect(res.success).toBe(false)
      expect(res.message).toBe('github.pullIncomplete')
      expect(res.commitSha).toBeUndefined()
    })
  })
}
