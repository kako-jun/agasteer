/**
 * GitLab 版のメディアの操作 `GitLabMediaFiles`・`GitLabMedia` の単体の境目（#383 PR 11b）
 *
 * 偽リモートでの往復と GitHub 形式とのパリティは `__tests__/fake-remote/media-parity.test.ts` が固定する。
 * ここでは、偽リモートでは起こしにくい応答（GitLab の API の外を指す `Link`・終わらない keyset・想定外の形・
 * 容量の読めない形）への構えを固定する。確認済みのプロジェクト・既定ブランチはモジュールの状態なので、毎回読み込み直す。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const API = 'https://gitlab.com/api/v4'
const MEDIA = 'group/notes-media'
const MEDIA_URL = `${API}/projects/group%2Fnotes-media`
const PROJECT = { default_branch: 'main', empty_repo: false, namespace: { id: 7 } }

type Handler = (url: string, init: RequestInit) => Response | Promise<Response>
let handler: Handler
let fetchMock: ReturnType<typeof vi.fn>

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  })
}

beforeEach(() => {
  vi.resetModules()
  fetchMock = vi.fn((url: string, init: RequestInit) => handler(url, init))
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

async function files() {
  const { GitLabMediaFiles } = await import('./gitlab-media')
  return new GitLabMediaFiles('glpat-x')
}

function calledUrls(): string[] {
  return fetchMock.mock.calls.map((c) => String(c[0]))
}

/** POST の呼び出しの init（作成・コミット） */
function posted(): RequestInit[] {
  return fetchMock.mock.calls
    .map((c) => c[1] as RequestInit)
    .filter((init) => init.method === 'POST')
}

describe('GitLabMediaFiles.list', () => {
  it('次ページの Link が GitLab の API の外を指したら追わずに失敗（トークンを別ホストへ送らない）', async () => {
    handler = (url) => {
      if (url === MEDIA_URL) return json(200, PROJECT)
      return json(200, [{ id: 'a1', path: 'a.png', type: 'blob' }], {
        Link: '<https://evil.example/api/v4/projects/1/repository/tree?page_token=x>; rel="next"',
      })
    }
    const media = await files()
    expect(await media.list(MEDIA)).toEqual({ kind: 'unexpected' })
    expect(calledUrls().every((u) => u.startsWith(`${API}/`))).toBe(true)
  })

  it('keyset が終わらなければ、上限のページ数で切って truncated（黙って切らない）', async () => {
    let page = 0
    handler = (url) => {
      if (url === MEDIA_URL) return json(200, PROJECT)
      page++
      return json(200, [{ id: `s${page}`, path: `f${page}.png`, type: 'blob' }], {
        Link: `<${MEDIA_URL}/repository/tree?ref=main&page_token=${page}>; rel="next"`,
      })
    }
    const media = await files()
    const listed = await media.list(MEDIA)
    expect(listed.kind).toBe('ok')
    expect(listed.kind === 'ok' && listed.truncated).toBe(true)
    expect(listed.kind === 'ok' && listed.entries).toHaveLength(1000)
  })

  it('形の崩れた項目は飛ばし、size は null（GitLab の tree は大きさを返さない）', async () => {
    handler = (url) => {
      if (url === MEDIA_URL) return json(200, PROJECT)
      return json(200, [
        { id: 'a1', path: 'a.png', type: 'blob' },
        { path: 'no-id.png', type: 'blob' },
        null,
        { id: 't1', path: 'dir', type: 'tree' },
      ])
    }
    const media = await files()
    expect(await media.list(MEDIA)).toEqual({
      kind: 'ok',
      entries: [
        { path: 'a.png', type: 'blob', sha: 'a1', size: null },
        { path: 'dir', type: 'tree', sha: 't1', size: null },
      ],
      truncated: false,
    })
  })

  it('1 ページ目が配列でなければ空、2 ページ目以降なら失敗', async () => {
    handler = (url) => (url === MEDIA_URL ? json(200, PROJECT) : json(200, { message: 'odd' }))
    expect(await (await files()).list(MEDIA)).toEqual({ kind: 'empty' })

    vi.resetModules()
    handler = (url) => {
      if (url === MEDIA_URL) return json(200, PROJECT)
      if (url.includes('page_token')) return json(200, { message: 'odd' })
      return json(200, [{ id: 'a1', path: 'a.png', type: 'blob' }], {
        Link: `<${MEDIA_URL}/repository/tree?ref=main&page_token=1>; rel="next"`,
      })
    }
    expect(await (await files()).list(MEDIA)).toEqual({ kind: 'unexpected' })
  })

  it('プロジェクトが無い（404）・空（empty_repo）は空、ほかの失敗はそのステータス', async () => {
    handler = () => json(404, { message: '404 Project Not Found' })
    expect(await (await files()).list(MEDIA)).toEqual({ kind: 'empty' })
    handler = () => json(200, { ...PROJECT, empty_repo: true })
    expect(await (await files()).list(MEDIA)).toEqual({ kind: 'empty' })
    handler = () => json(503, {})
    expect(await (await files()).list(MEDIA)).toEqual({ kind: 'failed', httpStatus: 503 })
  })

  it('既定ブランチが main でなければ、その名前で tree・ファイルを読む', async () => {
    handler = (url) => {
      if (url === MEDIA_URL) return json(200, { ...PROJECT, default_branch: 'trunk' })
      return json(200, [])
    }
    const media = await files()
    await media.list(MEDIA)
    await media.fetchFile({ repoPath: MEDIA, path: 'a b.png' })
    expect(calledUrls()).toEqual([
      MEDIA_URL,
      `${MEDIA_URL}/repository/tree?ref=trunk&per_page=100&pagination=keyset`,
      `${MEDIA_URL}/repository/files/a%20b.png/raw?ref=trunk`,
    ])
  })
})

