// @vitest-environment jsdom
/**
 * GitLab の本文のまとめ取り（archive.zip）と 429 の 1 回の待ち（#382 / #360 PR 10。設計書 §1.6・§4.10）。
 *
 * `GitLabWire`（偽リモート）の上で、`SyncRemote.openBlobBatch` と、それを使う Pull（`pullFromGitHub`）・
 * スナップショット（`fetchCommitSnapshot`）を流す。スナップショットは 429 で待たない（比較の 20 秒の上限に
 * 負けるため）。GitHub 版の窓口が通信を変えないことも確かめる。
 * 同期先の判別だけ GitLab を認識する版に差し替える（PR 12a からは本物も認識する。差し替えは残している）。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../../sync/sync-target', async (importOriginal) =>
  (await import('./push-kit-mocks')).gitlabAwareSyncTarget(importOriginal)
)
// 診断の記録（Push の送信の失敗が書く）は IndexedDB に触れるので止める（push-gitlab.test.ts と同じ）
const diag = vi.hoisted(() => ({ fn: vi.fn() }))
vi.mock('../../../diagnostics/record', () => ({ recordDiag: diag.fn }))

import type { Leaf, Settings } from '../../../types'
import { FakeRemote } from './fake-remote'
import { createGitHubWire } from './github-wire'
import { createGitLabWire, type GitLabArchiveOptions } from './gitlab-wire'
import { GithubRemote } from '../../remote/github-remote'
import { GitLabRemote } from '../../remote/gitlab-remote'
import { GITLAB_ARCHIVE_THRESHOLD } from '../../remote/gitlab-bulk'
import type { BlobBatchRequest } from '../../remote/types'
import { pullArchive, pullFromGitHub } from '../../github'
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
    ['429（共通の 1 分 100 回の枠）', (fake: FakeRemote) => fake.rateLimit('getArchive')],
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

describe('スナップショット（GitLab）: まとめ取りと、429 で待たないこと', () => {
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

  it('本文の 429 は待たずに rateLimited（タイマーを進めずに終わり、待ちのタイマーを作らない。取り直さない）', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const env = gitlabEnv()
    const [c] = env.fake.seed([leafFiles(1)])
    env.fake.rateLimit('getBlob')
    const p = fetchCommitSnapshot(env.settings, c, {
      includeArchive: false,
      contentCache: new Map(),
    })
    expect(await settles(p)).toMatchObject({ status: 'error', reason: 'rateLimited' })
    expect(vi.getTimerCount()).toBe(0)
    expect(env.count(BLOB)).toBe(1)
  })

  it('時間上限の signal を渡していても、本文の 429 は timeout でなく rateLimited（待たない）', async () => {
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
    expect(await settles(p)).toMatchObject({ status: 'error', reason: 'rateLimited' })
    expect(ctrl.signal.aborted).toBe(false)
    expect(env.count(BLOB)).toBe(1)
  })

  it('31 件で zip が 429 なら、1 件ずつに落とし、1 件ずつの 429 も待たずに rateLimited', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const env = gitlabEnv()
    const [c] = env.fake.seed([leafFiles(31)])
    env.fake.rateLimit('getArchive')
    env.fake.rateLimit('getBlob')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const p = fetchCommitSnapshot(env.settings, c, {
        includeArchive: false,
        contentCache: new Map(),
      })
      expect(await settles(p)).toMatchObject({ status: 'error', reason: 'rateLimited' })
      expect(env.count(ARCHIVE)).toBe(1)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      warn.mockRestore()
    }
  })
})

// ---------------------------------------------------------------------------
// 追加の境界（テスト設計の 1〜29）
// ---------------------------------------------------------------------------

// 偽のタイマー（`vi.useFakeTimers`）に差し替えられる前の、実時間のタイマー
const realSetTimeout = globalThis.setTimeout
const realClearTimeout = globalThis.clearTimeout

/** 偽のタイマーを進めずに、実時間 `ms` 以内に終わること（もう 1 回待つなら終わらないので失敗） */
async function settles<T>(p: Promise<T>, ms = 3000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = realSetTimeout(
      () => reject(new Error(`偽のタイマーを進めずに ${ms}ms 以内に終わらなかった`)),
      ms
    )
  })
  try {
    return await Promise.race([p, timeout])
  } finally {
    realClearTimeout(timer)
  }
}

