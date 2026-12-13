// @vitest-environment jsdom
/**
 * GitLab の本文のまとめ取り（archive.zip）と 429 の 1 回の待ち（#382 / #360 PR 10。設計書 §1.6・§4.10）。
 *
 * `GitLabWire`（偽リモート）の上で、`SyncRemote.openBlobBatch` と、それを使う Pull（`pullFromGitHub`）・
 * スナップショット（`fetchCommitSnapshot`）を流す。GitHub 版の窓口が通信を変えないことも確かめる。
 * 同期先の判別だけ GitLab を認識する版に差し替える（PR 12 まで）。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../../sync/sync-target', async (importOriginal) =>
  (await import('./push-kit-mocks')).gitlabAwareSyncTarget(importOriginal)
)

import type { Leaf, Settings } from '../../../types'
import { FakeRemote } from './fake-remote'
import { createGitHubWire } from './github-wire'
import { createGitLabWire, type GitLabArchiveOptions } from './gitlab-wire'
import { GithubRemote } from '../../remote/github-remote'
import { GitLabRemote } from '../../remote/gitlab-remote'
import { GITLAB_ARCHIVE_THRESHOLD } from '../../remote/gitlab-bulk'
import type { BlobBatchRequest } from '../../remote/types'
import { pullFromGitHub } from '../../github'
import { fetchCommitSnapshot } from '../../github/snapshot'

const TOKEN = 'tok'
const T0 = Date.UTC(2026, 0, 1)
const PROJECT = 'group/sub/project'
const P = `https://gitlab.com/api/v4/projects/${encodeURIComponent(PROJECT)}`

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

function gitlabEnv(archive?: GitLabArchiveOptions) {
  const fake = new FakeRemote({ now: () => T0, tokens: [TOKEN] })
  const wire = createGitLabWire({ remote: fake, project: PROJECT, archive })
  vi.stubGlobal('fetch', wire.fetch)
  const sleep = vi.fn(async (_ms: number) => {})
  const settings = {
    repoName: `https://gitlab.com/${PROJECT}`,
    token: '',
    gitlabToken: TOKEN,
  } as Settings
  return {
    fake,
    wire,
    sleep,
    settings,
    remote: new GitLabRemote({ projectPath: PROJECT, token: TOKEN }, { sleep }),
    count: (re: RegExp) => wire.calls.filter((c) => re.test(c.url)).length,
  }
}

/** `n` 件のリーフ（`.agasteer/<scope>/Note<i>/leaf<j>.md`）。中身はすべて違う */
function leafFiles(n: number, scope = 'notes', prefix = 'body'): Record<string, string> {
  const files: Record<string, string> = {}
  for (let i = 0; i < n; i++) {
    files[`.agasteer/${scope}/Note${i % 5}/leaf${String(i).padStart(3, '0')}.md`] =
      `${prefix} ${i}\n`
  }
  return files
}

/** 先端の tree から、範囲の下の .md の { path, sha } */
function wanted(fake: FakeRemote, commit: string, scope = 'notes') {
  return [...fake.files(commit)]
    .filter(([p]) => p.startsWith(`.agasteer/${scope}/`) && p.endsWith('.md'))
    .map(([path, f]) => ({ path, sha: f.sha }))
}

const ARCHIVE = /\/repository\/archive\.zip\?/
const BLOB = /\/repository\/blobs\/[^/]+\/raw$/
const text = (b: Uint8Array) => new TextDecoder().decode(b)

