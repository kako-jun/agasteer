/**
 * メディアの操作のパリティ（#383 PR 11b）: 同じシナリオを GitHub 形式（`GitHubMediaWire`）と GitLab 形式
 * （`GitLabWire` の `media`）の偽リモートで流し、結果（確保・存在確認・アップロード・一覧・取得・削除・失敗の扱い）が
 * 揃うことを確かめる。形式ごとに違ってよいところ（一覧の size・容量・履歴の畳み込み・URL の形）は、
 * 形式ごとの期待値として並べて書く（設計書 §4.12）。
 *
 * 操作は `MediaFileRemote`（URL から読んだ置き場に効く版）と `MediaRemote`（設定に結びついた版）を直接呼ぶ。
 * 上の層（`api/media` の保留キュー＝`media/upload.ts`・表示＝`media/fetch-cache.ts`）を通した GitHub の通信は、既存の特性化テストが固定している。
 * 確認済みのリポ・既定ブランチはモジュールの状態なので、毎回読み込み直す。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MediaFileRemote, MediaRemote } from '../../remote/media-types'
import { FakeRemote } from './fake-remote'
import { createGitHubMediaWire } from './github-media-wire'
import { createGitLabWire } from './gitlab-wire'
import type { WireCall } from './github-wire'

const NOW = () => Date.UTC(2026, 11, 1)
const FILE_NAME = '20261201-abcdef12-photo.png'
const BYTES = new Uint8Array([137, 80, 78, 71, 1, 2, 3, 4])

interface Harness {
  name: 'github' | 'gitlab'
  /** メディアのリポ（`{notes}-media`）の中身 */
  media: FakeRemote
  /** URL から読んだ置き場に効く版 */
  files: MediaFileRemote
  /** 設定に結びついた版 */
  bound: MediaRemote
  repoPath: string
  calls: WireCall[]
  /** 形式ごとの操作名 */
  ops: { create: string; upload: string; remove: string; list: string; read: string }
}

function readmeOnly(remote: FakeRemote): void {
  remote.initialCommit(
    remote.defaultBranch,
    [{ path: 'README.md', content: new TextEncoder().encode('# media\n') }],
    'Initial commit'
  )
}

async function githubHarness(): Promise<Harness> {
  const media = new FakeRemote({ now: NOW, tokens: ['ghp-t'] })
  media.setRepoExists(false)
  const repoPath = 'owner/notes-media'
  const wire = createGitHubMediaWire({ remote: media, repo: repoPath })
  vi.stubGlobal('fetch', wire.fetch)
  const { createHostingProvider } = await import('../../hosting')
  const { GithubMedia, GithubMediaFiles } = await import('../../remote/github-media')
  const hosting = createHostingProvider({ token: 'ghp-t' })
  return {
    name: 'github',
    media,
    files: new GithubMediaFiles(hosting),
    bound: new GithubMedia(hosting, () => 'owner/notes'),
    repoPath,
    calls: wire.calls,
    ops: {
      create: 'createRepo',
      upload: 'putContents',
      remove: 'deleteContents',
      list: 'getTree',
      read: 'getContents',
    },
  }
}

async function gitlabHarness(): Promise<Harness> {
  const notes = new FakeRemote({ now: NOW, tokens: ['glpat-t'] })
  readmeOnly(notes)
  const media = new FakeRemote({ now: NOW, tokens: ['glpat-t'] })
  media.setRepoExists(false)
  const wire = createGitLabWire({
    remote: notes,
    project: 'group/sub/notes',
    namespaceId: 4242,
    media: { remote: media },
  })
  vi.stubGlobal('fetch', wire.fetch)
  const { GitLabMedia, GitLabMediaFiles } = await import('../../remote/gitlab-media')
  return {
    name: 'gitlab',
    media,
    files: new GitLabMediaFiles('glpat-t'),
    bound: new GitLabMedia('group/sub/notes', 'glpat-t'),
    repoPath: 'group/sub/notes-media',
    calls: wire.calls,
    ops: {
      create: 'createRepo',
      upload: 'commitActions',
      remove: 'commitActions',
      list: 'getTree',
      read: 'getContents',
    },
  }
}

const HARNESSES = [
  ['github', githubHarness],
  ['gitlab', gitlabHarness],
] as const