/** 終わったかを外から見られる Promise */
function track<T>(p: Promise<T>) {
  const state = { done: false }
  const promise = p.then((v) => {
    state.done = true
    return v
  })
  return { state, promise }
}

/**
 * 本物の fetch と同じく `signal` の打ち切りで reject する fetch（偽リモートのワイヤは `signal` を見ない）。
 * 打ち切り済みで送らなかったものも含め、呼ばれた URL を `attempted` に残す
 */
function abortable(fetchFn: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>) {
  const attempted: string[] = []
  const fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    attempted.push(String(input))
    const signal = init?.signal
    if (!signal) return fetchFn(input, init)
    if (signal.aborted) return Promise.reject(signal.reason)
    return new Promise<Response>((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      fetchFn(input, init).then(resolve, reject)
    })
  }
  return { fetch, attempted }
}

const enc = (s: string) => new TextEncoder().encode(s)

/** バイト列でファイルを置いたコミットを 1 つ積む（文字列でない中身を seed する） */
function seedBytes(fake: FakeRemote, files: Record<string, Uint8Array>): string {
  const map = new Map(
    Object.entries(files).map(([path, bytes]) => [
      path,
      { mode: '100644', sha: fake.createBlob(bytes) },
    ])
  )
  return fake.commitOnBranch(fake.defaultBranch, map, 'seed').sha
}

function indexOfBytes(haystack: Uint8Array, needle: Uint8Array): number {
  outer: for (let i = 0; i + needle.length <= haystack.length; i++) {
    for (let k = 0; k < needle.length; k++) if (haystack[i + k] !== needle[k]) continue outer
    return i
  }
  return -1
}

/** `getBlob` の n 回目（1 から）にだけ 429 を注入する */
function rateLimitBlobCalls(fake: FakeRemote, ...nth: number[]) {
  let n = 0
  fake.onBefore('getBlob', () => {
    if (nth.includes(++n)) fake.rateLimit('getBlob')
  })
}

const META = '{"version":1,"notes":{},"leaves":{},"pushCount":0}'
const fakeTimers = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

describe('本文のバイト列とパス: zip 経由と 1 件ずつで同じ', () => {
  it('BOM・不正な UTF-8・NUL を含むバイナリ・空ファイル・CRLF を混ぜた 31 件: readBytes は元のバイト列、readText は 1 件ずつの窓口と一致（空ファイルも通信なし）', async () => {
    const env = gitlabEnv()
    const special: Record<string, Uint8Array> = {
      '.agasteer/notes/S/bom.md': Uint8Array.of(0xef, 0xbb, 0xbf, ...enc('bom\n')),
      '.agasteer/notes/S/bad-utf8.md': Uint8Array.of(0x61, 0xff, 0xfe, 0xc3, 0x28, 0x0a),
      '.agasteer/notes/S/binary.md': Uint8Array.of(0, 1, 2, 0, 0xff, 0x0a, 0),
      '.agasteer/notes/S/empty.md': new Uint8Array(),
      '.agasteer/notes/S/crlf.md': enc('a\r\nb\r\n'),
    }
    const plain = Object.fromEntries(
      Object.entries(leafFiles(26)).map(([p, t]) => [p, enc(t)] as const)
    )
    const c = seedBytes(env.fake, { ...special, ...plain })
    const files = wanted(env.fake, c)
    expect(files).toHaveLength(31)
    const batch = await env.remote.openBlobBatch({ commitSha: c, scope: 'notes', files })
    const viaZip = new Map<string, { bytes: number[]; text: unknown }>()
    for (const f of files) {
      const b = await batch.readBytes(f)
      if (b.kind !== 'ok') throw new Error(`readBytes failed: ${f.path}`)
      viaZip.set(f.path, { bytes: [...b.bytes], text: await batch.readText(f) })
    }
    expect(env.count(ARCHIVE)).toBe(1)
    expect(env.count(BLOB)).toBe(0)

    for (const f of files) {
      expect(viaZip.get(f.path)!.bytes).toEqual([...env.fake.getBlob(f.sha)])
      const oneByOne = await env.remote.openBlobBatch({
        commitSha: c,
        scope: 'notes',
        files: [f],
      })
      expect(viaZip.get(f.path)!.text).toEqual(await oneByOne.readText(f))
    }
    expect(viaZip.get('.agasteer/notes/S/empty.md')!.bytes).toEqual([])
  })

  it('日本語・絵文字・空白・記号を含むパスの 31 件: 通信なしで、本文が一致する', async () => {
    const env = gitlabEnv()
    const files: Record<string, string> = leafFiles(28)
    files['.agasteer/notes/日本語ノート/メモ 😀#1.md'] = 'にほんご\n'
    files['.agasteer/notes/日本語ノート/空白 と%25.md'] = 'percent\n'
    files['.agasteer/notes/絵文字🎉/リーフ?.md'] = 'emoji\n'
    const [c] = env.fake.seed([files])
    const list = wanted(env.fake, c)
    expect(list).toHaveLength(31)
    const batch = await env.remote.openBlobBatch({ commitSha: c, scope: 'notes', files: list })
    for (const f of list) {
      expect(await batch.readText(f)).toEqual({ kind: 'ok', text: files[f.path] })
    }
    expect(env.count(BLOB)).toBe(0)
  })
})