describe('GitLab の openBlobBatch: まとめ取り', () => {
  it(`取る本文が ${GITLAB_ARCHIVE_THRESHOLD} 件以下なら、まとめ取りせず 1 件ずつ raw blob を読む`, async () => {
    const env = gitlabEnv()
    const [c] = env.fake.seed([leafFiles(GITLAB_ARCHIVE_THRESHOLD)])
    const files = wanted(env.fake, c)
    const batch = await env.remote.openBlobBatch({ commitSha: c, scope: 'notes', files })
    for (const f of files) expect((await batch.readBytes(f)).kind).toBe('ok')
    expect(env.count(ARCHIVE)).toBe(0)
    expect(env.count(BLOB)).toBe(GITLAB_ARCHIVE_THRESHOLD)
  })

  it('31 件: archive.zip を 1 回（コミット SHA と path を指定）読み、本文は通信せずに返す', async () => {
    const env = gitlabEnv()
    const [c] = env.fake.seed([{ ...leafFiles(31), 'README.md': 'r' }])
    const files = wanted(env.fake, c)
    const batch = await env.remote.openBlobBatch({ commitSha: c, scope: 'notes', files })
    for (const f of files) {
      const r = await batch.readText(f)
      expect(r).toEqual({ kind: 'ok', text: text(env.fake.getBlob(f.sha)) })
    }
    const zipCalls = env.wire.calls.filter((c2) => ARCHIVE.test(c2.url))
    expect(zipCalls).toHaveLength(1)
    const u = new URL(zipCalls[0].url)
    expect(u.origin + u.pathname).toBe(`${P}/repository/archive.zip`)
    expect(u.searchParams.get('sha')).toBe(c)
    expect(u.searchParams.get('path')).toBe('.agasteer/notes')
    expect(zipCalls[0].headers['private-token']).toBe(TOKEN)
    expect(env.count(BLOB)).toBe(0)
  })

  it('アーカイブの範囲は path=.agasteer/archive', async () => {
    const env = gitlabEnv()
    const [c] = env.fake.seed([leafFiles(31, 'archive')])
    const files = wanted(env.fake, c, 'archive')
    const batch = await env.remote.openBlobBatch({ commitSha: c, scope: 'archive', files })
    for (const f of files) expect((await batch.readBytes(f)).kind).toBe('ok')
    const zip = env.wire.calls.find((c2) => ARCHIVE.test(c2.url))!
    expect(new URL(zip.url).searchParams.get('path')).toBe('.agasteer/archive')
    expect(env.count(BLOB)).toBe(0)
  })

  it('件数は blob SHA の種類で数える（同じ中身が並んでも 30 種類ならまとめ取りしない）', async () => {
    const env = gitlabEnv()
    const files: Record<string, string> = leafFiles(30)
    files['.agasteer/notes/Dup/copy.md'] = 'body 0\n'
    const [c] = env.fake.seed([files])
    const list = wanted(env.fake, c)
    expect(list).toHaveLength(31)
    await env.remote.openBlobBatch({ commitSha: c, scope: 'notes', files: list })
    expect(env.count(ARCHIVE)).toBe(0)
  })

  it('zip の先頭の 1 段の名前は決め打ちしない（どんな名前でも使える）', async () => {
    for (const rootName of [() => 'renamed-root', (d: string) => `${d}-v2`, () => 'プロジェクト']) {
      const env = gitlabEnv({ rootName })
      const [c] = env.fake.seed([leafFiles(31)])
      const files = wanted(env.fake, c)
      const batch = await env.remote.openBlobBatch({ commitSha: c, scope: 'notes', files })
      for (const f of files) expect((await batch.readBytes(f)).kind).toBe('ok')
      expect(env.count(BLOB)).toBe(0)
      vi.unstubAllGlobals()
    }
  })

  it('blob SHA が合わないもの（export の加工）だけ、1 件ずつ取り直す（元のバイト列を返す）', async () => {
    const env = gitlabEnv({
      transform: (path, bytes) =>
        path.endsWith('leaf007.md') ? new TextEncoder().encode('$Format:%H$\n') : bytes,
    })
    const [c] = env.fake.seed([leafFiles(31)])
    const files = wanted(env.fake, c)
    const batch = await env.remote.openBlobBatch({ commitSha: c, scope: 'notes', files })
    const target = files.find((f) => f.path.endsWith('leaf007.md'))!
    expect(await batch.readText(target)).toEqual({ kind: 'ok', text: 'body 7\n' })
    for (const f of files) if (f !== target) expect((await batch.readBytes(f)).kind).toBe('ok')
    expect(env.wire.calls.filter((c2) => BLOB.test(c2.url)).map((c2) => c2.url)).toEqual([
      `${P}/repository/blobs/${target.sha}/raw`,
    ])
  })

  it.each([
    ['500', (fake: FakeRemote) => fake.failNext('getArchive', 500)],
    ['429（1 分 5 回の別枠）', (fake: FakeRemote) => fake.rateLimit('getArchive')],
    [
      '403 の権限不足',
      (fake: FakeRemote) => fake.failNext('getArchive', 403, 'insufficient_granular_scope'),
    ],
    ['通信エラー', (fake: FakeRemote) => fake.dropResponse('getArchive', 'reject')],
  ])('zip 自体の失敗（%s）は、全部 1 件ずつに落とす（待たない）', async (_label, inject) => {
    const env = gitlabEnv()
    const [c] = env.fake.seed([leafFiles(31)])
    inject(env.fake)
    const files = wanted(env.fake, c)
    const batch = await env.remote.openBlobBatch({ commitSha: c, scope: 'notes', files })
    for (const f of files) expect((await batch.readBytes(f)).kind).toBe('ok')
    expect(env.count(ARCHIVE)).toBe(1)
    expect(env.count(BLOB)).toBe(31)
    expect(env.sleep).not.toHaveBeenCalled()
  })

  it('zip として読めない応答も、全部 1 件ずつに落とす', async () => {
    const env = gitlabEnv({ mangle: (z) => z.slice(0, 10) })
    const [c] = env.fake.seed([leafFiles(31)])
    const files = wanted(env.fake, c)
    const batch = await env.remote.openBlobBatch({ commitSha: c, scope: 'notes', files })
    for (const f of files) expect((await batch.readBytes(f)).kind).toBe('ok')
    expect(env.count(BLOB)).toBe(31)
  })

  it('読むコミットは固定（先端が進んでも、指定したコミットの中身を返す）', async () => {
    const env = gitlabEnv()
    const [c1] = env.fake.seed([leafFiles(31, 'notes', 'old')])
    env.fake.seed([leafFiles(31, 'notes', 'new')])
    const files = wanted(env.fake, c1)
    const batch = await env.remote.openBlobBatch({ commitSha: c1, scope: 'notes', files })
    expect(await batch.readText(files[0])).toEqual({ kind: 'ok', text: 'old 0\n' })
    expect(env.count(BLOB)).toBe(0)
  })
})