describe('GitLabMediaFiles.ensureRepo', () => {
  it('メディアのプロジェクトの読みが 404 以外の失敗なら作らずにそのステータス', async () => {
    handler = () => json(401, { message: '401 Unauthorized' })
    expect(await (await files()).ensureRepo(MEDIA)).toEqual({ kind: 'failed', httpStatus: 401 })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('ノートのプロジェクトの namespace が読めなければ作らない（ステータスを持たない unexpected。200 の failed にしない）', async () => {
    handler = (url) =>
      url === MEDIA_URL
        ? json(404, {})
        : json(200, { default_branch: 'main', path_with_namespace: 'group/notes', namespace: {} })
    expect(await (await files()).ensureRepo(MEDIA)).toEqual({ kind: 'unexpected' })
    expect(posted()).toEqual([])
  })

  it.each([
    ['別の namespace のプロジェクト', 'other/notes'],
    ['-media の付いたパス', 'group/notes-media'],
    ['空文字', ''],
  ])(
    'ノートのプロジェクトの応答のパスが URL から読んだパスと違えば作らない（%s）',
    async (_label, pathWithNamespace) => {
      handler = (url) =>
        url === MEDIA_URL
          ? json(404, {})
          : json(200, { ...PROJECT, path_with_namespace: pathWithNamespace })
      expect(await (await files()).ensureRepo(MEDIA)).toEqual({ kind: 'unexpected' })
      expect(posted()).toEqual([])
    }
  )

  it('ノートのプロジェクトの応答にパスが無ければ作らない', async () => {
    handler = (url) => (url === MEDIA_URL ? json(404, {}) : json(200, PROJECT))
    expect(await (await files()).ensureRepo(MEDIA)).toEqual({ kind: 'unexpected' })
    expect(posted()).toEqual([])
  })

  it('ノートのパスの照合は大文字小文字を区別しない（Group/Notes でも、その namespace に作る）', async () => {
    handler = (url, init) => {
      if (init.method === 'POST') {
        return json(201, { ...PROJECT, path_with_namespace: 'Group/Notes-media' })
      }
      return url === MEDIA_URL
        ? json(404, {})
        : json(200, { ...PROJECT, path_with_namespace: 'Group/Notes' })
    }
    const media = await files()
    expect(await media.ensureRepo(MEDIA)).toEqual({ kind: 'ok' })
    expect(posted()).toHaveLength(1)
    expect(JSON.parse(String(posted()[0].body)).namespace_id).toBe(7)
  })

  it('作成の応答のパスがメディアの置き場と違えば失敗（確認済みにしない）', async () => {
    handler = (url, init) => {
      if (init.method === 'POST') return json(201, { ...PROJECT, path_with_namespace: 'group/x' })
      return url === MEDIA_URL
        ? json(404, {})
        : json(200, { ...PROJECT, path_with_namespace: 'group/notes' })
    }
    const media = await files()
    expect(await media.ensureRepo(MEDIA)).toEqual({ kind: 'unexpected' })
    const before = fetchMock.mock.calls.length
    await media.ensureRepo(MEDIA)
    expect(fetchMock.mock.calls.length).toBeGreaterThan(before)
  })

  it('作成が失敗し、確かめ直しの応答のパスがメディアの置き場と違えば失敗', async () => {
    let reads = 0
    handler = (url, init) => {
      if (init.method === 'POST') return json(400, { message: 'taken' })
      if (url !== MEDIA_URL) return json(200, { ...PROJECT, path_with_namespace: 'group/notes' })
      reads++
      return reads === 1 ? json(404, {}) : json(200, { ...PROJECT, path_with_namespace: 'g/other' })
    }
    expect(await (await files()).ensureRepo(MEDIA)).toEqual({ kind: 'unexpected' })
  })

  it('-media で終わらない置き場は作らない', async () => {
    handler = () => json(404, {})
    expect(await (await files()).ensureRepo('group/notes')).toEqual({
      kind: 'failed',
      httpStatus: 404,
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

describe('GitLabMediaFiles の通信の例外', () => {
  it('exists: HEAD の 404・200 以外はそのステータスの failed', async () => {
    handler = (url, init) => (init.method === 'HEAD' ? json(500, {}) : json(200, PROJECT))
    expect(await (await files()).exists({ repoPath: MEDIA, path: 'a.png' })).toEqual({
      kind: 'failed',
      httpStatus: 500,
    })
  })

  it('upload: コミットも存在確認も失敗なら、コミットのステータスを返す', async () => {
    handler = (url, init) => {
      if (init.method === 'POST') return json(400, { message: 'bad' })
      if (init.method === 'HEAD') return json(503, {})
      return json(200, PROJECT)
    }
    const media = await files()
    expect(
      await media.upload(
        { repoPath: MEDIA, path: 'a.png' },
        { fileName: 'a.png', data: new Uint8Array([1]).buffer }
      )
    ).toEqual({ kind: 'failed', httpStatus: 400 })
  })
})

describe('GitLabMedia（設定に結びついた版）', () => {
  async function bound() {
    const { GitLabMedia } = await import('./gitlab-media')
    return new GitLabMedia('group/sub/notes', 'glpat-x')
  }

  it('置き場の名前・URL（サブグループを含む）', async () => {
    const media = await bound()
    expect(media.repoPath).toBe('group/sub/notes-media')
    expect(media.buildUrl('a.png')).toBe(
      'https://gitlab.com/group/sub/notes-media/-/raw/main/a.png'
    )
  })

  it('readRepositorySize: statistics.repository_size を返し、読めない形・失敗・例外は null', async () => {
    const statsUrl = `${API}/projects/group%2Fsub%2Fnotes-media?statistics=true`
    handler = () => json(200, { statistics: { repository_size: 1234 } })
    expect(await (await bound()).readRepositorySize()).toBe(1234)
    expect(calledUrls()).toEqual([statsUrl])
    expect((fetchMock.mock.calls[0][1] as RequestInit).cache).toBe('no-store')

    for (const body of [{}, { statistics: {} }, { statistics: { repository_size: -1 } }]) {
      handler = () => json(200, body)
      expect(await (await bound()).readRepositorySize()).toBeNull()
    }
    handler = () => json(403, {})
    expect(await (await bound()).readRepositorySize()).toBeNull()
    handler = () => {
      throw new TypeError('Failed to fetch')
    }
    expect(await (await bound()).readRepositorySize()).toBeNull()
  })
})

describe('一覧のページ上限（MEDIA_TREE_MAX_PAGES = 1000）', () => {
  /** n ページの keyset（最後のページは Link なし） */
  function pages(n: number) {
    let served = 0
    handler = (url) => {
      if (url === MEDIA_URL) return json(200, PROJECT)
      served++
      const headers: Record<string, string> =
        served < n
          ? { Link: `<${MEDIA_URL}/repository/tree?ref=main&page_token=${served}>; rel="next"` }
          : {}
      return json(200, [{ id: `s${served}`, path: `f${served}.png`, type: 'blob' }], headers)
    }
  }
  const treeCalls = () => calledUrls().filter((u) => u.includes('/repository/tree')).length

  it.each([
    [999, false, 999, 999],
    [1000, false, 1000, 1000],
    [1001, true, 1000, 1000],
  ])('%d ページ → truncated %s・%d 件・tree %d 回', async (n, truncated, count, calls) => {
    pages(n)
    const listed = await (await files()).list(MEDIA)
    expect(listed.kind).toBe('ok')
    if (listed.kind !== 'ok') return
    expect(listed.truncated).toBe(truncated)
    expect(listed.entries).toHaveLength(count)
    expect(treeCalls()).toBe(calls)
  })
})

describe('一覧の次ページの Link の悪い形（追わずに失敗。トークンを送らない）', () => {
  it.each([
    ['http', 'http://gitlab.com/api/v4/projects/1/repository/tree?page_token=2'],
    ['ポート違い', 'https://gitlab.com:8443/api/v4/projects/1/repository/tree?page_token=2'],
    [
      'userinfo の形の別ホスト',
      'https://gitlab.com@evil.example/api/v4/projects/1/repository/tree',
    ],
    ['userinfo', 'https://u:p@gitlab.com/api/v4/projects/1/repository/tree?page_token=2'],
    ['.. で抜ける', 'https://gitlab.com/api/v4/../../evil?page_token=2'],
    ['相対', '../tree?page_token=2'],
  ])('%s', async (_label, next) => {
    handler = (url) => {
      if (url === MEDIA_URL) return json(200, PROJECT)
      return json(200, [{ id: 'a1', path: 'a.png', type: 'blob' }], {
        Link: `<${next}>; rel="next"`,
      })
    }
    expect(await (await files()).list(MEDIA)).toEqual({ kind: 'unexpected' })
    expect(calledUrls()).toHaveLength(2)
    expect(calledUrls().every((u) => u.startsWith(`${API}/projects/`))).toBe(true)
  })
})

describe('一覧の途中の 429', () => {
  it('2 ページ目が 429 なら 429 の failed（途中までの ok にしない）', async () => {
    handler = (url) => {
      if (url === MEDIA_URL) return json(200, PROJECT)
      if (url.includes('page_token')) return json(429, {})
      return json(200, [{ id: 'a1', path: 'a.png', type: 'blob' }], {
        Link: `<${MEDIA_URL}/repository/tree?ref=main&page_token=1>; rel="next"`,
      })
    }
    expect(await (await files()).list(MEDIA)).toEqual({ kind: 'failed', httpStatus: 429 })
  })

  it('1 ページ目が 429 でも 429 の failed', async () => {
    handler = (url) => (url === MEDIA_URL ? json(200, PROJECT) : json(429, {}))
    expect(await (await files()).list(MEDIA)).toEqual({ kind: 'failed', httpStatus: 429 })
  })
})

describe('確保の失敗の形', () => {
  it.each([404, 500])(
    'ノートのプロジェクトの GET が %d ならそのステータスの failed で、作らない',
    async (status) => {
      handler = (url) => (url === MEDIA_URL ? json(404, {}) : json(status, {}))
      expect(await (await files()).ensureRepo(MEDIA)).toEqual({
        kind: 'failed',
        httpStatus: status,
      })
      expect(posted()).toEqual([])
    }
  )

  it('作成が 201 で本文が JSON でなくても確保できる。既定ブランチは次の存在確認で 1 回だけ読む', async () => {
    let mediaReads = 0
    handler = (url, init) => {
      if (init.method === 'POST') return new Response('created', { status: 201 })
      if (init.method === 'HEAD') return new Response(null, { status: 404 })
      if (url === MEDIA_URL) {
        mediaReads++
        return mediaReads === 1 ? json(404, {}) : json(200, { ...PROJECT, default_branch: 'trunk' })
      }
      return json(200, { ...PROJECT, path_with_namespace: 'group/notes' })
    }
    const media = await files()
    expect(await media.ensureRepo(MEDIA)).toEqual({ kind: 'ok' })
    expect(mediaReads).toBe(1)
    const file = { repoPath: MEDIA, path: 'a.png' }
    expect(await media.exists(file)).toEqual({ kind: 'absent' })
    expect(await media.exists(file)).toEqual({ kind: 'absent' })
    expect(mediaReads).toBe(2)
    const heads = fetchMock.mock.calls.filter((c) => (c[1] as RequestInit).method === 'HEAD')
    expect(heads.map((c) => String(c[0]))).toEqual([
      `${MEDIA_URL}/repository/files/a.png?ref=trunk`,
      `${MEDIA_URL}/repository/files/a.png?ref=trunk`,
    ])
  })
})

describe('アップロード・削除の応答の形', () => {
  const file = { repoPath: MEDIA, path: 'a.png' }
  const content = { fileName: 'a.png', data: new Uint8Array([1, 2]).buffer }

  it.each([
    ['id あり', () => json(201, { id: 'c'.repeat(40) })],
    ['id なし', () => json(201, { short_id: 'x' })],
    ['JSON でない', () => new Response('ok', { status: 201 })],
  ])(
    'コミットが 2xx で %s でも ok・mutation は null（畳み込まないので読まない。#384）',
    async (_label, commitRes) => {
      handler = (url, init) => (init.method === 'POST' ? commitRes() : json(200, PROJECT))
      expect(await (await files()).upload(file, content)).toEqual({ kind: 'ok', mutation: null })
    }
  )

  it('既定ブランチの読みが 404 なら 404 の failed で、コミットを送らない', async () => {
    handler = () => json(404, {})
    expect(await (await files()).upload(file, content)).toEqual({ kind: 'failed', httpStatus: 404 })
    expect(posted()).toEqual([])
  })

  it('コミットが 500 で、続く存在確認が通信の例外なら reject（上の層が pending に残す）', async () => {
    handler = (url, init) => {
      if (init.method === 'POST') return json(500, {})
      if (init.method === 'HEAD') throw new TypeError('Failed to fetch')
      return json(200, PROJECT)
    }
    await expect((await files()).upload(file, content)).rejects.toThrow(TypeError)
  })

  it('削除が 400 なら 400 の failed で、存在確認で確かめ直さない', async () => {
    handler = (url, init) => (init.method === 'POST' ? json(400, {}) : json(200, PROJECT))
    expect(await (await files()).remove(file)).toEqual({ kind: 'failed', httpStatus: 400 })
    expect(fetchMock.mock.calls.some((c) => (c[1] as RequestInit).method === 'HEAD')).toBe(false)
  })
})

describe('タイムアウト', () => {
  it('アップロードは本文の大きさに比例（calcMediaPutTimeoutMs）、ほかは 30 秒', async () => {
    const timeouts: Array<{ method: string; ms: number; bodyLength: number }> = []
    vi.doMock('../media/http', async (importOriginal) => {
      const original = await importOriginal<typeof import('../media/http')>()
      return {
        ...original,
        fetchWithTimeout: (url: string, init: RequestInit, ms: number) => {
          timeouts.push({
            method: init.method ?? 'GET',
            ms,
            bodyLength: typeof init.body === 'string' ? init.body.length : 0,
          })
          return original.fetchWithTimeout(url, init, ms)
        },
      }
    })
    try {
      handler = (url, init) => {
        if (init.method === 'POST') return json(201, { id: 'c1' })
        if (init.method === 'HEAD') return new Response(null, { status: 404 })
        if (url.includes('/repository/tree')) return json(200, [])
        if (url.includes('/raw')) return new Response(new Uint8Array([1]), { status: 200 })
        return json(200, PROJECT)
      }
      const { calcMediaPutTimeoutMs, MEDIA_API_TIMEOUT_MS } = await import('../media/timeouts')
      const media = await files()
      const file = { repoPath: MEDIA, path: 'a.png' }
      const big = new Uint8Array(3 * 1024 * 1024)
      await media.ensureRepo(MEDIA)
      await media.exists(file)
      await media.upload(file, { fileName: 'a.png', data: big.buffer })
      await media.remove(file)
      await media.list(MEDIA)
      await media.fetchFile(file)

      expect(MEDIA_API_TIMEOUT_MS).toBe(30_000)
      const uploads = timeouts.filter((t) => t.bodyLength > big.length)
      expect(uploads).toHaveLength(1)
      expect(uploads[0].ms).toBe(calcMediaPutTimeoutMs(uploads[0].bodyLength))
      expect(uploads[0].ms).toBeGreaterThan(MEDIA_API_TIMEOUT_MS)
      const others = timeouts.filter((t) => t !== uploads[0])
      expect(others.length).toBeGreaterThan(4)
      for (const t of others) expect(t.ms).toBe(MEDIA_API_TIMEOUT_MS)
    } finally {
      vi.doUnmock('../media/http')
    }
  })
})