describe('openBlobBatch（GitLab）: 件数・範囲・照合の境界', () => {
  it('zip が 429、1 件ずつの 1 件目も 429（31 件）: 待ちは 1 回で、全部読める', async () => {
    const env = gitlabEnv()
    const [c] = env.fake.seed([leafFiles(31)])
    env.fake.rateLimit('getArchive')
    env.fake.rateLimit('getBlob')
    const files = wanted(env.fake, c)
    const batch = await env.remote.openBlobBatch({ commitSha: c, scope: 'notes', files })
    for (const f of files) expect((await batch.readBytes(f)).kind).toBe('ok')
    expect(env.sleep).toHaveBeenCalledTimes(1)
    expect(env.count(ARCHIVE)).toBe(1)
    expect(env.count(BLOB)).toBe(32)
  })

  it('31 種類で 32 件（1 件は同じ中身）: zip を 1 回読み、本文は通信なし', async () => {
    const env = gitlabEnv()
    const files: Record<string, string> = leafFiles(31)
    files['.agasteer/notes/Dup/copy.md'] = 'body 0\n'
    const [c] = env.fake.seed([files])
    const list = wanted(env.fake, c)
    expect(list).toHaveLength(32)
    const batch = await env.remote.openBlobBatch({ commitSha: c, scope: 'notes', files: list })
    for (const f of list) {
      expect(await batch.readText(f)).toEqual({ kind: 'ok', text: files[f.path] })
    }
    expect(env.count(ARCHIVE)).toBe(1)
    expect(env.count(BLOB)).toBe(0)
  })

  it('範囲 notes に .agasteer/archive/ のファイルが 1 件混ざる（31 種類）: その 1 件だけ 1 件ずつ読む', async () => {
    const env = gitlabEnv()
    const [c] = env.fake.seed([{ ...leafFiles(30), '.agasteer/archive/x.md': 'arch\n' }])
    const stray = {
      path: '.agasteer/archive/x.md',
      sha: env.fake.files(c).get('.agasteer/archive/x.md')!.sha,
    }
    const files = [...wanted(env.fake, c), stray]
    const batch = await env.remote.openBlobBatch({ commitSha: c, scope: 'notes', files })
    for (const f of files) expect((await batch.readBytes(f)).kind).toBe('ok')
    expect(await batch.readText(stray)).toEqual({ kind: 'ok', text: 'arch\n' })
    expect(env.count(ARCHIVE)).toBe(1)
    expect(env.wire.calls.filter((c2) => BLOB.test(c2.url)).map((c2) => c2.url)).toEqual([
      `${P}/repository/blobs/${stray.sha}/raw`,
      `${P}/repository/blobs/${stray.sha}/raw`,
    ])
  })

  it('zip のエントリのデータ部が壊れている（バイトの反転）: 例外なく全部読め、元のバイト列と一致する', async () => {
    let found = -1
    const env = gitlabEnv({
      mangle: (z) => {
        const out = z.slice()
        const needle = enc('body 7\n')
        found = indexOfBytes(out, needle)
        for (let k = 0; k < needle.length && found >= 0; k++)
          out[found + k] = ~out[found + k] & 0xff
        return out
      },
    })
    const [c] = env.fake.seed([leafFiles(31)])
    const files = wanted(env.fake, c)
    const batch = await env.remote.openBlobBatch({ commitSha: c, scope: 'notes', files })
    expect(found).toBeGreaterThanOrEqual(0)
    for (const f of files) {
      const r = await batch.readBytes(f)
      if (r.kind !== 'ok') throw new Error(`readBytes failed: ${f.path}`)
      expect([...r.bytes]).toEqual([...env.fake.getBlob(f.sha)])
    }
    // 照合で合わない 1 件だけが 1 件ずつに落ちる
    const target = files.find((f) => f.path.endsWith('leaf007.md'))!
    expect(env.wire.calls.filter((c2) => BLOB.test(c2.url)).map((c2) => c2.url)).toEqual([
      `${P}/repository/blobs/${target.sha}/raw`,
    ])
  })

  it('同じ中身の 2 件の片方だけ加工されている（31 種類）: もう片方の path で照合が通り、通信なし', async () => {
    const env = gitlabEnv({
      transform: (path, bytes) => (path.endsWith('Dup/a.md') ? enc('$Format:%H$\n') : bytes),
    })
    const files: Record<string, string> = leafFiles(31)
    files['.agasteer/notes/Dup/a.md'] = 'body 0\n'
    const [c] = env.fake.seed([files])
    const list = wanted(env.fake, c)
    const batch = await env.remote.openBlobBatch({ commitSha: c, scope: 'notes', files: list })
    const dup = list.find((f) => f.path.endsWith('Dup/a.md'))!
    expect(await batch.readText(dup)).toEqual({ kind: 'ok', text: 'body 0\n' })
    for (const f of list) expect((await batch.readBytes(f)).kind).toBe('ok')
    expect(env.count(BLOB)).toBe(0)
  })

  it('zip の失敗では console.warn を 1 回だけ出し（console.error は出さない）、成功では出さない', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const env = gitlabEnv()
      const [c] = env.fake.seed([leafFiles(31)])
      const files = wanted(env.fake, c)
      env.fake.failNext('getArchive', 500)
      const failed = await env.remote.openBlobBatch({ commitSha: c, scope: 'notes', files })
      for (const f of files) expect((await failed.readBytes(f)).kind).toBe('ok')
      expect(warn).toHaveBeenCalledTimes(1)
      expect(error).not.toHaveBeenCalled()

      warn.mockClear()
      const ok = await env.remote.openBlobBatch({ commitSha: c, scope: 'notes', files })
      for (const f of files) expect((await ok.readBytes(f)).kind).toBe('ok')
      expect(warn).not.toHaveBeenCalled()
      expect(error).not.toHaveBeenCalled()
    } finally {
      warn.mockRestore()
      error.mockRestore()
    }
  })
})