describe('GitLab の openBlobBatch: 429 の 1 回の待ち', () => {
  async function openSmall(env: ReturnType<typeof gitlabEnv>, n = 3) {
    const [c] = env.fake.seed([leafFiles(n)])
    const files = wanted(env.fake, c)
    const request: BlobBatchRequest = { commitSha: c, scope: 'notes', files }
    return { files, batch: await env.remote.openBlobBatch(request) }
  }

  it('1 件ずつの取得の 429: 60 秒待って取り直し、成功する', async () => {
    const env = gitlabEnv()
    const { files, batch } = await openSmall(env)
    env.fake.rateLimit('getBlob')
    expect((await batch.readBytes(files[0])).kind).toBe('ok')
    expect(env.sleep).toHaveBeenCalledTimes(1)
    expect(env.sleep.mock.calls[0][0]).toBe(60_000)
    expect(env.count(BLOB)).toBe(2)
  })

  it('取り直しも 429 なら、今と同じレート制限の失敗（約 60 秒）', async () => {
    const env = gitlabEnv()
    const { files, batch } = await openSmall(env)
    env.fake.rateLimit('getBlob', 2)
    expect(await batch.readBytes(files[0])).toEqual({
      kind: 'failed',
      failure: {
        kind: 'http',
        httpStatus: 429,
        rateLimitInfo: { isRateLimited: true, remainingSeconds: 60 },
      },
    })
    expect(env.count(BLOB)).toBe(2)
  })

  it('待ちは 1 つの窓口で 1 回まで（待ったあとの別の取得の 429 は待たない。範囲を変えても同じ）', async () => {
    const env = gitlabEnv()
    const { files, batch } = await openSmall(env)
    env.fake.rateLimit('getBlob')
    expect((await batch.readBytes(files[0])).kind).toBe('ok')
    env.fake.rateLimit('getBlob')
    expect((await batch.readBytes(files[1])).kind).toBe('failed')
    const other = await env.remote.openBlobBatch({ commitSha: 'x', scope: 'archive', files: [] })
    env.fake.rateLimit('getBlob')
    expect((await other.readBytes(files[2])).kind).toBe('failed')
    expect(env.sleep).toHaveBeenCalledTimes(1)
  })

  it('429 以外の失敗（404・500）は待たない', async () => {
    const env = gitlabEnv()
    const { files, batch } = await openSmall(env)
    env.fake.failNext('getBlob', 500)
    expect((await batch.readBytes(files[0])).kind).toBe('failed')
    expect((await batch.readBytes({ path: 'x', sha: '0'.repeat(40) })).kind).toBe('failed')
    expect(env.sleep).not.toHaveBeenCalled()
  })

  it('まとめ取りのあとの 1 件ずつ（SHA の不一致分）の 429 も待つ', async () => {
    const env = gitlabEnv({
      transform: (p, b) => (p.endsWith('leaf000.md') ? new TextEncoder().encode('x') : b),
    })
    const [c] = env.fake.seed([leafFiles(31)])
    const files = wanted(env.fake, c)
    const batch = await env.remote.openBlobBatch({ commitSha: c, scope: 'notes', files })
    env.fake.rateLimit('getBlob')
    expect(await batch.readText(files[0])).toEqual({ kind: 'ok', text: 'body 0\n' })
    expect(env.sleep).toHaveBeenCalledTimes(1)
  })

  it('stale 判定・Push で使う単発の読み取り（readBlob・getHead）は待たない', async () => {
    const env = gitlabEnv()
    const [c] = env.fake.seed([leafFiles(1)])
    env.fake.rateLimit('getBlob')
    expect((await env.remote.readBlob(wanted(env.fake, c)[0].sha)).kind).toBe('failed')
    env.fake.rateLimit('getRef')
    expect((await env.remote.getHead('main')).kind).toBe('failed')
    expect(env.sleep).not.toHaveBeenCalled()
  })
})

