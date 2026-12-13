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
    expect(await media.list(MEDIA)).toEqual({ kind: 'failed', httpStatus: 200 })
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
    expect(await (await files()).list(MEDIA)).toEqual({ kind: 'failed', httpStatus: 200 })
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