describe('待たない読み取り（GitLab）', () => {
  it('Push の送信（POST /repository/commits）の 429 では、注入した待ちを呼ばない', async () => {
    const env = gitlabEnv()
    env.fake.rateLimit('commitActions')
    const r = await env.remote.commitTree({
      branch: 'main',
      baseCommitSha: null,
      entries: [{ path: '.agasteer/notes/x.md', mode: '100644', type: 'blob', content: 'x\n' }],
      startedAt: T0,
    })
    expect(r).toMatchObject({ kind: 'failed', stage: 'commit', failure: { httpStatus: 429 } })
    expect(env.fake.opCounts.get('commitActions')).toBe(1)
    expect(env.sleep).not.toHaveBeenCalled()
  })

  it('接続テスト（プロジェクト・ツリー）の 429 では、注入した待ちを呼ばない', async () => {
    const env = gitlabEnv()
    env.fake.seed([leafFiles(1)])
    env.fake.rateLimit('getRepo')
    expect((await env.remote.checkConnection()).kind).toBe('failed')
    const fresh = new GitLabRemote({ projectPath: PROJECT, token: TOKEN }, { sleep: env.sleep })
    env.fake.rateLimit('getTree')
    expect(await fresh.checkConnection()).toMatchObject({
      kind: 'failed',
      stage: 'repo',
      failure: { httpStatus: 429 },
    })
    expect(env.count(/\/repository\/tree\?/)).toBe(1)
    expect(env.sleep).not.toHaveBeenCalled()
  })

  it('readFileAtHead の 429 では、注入した待ちを呼ばない', async () => {
    const env = gitlabEnv()
    env.fake.seed([{ '.agasteer/notes/metadata.json': META }])
    env.fake.rateLimit('getContents')
    expect(await env.remote.readFileAtHead('.agasteer/notes/metadata.json')).toMatchObject({
      kind: 'failed',
      failure: { httpStatus: 429 },
    })
    expect(env.sleep).not.toHaveBeenCalled()
  })
})