describe('GitHub の openBlobBatch は通信を変えない', () => {
  function githubEnv() {
    const fake = new FakeRemote({ now: () => T0, tokens: [TOKEN] })
    const wire = createGitHubWire({ remote: fake, repo: 'owner/repo' })
    vi.stubGlobal('fetch', wire.fetch)
    return { fake, wire, remote: new GithubRemote({ repoName: 'owner/repo', token: TOKEN }) }
  }

  it('開くだけでは通信しない。読み取りは readFileAtCommit・readBlob と同じリクエスト', async () => {
    const env = githubEnv()
    const [c] = env.fake.seed([leafFiles(40)])
    const files = wanted(env.fake, c)
    const batch = await env.remote.openBlobBatch({ commitSha: c, scope: 'notes', files })
    expect(env.wire.calls).toHaveLength(0)

    await batch.readText(files[0])
    await batch.readBytes(files[0])
    // Contents API の `t=<ミリ秒>`（キャッシュ避け）は時刻で変わるので外して比べる
    const shape = ({ method, url, headers, cache }: (typeof env.wire.calls)[number]) => ({
      method,
      url: url.replace(/([?&])t=\d+&?/, '$1'),
      headers,
      cache,
    })
    const viaBatch = env.wire.calls.map(shape)
    env.wire.resetCalls()
    await env.remote.readFileAtCommit(c, files[0])
    await env.remote.readBlob(files[0].sha)
    const direct = env.wire.calls.map(shape)
    expect(viaBatch).toEqual(direct)
    expect(viaBatch).toHaveLength(2)
  })

  it('429 で待たない（1 回で失敗を返す）', async () => {
    const env = githubEnv()
    const [c] = env.fake.seed([leafFiles(1)])
    const files = wanted(env.fake, c)
    const batch = await env.remote.openBlobBatch({ commitSha: c, scope: 'notes', files })
    env.fake.rateLimit('getContents')
    const r = await batch.readText(files[0])
    expect(r.kind).toBe('failed')
    expect(env.wire.calls).toHaveLength(1)
  })
})