beforeEach(() => {
  vi.resetModules()
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function upload(h: Harness, fileName = FILE_NAME, bytes = BYTES) {
  return h.files.upload(
    { repoPath: h.repoPath, path: fileName },
    { fileName, data: bytes.slice().buffer }
  )
}

async function listNames(h: Harness): Promise<string[]> {
  const listed = await h.files.list(h.repoPath)
  if (listed.kind === 'empty') return []
  if (listed.kind !== 'ok') throw new Error(`list failed: ${JSON.stringify(listed)}`)
  return listed.entries.map((e) => e.path).sort()
}

describe.each(HARNESSES)('メディアの操作（%s 形式）', (_name, make) => {
  it('確保: 無いリポを作り（README つき）、同じセッションの 2 回目は通信しない', async () => {
    const h = await make()
    expect(await h.files.ensureRepo(h.repoPath)).toEqual({ kind: 'ok' })
    expect(h.media.exists()).toBe(true)
    expect(h.media.fileText('README.md')).not.toBeNull()
    expect(h.media.opCounts.get('createRepo')).toBe(1)
    const before = h.calls.length
    expect(await h.files.ensureRepo(h.repoPath)).toEqual({ kind: 'ok' })
    expect(h.calls.length).toBe(before)
  })

  it('確保: 既にあるリポは作らない', async () => {
    const h = await make()
    h.media.setRepoExists(true)
    readmeOnly(h.media)
    expect(await h.files.ensureRepo(h.repoPath)).toEqual({ kind: 'ok' })
    expect(h.media.opCounts.get('createRepo')).toBeUndefined()
  })

  it('一覧: リポが無ければ空（失敗にしない）', async () => {
    const h = await make()
    expect(await h.files.list(h.repoPath)).toEqual({ kind: 'empty' })
  })

  it('アップロード→存在確認→一覧→取得→削除が往復する', async () => {
    const h = await make()
    await h.files.ensureRepo(h.repoPath)
    const file = { repoPath: h.repoPath, path: FILE_NAME }

    expect(await h.files.exists(file)).toEqual({ kind: 'absent' })
    const up = await upload(h)
    expect(up.kind).toBe('ok')
    // GitHub は畳み込みに使う変更のコミットを返す。GitLab は畳み込まないので返さない（#384）
    expect(up.kind === 'ok' && (up.mutation?.commitSha ?? null)).toBe(
      h.name === 'github' ? h.media.headOf() : null
    )
    expect(h.media.fileText(FILE_NAME)).not.toBeNull()
    expect(await h.files.exists(file)).toEqual({ kind: 'present' })

    expect(await listNames(h)).toEqual([FILE_NAME, 'README.md'].sort())
    const fetched = await h.files.fetchFile(file)
    expect(fetched.kind).toBe('ok')
    expect(fetched.kind === 'ok' && new Uint8Array(fetched.data)).toEqual(BYTES)

    const listed = await h.files.list(h.repoPath)
    const entry = listed.kind === 'ok' ? listed.entries.find((e) => e.path === FILE_NAME) : null
    expect(entry?.type).toBe('blob')
    expect(entry?.sha).toBe(h.media.files().get(FILE_NAME)?.sha)

    expect((await h.files.remove(file, entry!.sha)).kind).toBe('ok')
    expect(await h.files.exists(file)).toEqual({ kind: 'absent' })
    expect(await listNames(h)).toEqual(['README.md'])
  })

  it('同名（=同内容）の 2 回目のアップロードは成功扱いで、変更（mutation）を返さない', async () => {
    const h = await make()
    await h.files.ensureRepo(h.repoPath)
    await upload(h)
    const head = h.media.headOf()
    expect(await upload(h)).toEqual({ kind: 'ok', mutation: null })
    expect(h.media.headOf()).toBe(head)
  })

  it('アップロードの失敗（500）は、ファイルが着地していなければ failed', async () => {
    const h = await make()
    await h.files.ensureRepo(h.repoPath)
    h.media.failNext(h.ops.upload as never, 500)
    expect(await upload(h)).toEqual({ kind: 'failed', httpStatus: 500 })
    expect(h.media.fileText(FILE_NAME)).toBeNull()
  })

  it('無いファイルの取得は 404 の failed', async () => {
    const h = await make()
    await h.files.ensureRepo(h.repoPath)
    expect(await h.files.fetchFile({ repoPath: h.repoPath, path: 'nope.png' })).toEqual({
      kind: 'failed',
      httpStatus: 404,
    })
  })

  it('設定に結びついた版: 置き場の名前と URL は、URL の読み取りで同じ置き場に戻る', async () => {
    const h = await make()
    const { parseMediaUrl } = await import('../../media/media-url')
    expect(h.bound.repoPath).toBe(h.repoPath)
    expect(parseMediaUrl(h.bound.buildUrl(FILE_NAME))).toEqual({
      provider: h.name,
      repoPath: h.repoPath,
      path: FILE_NAME,
    })
  })
})

describe('形式ごとに違ってよいところ（設計書 §4.12）', () => {
  it('一覧の size: GitHub は Trees API の値、GitLab は null（tree が size を返さない）', async () => {
    for (const [, make] of HARNESSES) {
      vi.resetModules()
      const h = await make()
      await h.files.ensureRepo(h.repoPath)
      await upload(h)
      const listed = await h.files.list(h.repoPath)
      const entry = listed.kind === 'ok' ? listed.entries.find((e) => e.path === FILE_NAME) : null
      expect(entry?.size).toBe(h.name === 'github' ? BYTES.length : null)
      vi.unstubAllGlobals()
    }
  })

  it('容量: GitHub は通信せず null、GitLab は statistics.repository_size（削除したファイルも残る）', async () => {
    const gh = await githubHarness()
    const ghBefore = gh.calls.length
    expect(await gh.bound.readRepositorySize()).toBeNull()
    expect(gh.calls.length).toBe(ghBefore)
    vi.unstubAllGlobals()

    vi.resetModules()
    const gl = await gitlabHarness()
    await gl.files.ensureRepo(gl.repoPath)
    await upload(gl)
    const sha = gl.media.files().get(FILE_NAME)!.sha
    await gl.files.remove({ repoPath: gl.repoPath, path: FILE_NAME }, sha)
    const size = await gl.bound.readRepositorySize()
    expect(size).toBe(gl.media.storedBytes())
    expect(size).toBeGreaterThanOrEqual(BYTES.length)
    const last = gl.calls.at(-1)!
    expect(last.url).toBe(
      'https://gitlab.com/api/v4/projects/group%2Fsub%2Fnotes-media?statistics=true'
    )
    expect(last.cache).toBe('no-store')
  })

  it('履歴の畳み込み: GitLab は unsupported（通信しない）', async () => {
    const gl = await gitlabHarness()
    const before = gl.calls.length
    expect(await gl.files.collapseHistory(gl.repoPath, { commitSha: 'c', treeSha: null })).toBe(
      'unsupported'
    )
    expect(gl.calls.length).toBe(before)
  })
})

describe('GitLab 形式だけの通信', () => {
  it('確保: 作成はノートのプロジェクトの namespace に private・README つきで、トークンは PRIVATE-TOKEN だけ', async () => {
    const h = await gitlabHarness()
    await h.files.ensureRepo(h.repoPath)
    const create = h.calls.find((c) => c.method === 'POST')!
    expect(create.url).toBe('https://gitlab.com/api/v4/projects')
    expect(create.body).toEqual({
      name: 'notes-media',
      path: 'notes-media',
      namespace_id: 4242,
      visibility: 'private',
      initialize_with_readme: true,
      description: 'Agasteer media attachments',
    })
    for (const c of h.calls) {
      expect(c.url.startsWith('https://gitlab.com/api/v4/')).toBe(true)
      expect(c.headers['private-token']).toBe('glpat-t')
      expect(c.headers.authorization).toBeUndefined()
    }
  })

  it('確保: 作成が失敗しても、確かめ直しでリポがあれば成功（並行作成）', async () => {
    const h = await gitlabHarness()
    h.media.onBefore('createRepo', () => {
      h.media.setRepoExists(true)
      readmeOnly(h.media)
    })
    h.media.failNext('createRepo', 500)
    expect(await h.files.ensureRepo(h.repoPath)).toEqual({ kind: 'ok' })
  })

  it('確保: 並行の 2 本（2 本目の作成は 400 has already been taken）は両方 ok で、作成は 1 回', async () => {
    const h = await gitlabHarness()
    const results = await Promise.all([
      h.files.ensureRepo(h.repoPath),
      h.files.ensureRepo(h.repoPath),
    ])
    expect(results).toEqual([{ kind: 'ok' }, { kind: 'ok' }])
    expect(h.media.exists()).toBe(true)
    // 2 本とも POST まで進み、2 本目は 400 を受けて確かめ直しで回収する（リポは 1 つ・README の初期コミットも 1 つ）
    const creates = h.calls.filter((c) => c.method === 'POST' && c.url.endsWith('/projects'))
    expect(creates.map((c) => c.status)).toEqual([201, 400])
    expect(h.media.fileText('README.md')).not.toBeNull()
  })

  it('確保: 作成が失敗し、確かめ直しでも無ければ、作成の失敗のステータス', async () => {
    const h = await gitlabHarness()
    h.media.failNext('createRepo', 403)
    expect(await h.files.ensureRepo(h.repoPath)).toEqual({ kind: 'failed', httpStatus: 403 })
  })

  it('アップロード: コミットの失敗でもファイルが着地していれば成功扱い（変更は返さない）', async () => {
    const h = await gitlabHarness()
    await h.files.ensureRepo(h.repoPath)
    h.media.putFile(FILE_NAME, BYTES, 'landed')
    h.media.failNext('commitActions', 502)
    expect(await upload(h)).toEqual({ kind: 'ok', mutation: null })
  })

  it('アップロード・削除の本文は Commits API の create・delete の 1 件', async () => {
    const h = await gitlabHarness()
    await h.files.ensureRepo(h.repoPath)
    await upload(h)
    const sha = h.media.files().get(FILE_NAME)!.sha
    await h.files.remove({ repoPath: h.repoPath, path: FILE_NAME }, sha)
    const commits = h.calls.filter((c) => c.url.endsWith('/repository/commits'))
    expect(commits.map((c) => c.url)).toEqual([
      'https://gitlab.com/api/v4/projects/group%2Fsub%2Fnotes-media/repository/commits',
      'https://gitlab.com/api/v4/projects/group%2Fsub%2Fnotes-media/repository/commits',
    ])
    expect(commits[0].body).toEqual({
      branch: 'main',
      commit_message: `Agasteer media upload: ${FILE_NAME}`,
      actions: [
        {
          action: 'create',
          file_path: FILE_NAME,
          content: Buffer.from(BYTES).toString('base64'),
          encoding: 'base64',
        },
      ],
    })
    expect(commits[1].body).toEqual({
      branch: 'main',
      commit_message: `Agasteer media delete: ${FILE_NAME}`,
      actions: [{ action: 'delete', file_path: FILE_NAME }],
    })
  })

  it('一覧: 非 recursive の tree を keyset で最後のページまで辿る', async () => {
    const h = await gitlabHarness()
    await h.files.ensureRepo(h.repoPath)
    const names = Array.from(
      { length: 230 },
      (_, i) => `20261201-${String(i).padStart(8, '0')}-x.png`
    )
    for (const n of names) h.media.putFile(n, new Uint8Array([1]), 'seed')
    h.media.putFile('sub/inner.png', new Uint8Array([2]), 'seed')
    const listed = await h.files.list(h.repoPath)
    expect(listed.kind).toBe('ok')
    if (listed.kind !== 'ok') return
    expect(listed.truncated).toBe(false)
    const blobs = listed.entries.filter((e) => e.type === 'blob').map((e) => e.path)
    expect(blobs.sort()).toEqual([...names, 'README.md'].sort())
    expect(listed.entries.some((e) => e.path === 'sub' && e.type === 'tree')).toBe(true)
    const treeCalls = h.calls.filter((c) => c.url.includes('/repository/tree'))
    expect(treeCalls).toHaveLength(3)
    expect(treeCalls[0].url).toBe(
      'https://gitlab.com/api/v4/projects/group%2Fsub%2Fnotes-media/repository/tree?ref=main&per_page=100&pagination=keyset'
    )
  })

  it('表示: files/:file/raw?ref=<既定ブランチ>', async () => {
    const h = await gitlabHarness()
    await h.files.ensureRepo(h.repoPath)
    await upload(h)
    await h.files.fetchFile({ repoPath: h.repoPath, path: FILE_NAME })
    expect(h.calls.at(-1)!.url).toBe(
      `https://gitlab.com/api/v4/projects/group%2Fsub%2Fnotes-media/repository/files/${FILE_NAME}/raw?ref=main`
    )
  })
})