describe('Pull（GitLab）: 待ちの 1 回と範囲の独立', () => {
  it('Home で待ちを使ったあと、アーカイブの本文の 429 は待たずに E-4008（追加の 60 秒なし）', async () => {
    fakeTimers()
    const env = gitlabEnv()
    env.fake.seed([{ ...leafFiles(1), ...leafFiles(1, 'archive', 'old') }])
    // 1 回目＝Home の本文、2 回目＝その取り直し、3 回目＝アーカイブの本文
    rateLimitBlobCalls(env.fake, 1, 3)
    const p = pullFromGitHub(env.settings, { archive: {} })
    await vi.advanceTimersByTimeAsync(60_000)
    const r = await settles(p)
    expect(r).toMatchObject({ success: false, errorCode: 'E-4008' })
    expect(env.count(BLOB)).toBe(3)
  })

  it('metadata.json の 429 は待たない（タイマーを進めずに、今のレート制限のコードで終わる）', async () => {
    fakeTimers()
    const env = gitlabEnv()
    env.fake.seed([{ ...leafFiles(2), '.agasteer/notes/metadata.json': META }])
    env.fake.rateLimit('getBlob')
    const r = await settles(pullFromGitHub(env.settings))
    expect(r).toMatchObject({
      success: false,
      message: 'github.rateLimited',
      errorCode: 'E-2015',
      httpStatus: 429,
      rateLimitInfo: { isRateLimited: true, remainingSeconds: 60 },
    })
    // 60 秒の待ちのタイマーを予約していない
    expect(vi.getTimerCount()).toBe(0)
    expect(env.count(BLOB)).toBe(1)
  })

  it('31 件のうち 1 件がキャッシュ: 取るのは 30 件なので zip を読まない（1 件ずつ 30 回）', async () => {
    const env = gitlabEnv()
    const [c] = env.fake.seed([leafFiles(31)])
    const first = wanted(env.fake, c)[0]
    const cachedLeaves = new Map<string, Leaf>([
      [first.sha, { content: text(env.fake.getBlob(first.sha)) } as Leaf],
    ])
    expect((await pullFromGitHub(env.settings, { cachedLeaves })).success).toBe(true)
    expect(env.count(ARCHIVE)).toBe(0)
    expect(env.count(BLOB)).toBe(30)
  })

  it('32 件のうち 1 件がキャッシュ: 取るのは 31 件なので zip を 1 回読み、1 件ずつは 0 回', async () => {
    const env = gitlabEnv()
    const [c] = env.fake.seed([leafFiles(32)])
    const first = wanted(env.fake, c)[0]
    const cachedLeaves = new Map<string, Leaf>([
      [first.sha, { content: text(env.fake.getBlob(first.sha)) } as Leaf],
    ])
    expect((await pullFromGitHub(env.settings, { cachedLeaves })).success).toBe(true)
    expect(env.count(ARCHIVE)).toBe(1)
    expect(env.count(BLOB)).toBe(0)
  })

  it('範囲ごとに独立に数える: notes 30 + archive 30 は zip なし（1 件ずつ 60 回）', async () => {
    const env = gitlabEnv()
    env.fake.seed([{ ...leafFiles(30), ...leafFiles(30, 'archive', 'old') }])
    const r = await pullFromGitHub(env.settings, { archive: {} })
    expect(r.success).toBe(true)
    expect(env.count(ARCHIVE)).toBe(0)
    expect(env.count(BLOB)).toBe(60)
  })

  it('範囲ごとに独立に数える: notes 31 + archive 31 は zip 2 回（notes → archive の順）、1 件ずつは 0 回', async () => {
    const env = gitlabEnv()
    env.fake.seed([{ ...leafFiles(31), ...leafFiles(31, 'archive', 'old') }])
    const r = await pullFromGitHub(env.settings, { archive: {} })
    expect(r.success).toBe(true)
    expect(r.leaves).toHaveLength(31)
    expect(r.archive?.leaves).toHaveLength(31)
    const zips = env.wire.calls.filter((c) => ARCHIVE.test(c.url))
    expect(zips.map((z) => new URL(z.url).searchParams.get('path'))).toEqual([
      '.agasteer/notes',
      '.agasteer/archive',
    ])
    expect(env.count(BLOB)).toBe(0)
  })

  it('Home は 429 なし、アーカイブの 1 件目だけ 429: 60 秒待って取り直し、Pull は成功する', async () => {
    fakeTimers()
    const env = gitlabEnv()
    env.fake.seed([{ ...leafFiles(2), ...leafFiles(2, 'archive', 'old') }])
    rateLimitBlobCalls(env.fake, 3)
    const t = track(pullFromGitHub(env.settings, { archive: {} }))
    await vi.advanceTimersByTimeAsync(59_000)
    expect(t.state.done).toBe(false)
    await vi.advanceTimersByTimeAsync(1_000)
    const r = await t.promise
    expect(r.success).toBe(true)
    expect(r.archive?.leaves).toHaveLength(2)
    expect(env.count(BLOB)).toBe(5)
  })

  it('並列の一斉 429（12 件中 10 件）: 59 秒では送り直さず、60 秒で全部そろう（待ちのタイマーは 1 本）', async () => {
    fakeTimers()
    const env = gitlabEnv()
    env.fake.seed([leafFiles(12)])
    env.fake.rateLimit('getBlob', 10)
    const t = track(pullFromGitHub(env.settings))
    await vi.advanceTimersByTimeAsync(59_000)
    expect(t.state.done).toBe(false)
    expect(env.count(BLOB)).toBe(10)
    expect(vi.getTimerCount()).toBe(1)
    await vi.advanceTimersByTimeAsync(1_000)
    const r = await t.promise
    expect(r.success).toBe(true)
    expect(r.leaves).toHaveLength(12)
    expect(env.count(BLOB)).toBe(22)
  })

  it('同じリモートで 429 を伴う Pull を 2 回続けても、各回 60 秒待って成功する（待ちは Pull ごと）', async () => {
    fakeTimers()
    const env = gitlabEnv()
    env.fake.seed([leafFiles(3)])
    for (let round = 0; round < 2; round++) {
      env.fake.rateLimit('getBlob')
      const t = track(pullFromGitHub(env.settings))
      await vi.advanceTimersByTimeAsync(59_000)
      expect(t.state.done).toBe(false)
      await vi.advanceTimersByTimeAsync(1_000)
      expect((await t.promise).success).toBe(true)
    }
    expect(env.count(BLOB)).toBe(8)
  })

  it('段階ロードの順（第 1 優先 0 件・zip あり・31 件）: onStructure → onPriorityComplete → zip → onLeaf×31', async () => {
    const env = gitlabEnv()
    env.fake.seed([leafFiles(31)])
    const events: string[] = []
    env.fake.onBefore('getArchive', () => events.push('zip'))
    const r = await pullFromGitHub(env.settings, {
      onStructure: () => {
        events.push('structure')
        return { leafPaths: [], noteIds: [] }
      },
      onLeaf: () => events.push('leaf'),
      onPriorityComplete: () => events.push('priority'),
    })
    expect(r.success).toBe(true)
    expect(events).toEqual(['structure', 'priority', 'zip', ...Array(31).fill('leaf')])
  })

  it('zip が失敗（500）しても段階ロードの順は同じ（第 1 優先 1 件: onStructure → その onLeaf → onPriorityComplete）', async () => {
    const env = gitlabEnv()
    env.fake.seed([leafFiles(31)])
    env.fake.failNext('getArchive', 500)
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
    expect(events.slice(0, 3)).toEqual(['structure', 'leaf:leaf028', 'priority'])
    expect(events.filter((e) => e.startsWith('leaf:'))).toHaveLength(31)
    expect(env.count(ARCHIVE)).toBe(1)
    expect(env.count(BLOB)).toBe(31)
  })

  it('SHA の不一致がある場面でも、archive.zip は最初の 1 件ずつの取得より前に読む', async () => {
    const env = gitlabEnv({
      transform: (p, b) => (p.endsWith('leaf007.md') ? enc('$Format:%H$\n') : b),
    })
    env.fake.seed([leafFiles(31)])
    expect((await pullFromGitHub(env.settings)).success).toBe(true)
    const firstZip = env.wire.calls.findIndex((c) => ARCHIVE.test(c.url))
    const firstBlob = env.wire.calls.findIndex((c) => BLOB.test(c.url))
    expect(firstZip).toBeGreaterThanOrEqual(0)
    expect(firstBlob).toBeGreaterThan(firstZip)
    expect(env.count(BLOB)).toBe(1)
  })

  it('zip が 401: 全部 1 件ずつに落ち、1 件ずつも 401 なら E-2008（待たない）', async () => {
    const env = gitlabEnv()
    env.fake.seed([leafFiles(31)])
    env.fake.failNext('getArchive', 401)
    env.fake.failAlways('getBlob', 401)
    const r = await pullFromGitHub(env.settings)
    expect(r).toMatchObject({ success: false, errorCode: 'E-2008' })
    expect(env.count(ARCHIVE)).toBe(1)
    expect(env.count(BLOB)).toBe(31)
  })
})