describe('Pull（GitLab）: まとめ取りと 429 の待ち', () => {
  it('31 件: archive.zip を 1 回読み、優先順に onLeaf を呼ぶ（onStructure → onLeaf → onPriorityComplete）', async () => {
    const env = gitlabEnv()
    env.fake.seed([leafFiles(31)])
    const events: string[] = []
    const r = await pullFromGitHub(env.settings, {
      onStructure: () => {
        events.push('structure')
        return { leafPaths: ['Note3/leaf028.md'], noteIds: [] }
      },
      onLeaf: (leaf) => events.push(`leaf:${leaf.title}`),
      onPriorityComplete: () => events.push('priority'),
    })
    expect(r.success).toBe(true)
    expect(r.leaves).toHaveLength(31)
    expect(r.leaves.find((l) => l.title === 'leaf007')?.content).toBe('body 7\n')
    expect(events.slice(0, 3)).toEqual(['structure', 'leaf:leaf028', 'priority'])
    expect(events.filter((e) => e.startsWith('leaf:'))).toHaveLength(31)
    expect(env.count(ARCHIVE)).toBe(1)
    expect(env.count(BLOB)).toBe(0)
  })

  it('キャッシュで省くものは数えない（31 件のうち 2 件がキャッシュにあれば 1 件ずつ）', async () => {
    const env = gitlabEnv()
    const [c] = env.fake.seed([leafFiles(31)])
    const cachedLeaves = new Map<string, Leaf>()
    for (const f of wanted(env.fake, c).slice(0, 2)) {
      cachedLeaves.set(f.sha, { content: text(env.fake.getBlob(f.sha)) } as Leaf)
    }
    const r = await pullFromGitHub(env.settings, { cachedLeaves })
    expect(r.success).toBe(true)
    expect(env.count(ARCHIVE)).toBe(0)
    expect(env.count(BLOB)).toBe(29)
  })

  it('アーカイブも同じコミットのまとめ取り（path=.agasteer/archive）', async () => {
    const env = gitlabEnv()
    env.fake.seed([{ ...leafFiles(2), ...leafFiles(31, 'archive', 'old') }])
    const r = await pullFromGitHub(env.settings, { archive: {} })
    expect(r.success).toBe(true)
    expect(r.archive?.leaves).toHaveLength(31)
    const zips = env.wire.calls.filter((c) => ARCHIVE.test(c.url))
    expect(zips.map((z) => new URL(z.url).searchParams.get('path'))).toEqual(['.agasteer/archive'])
    expect(env.count(BLOB)).toBe(2)
  })

  it('本文の 429: 60 秒待ってから残りを取り直し、Pull は成功する（待つ前は終わらない）', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const env = gitlabEnv()
    env.fake.seed([leafFiles(12)])
    env.fake.rateLimit('getBlob')
    let done = false
    const p = pullFromGitHub(env.settings).then((r) => {
      done = true
      return r
    })
    await vi.advanceTimersByTimeAsync(59_000)
    expect(done).toBe(false)
    await vi.advanceTimersByTimeAsync(1_000)
    const r = await p
    expect(r.success).toBe(true)
    expect(r.leaves).toHaveLength(12)
    // 429 の 1 件の取り直しで、12 件 + 1 回
    expect(env.count(BLOB)).toBe(13)
  })

  it('取り直しも 429 なら、今と同じ失敗（本文が欠けた Pull は E-2008）', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const env = gitlabEnv()
    env.fake.seed([leafFiles(1)])
    env.fake.rateLimit('getBlob', 2)
    const p = pullFromGitHub(env.settings)
    await vi.advanceTimersByTimeAsync(60_000)
    const r = await p
    expect(r.success).toBe(false)
    expect(r.errorCode).toBe('E-2008')
  })
})

describe('スナップショット（GitLab）: まとめ取りと 429 の待ち', () => {
  it('31 件: 範囲ごとに archive.zip を 1 回（Home と アーカイブ）', async () => {
    const env = gitlabEnv()
    const [c] = env.fake.seed([{ ...leafFiles(31), ...leafFiles(31, 'archive', 'old') }])
    const r = await fetchCommitSnapshot(env.settings, c, {
      includeArchive: true,
      contentCache: new Map(),
    })
    expect(r.status).toBe('success')
    if (r.status !== 'success') return
    expect(r.home.leaves).toHaveLength(31)
    expect(r.archive?.leaves.find((l) => l.title === 'leaf005')?.content).toBe('old 5\n')
    expect(env.count(ARCHIVE)).toBe(2)
    expect(env.count(BLOB)).toBe(0)
  })

  it('contentCache で分かっている本文は数えない', async () => {
    const env = gitlabEnv()
    const [c] = env.fake.seed([leafFiles(31)])
    const contentCache = new Map<string, string>()
    const first = wanted(env.fake, c)[0]
    contentCache.set(first.sha, text(env.fake.getBlob(first.sha)))
    const r = await fetchCommitSnapshot(env.settings, c, { includeArchive: false, contentCache })
    expect(r.status).toBe('success')
    expect(env.count(ARCHIVE)).toBe(0)
    expect(env.count(BLOB)).toBe(30)
  })

  it('本文の 429 が 2 回続けば rateLimited（1 回目のあとに 60 秒待つ）', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const env = gitlabEnv()
    const [c] = env.fake.seed([leafFiles(1)])
    env.fake.rateLimit('getBlob', 2)
    const p = fetchCommitSnapshot(env.settings, c, {
      includeArchive: false,
      contentCache: new Map(),
    })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(await p).toMatchObject({ status: 'error', reason: 'rateLimited' })
    expect(env.count(BLOB)).toBe(2)
  })

  it('待っている間に比較の時間上限で打ち切られたら timeout', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const env = gitlabEnv()
    const [c] = env.fake.seed([leafFiles(1)])
    env.fake.rateLimit('getBlob')
    const ctrl = new AbortController()
    const p = fetchCommitSnapshot(env.settings, c, {
      includeArchive: false,
      contentCache: new Map(),
      signal: ctrl.signal,
    })
    await vi.advanceTimersByTimeAsync(10_000)
    ctrl.abort()
    expect(await p).toEqual({ status: 'error', reason: 'timeout' })
    expect(env.count(BLOB)).toBe(1)
  })
})