describe('pullArchive（GitLab）', () => {
  it('31 件: path=.agasteer/archive の zip を 1 回読み、1 件ずつは 0 回', async () => {
    const env = gitlabEnv()
    env.fake.seed([leafFiles(31, 'archive', 'old')])
    const r = await pullArchive(env.settings, {})
    expect(r.success).toBe(true)
    expect(r.leaves).toHaveLength(31)
    const zips = env.wire.calls.filter((c) => ARCHIVE.test(c.url))
    expect(zips.map((z) => new URL(z.url).searchParams.get('path'))).toEqual(['.agasteer/archive'])
    expect(env.count(BLOB)).toBe(0)
  })

  it('本文の 429 が 2 回続けば、60 秒待ったあとに E-4008', async () => {
    fakeTimers()
    const env = gitlabEnv()
    env.fake.seed([leafFiles(1, 'archive', 'old')])
    env.fake.rateLimit('getBlob', 2)
    const t = track(pullArchive(env.settings, {}))
    await vi.advanceTimersByTimeAsync(59_000)
    expect(t.state.done).toBe(false)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(await t.promise).toMatchObject({ success: false, errorCode: 'E-4008' })
    expect(env.count(BLOB)).toBe(2)
  })
})

describe('スナップショット（GitLab）: 追加の境界', () => {
  it('zip の取得中に打ち切られたら timeout（1 件ずつに落とさない。1 件ずつは 0 回）', async () => {
    const env = gitlabEnv()
    const guarded = abortable(env.wire.fetch)
    vi.stubGlobal('fetch', guarded.fetch)
    const [c] = env.fake.seed([leafFiles(31)])
    const hold = env.fake.hold('getArchive')
    const ctrl = new AbortController()
    const p = fetchCommitSnapshot(env.settings, c, {
      includeArchive: false,
      contentCache: new Map(),
      signal: ctrl.signal,
    })
    await hold.arrived(1)
    ctrl.abort()
    expect(await p).toEqual({ status: 'error', reason: 'timeout' })
    // 打ち切り済みの 1 件ずつの取得も試みない（zip の失敗として 1 件ずつに落とさない）
    expect(guarded.attempted.filter((u) => BLOB.test(u))).toEqual([])
    expect(env.count(BLOB)).toBe(0)
    hold.releaseAll()
  })

  it('contentCache に 1 件ある 32 件: 取るのは 31 件なので zip を 1 回読み、1 件ずつは 0 回', async () => {
    const env = gitlabEnv()
    const [c] = env.fake.seed([leafFiles(32)])
    const first = wanted(env.fake, c)[0]
    const contentCache = new Map([[first.sha, text(env.fake.getBlob(first.sha))]])
    const r = await fetchCommitSnapshot(env.settings, c, { includeArchive: false, contentCache })
    expect(r.status).toBe('success')
    expect(env.count(ARCHIVE)).toBe(1)
    expect(env.count(BLOB)).toBe(0)
  })

  it('Home は 429 なし、アーカイブの本文だけ 429: 待たずに rateLimited（タイマーを進めない）', async () => {
    fakeTimers()
    const env = gitlabEnv()
    const [c] = env.fake.seed([{ ...leafFiles(1), ...leafFiles(1, 'archive', 'old') }])
    rateLimitBlobCalls(env.fake, 2)
    const p = fetchCommitSnapshot(env.settings, c, {
      includeArchive: true,
      contentCache: new Map(),
    })
    expect(await settles(p)).toMatchObject({ status: 'error', reason: 'rateLimited' })
    expect(vi.getTimerCount()).toBe(0)
    expect(env.count(BLOB)).toBe(2)
  })

  it('includeArchive: true でアーカイブが無い: zip も 1 件ずつも読まずに成功する', async () => {
    const env = gitlabEnv()
    const [c] = env.fake.seed([leafFiles(2)])
    const contentCache = new Map(
      wanted(env.fake, c).map((f) => [f.sha, text(env.fake.getBlob(f.sha))] as const)
    )
    const r = await fetchCommitSnapshot(env.settings, c, { includeArchive: true, contentCache })
    expect(r.status).toBe('success')
    if (r.status !== 'success') return
    expect(r.archive?.leaves).toEqual([])
    expect(env.count(ARCHIVE)).toBe(0)
    expect(env.count(BLOB)).toBe(0)
  })
})

describe('GitHub の Pull・スナップショットは、まとめ取りも待ちもしない', () => {
  function githubSyncEnv() {
    const fake = new FakeRemote({ now: () => T0, tokens: [TOKEN] })
    const wire = createGitHubWire({ remote: fake, repo: 'owner/repo' })
    vi.stubGlobal('fetch', wire.fetch)
    const settings = { repoName: 'owner/repo', token: TOKEN } as Settings
    return { fake, wire, settings }
  }

  it('Pull（40 件）は archive への通信をせず、本文の 429 は待たずに失敗する', async () => {
    const env = githubSyncEnv()
    env.fake.seed([leafFiles(40)])
    expect((await pullFromGitHub(env.settings)).success).toBe(true)
    expect(env.wire.calls.some((c) => /archive/.test(c.url))).toBe(false)

    fakeTimers()
    env.fake.rateLimit('getContents')
    const r = await settles(pullFromGitHub(env.settings))
    expect(r).toMatchObject({ success: false, errorCode: 'E-2008' })
    expect(vi.getTimerCount()).toBe(0)
    expect(env.wire.calls.some((c) => /archive/.test(c.url))).toBe(false)
  })

  it('スナップショット（40 件）は archive への通信をせず、本文の 429 は待たずに rateLimited', async () => {
    const env = githubSyncEnv()
    const [c] = env.fake.seed([leafFiles(40)])
    const ok = await fetchCommitSnapshot(env.settings, c, {
      includeArchive: true,
      contentCache: new Map(),
    })
    expect(ok.status).toBe('success')
    expect(env.wire.calls.some((c2) => /archive/.test(c2.url))).toBe(false)

    fakeTimers()
    env.fake.rateLimit('getBlob')
    const r = await settles(
      fetchCommitSnapshot(env.settings, c, { includeArchive: false, contentCache: new Map() })
    )
    expect(r).toMatchObject({ status: 'error', reason: 'rateLimited' })
    expect(vi.getTimerCount()).toBe(0)
  })
})
