/**
 * GitLab のプロジェクト情報の入口をまたぐ短期キャッシュ（#423）
 *
 * 観点:
 * 1. 同じ設定で窓口を作り直しても、`GET /projects/:id` は 1 回だけ（getRepoInfo・getHead）
 * 2. プロジェクトのパス・トークンが違えば別のキャッシュ
 * 3. 有効期限（`PROJECT_CACHE_TTL_MS`）を過ぎたら読み直す
 * 4. `empty_repo: true` は覚えない（次回も読む）
 * 5. キャッシュしたブランチが 404 → 破棄して読み直す（デフォルトブランチ名の変更・空に見えた）
 * 6. `checkConnection` は常に通信し、成功したらキャッシュを更新する
 * 7. トークンの生値がキャッシュキー・失敗の内容に出ない
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../diagnostics/record', () => ({ recordDiag: vi.fn() }))

import { GitLabRemote } from './gitlab-remote'
import { PROJECT_CACHE_TTL_MS, projectCacheKey } from './gitlab-project-cache'

const H0 = 'a'.repeat(40)
const PATH = 'group/proj'
const TOKEN = 'glpat-secret-token-value'

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

interface Env {
  defaultBranch: string
  empty: boolean
  /** 存在するブランチ名 */
  branches: Set<string>
}

/** プロジェクト・ブランチ・ツリーだけを返す fetch の偽物 */
function stubFetch(env: Env) {
  const fn = vi.fn(async (url: string) => {
    if (/\/repository\/branches\/(.+)$/.test(url)) {
      const name = decodeURIComponent(url.match(/\/repository\/branches\/(.+)$/)![1])
      return env.branches.has(name) ? json(200, { commit: { id: H0 } }) : json(404, {})
    }
    if (url.includes('/repository/tree')) return json(200, [])
    return json(200, { default_branch: env.defaultBranch, empty_repo: env.empty })
  })
  vi.stubGlobal('fetch', fn)
  return fn
}

const projectCalls = (fn: ReturnType<typeof vi.fn>) =>
  fn.mock.calls.filter((c) => /\/projects\/[^/]+$/.test(String(c[0]))).length

function remote(opts: { path?: string; token?: string; now?: () => number } = {}) {
  return new GitLabRemote(
    { projectPath: opts.path ?? PATH, token: opts.token ?? TOKEN },
    { now: opts.now }
  )
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('GitLab プロジェクト情報の短期キャッシュ（#423）', () => {
  it('窓口を作り直しても、getRepoInfo→getHead の連続で GET /projects/:id は 1 回だけ', async () => {
    const fn = stubFetch({ defaultBranch: 'main', empty: false, branches: new Set(['main']) })
    const a = await remote().getRepoInfo()
    expect(a).toEqual({ kind: 'ok', branch: 'main', isEmpty: false })
    const b = await remote().getRepoInfo()
    expect(b).toEqual({ kind: 'ok', branch: 'main', isEmpty: false })
    expect(await remote().getHead('main')).toEqual({ kind: 'ok', commitSha: H0 })
    expect(projectCalls(fn)).toBe(1)
  })

  it('プロジェクトのパスが違えば別のキャッシュ', async () => {
    const fn = stubFetch({ defaultBranch: 'main', empty: false, branches: new Set(['main']) })
    await remote({ path: 'g/a' }).getRepoInfo()
    await remote({ path: 'g/b' }).getRepoInfo()
    expect(projectCalls(fn)).toBe(2)
  })

  it('トークンが違えば別のキャッシュ', async () => {
    const fn = stubFetch({ defaultBranch: 'main', empty: false, branches: new Set(['main']) })
    await remote({ token: 'tok-1' }).getRepoInfo()
    await remote({ token: 'tok-2' }).getRepoInfo()
    expect(projectCalls(fn)).toBe(2)
  })

  it('有効期限を過ぎたら読み直す（期限ちょうども読み直す）', async () => {
    const fn = stubFetch({ defaultBranch: 'main', empty: false, branches: new Set(['main']) })
    let t = 1_000
    await remote({ now: () => t }).getRepoInfo()
    t += PROJECT_CACHE_TTL_MS - 1
    await remote({ now: () => t }).getRepoInfo()
    expect(projectCalls(fn)).toBe(1)
    t += 1
    await remote({ now: () => t }).getRepoInfo()
    expect(projectCalls(fn)).toBe(2)
  })

  it('empty_repo: true は覚えず、次回も読む。空でなくなったら以降は覚える', async () => {
    const env: Env = { defaultBranch: 'main', empty: true, branches: new Set() }
    const fn = stubFetch(env)
    expect(await remote().getRepoInfo()).toEqual({ kind: 'ok', branch: 'main', isEmpty: true })
    expect(await remote().getRepoInfo()).toEqual({ kind: 'ok', branch: 'main', isEmpty: true })
    expect(projectCalls(fn)).toBe(2)
    env.empty = false
    env.branches.add('main')
    expect(await remote().getRepoInfo()).toMatchObject({ isEmpty: false })
    await remote().getRepoInfo()
    expect(projectCalls(fn)).toBe(3)
  })

  const branchCalls = (fn: ReturnType<typeof vi.fn>) =>
    fn.mock.calls.filter((c) => /\/repository\/branches\//.test(String(c[0]))).length

  it('キャッシュした旧デフォルトブランチが 404 → 読み直し、新しい名前で 1 回だけ試し直して同じ回で成功する', async () => {
    const env: Env = { defaultBranch: 'master', empty: false, branches: new Set(['master']) }
    const fn = stubFetch(env)
    await remote().getRepoInfo()
    // デフォルトブランチ名が master → main に変わった
    env.defaultBranch = 'main'
    env.branches = new Set(['main'])
    fn.mockClear()
    const r = remote()
    const info = await r.getRepoInfo()
    expect(info).toMatchObject({ branch: 'master' })
    expect(await r.getHead('master')).toEqual({ kind: 'ok', commitSha: H0 })
    // project 1（読み直し）＋ブランチ 2（旧名の 404・新名の成功）
    expect(projectCalls(fn)).toBe(1)
    expect(branchCalls(fn)).toBe(2)
    // 同じ窓口の以降の操作（Push の読み直し・確認）は新しい名前を使う
    fn.mockClear()
    expect(await r.getHead('master')).toEqual({ kind: 'ok', commitSha: H0 })
    expect(branchCalls(fn)).toBe(1)
    expect(String(fn.mock.calls[0][0])).toMatch(/branches\/main$/)
    // 次の入口はキャッシュ（新しい名前）で通る
    expect(await remote().getRepoInfo()).toMatchObject({ branch: 'main' })
    expect(projectCalls(fn)).toBe(0)
  })

  it('読み直しても同じ名前で 404 のときは、試し直さず従来どおり失敗（追加の通信は project 1 回だけ）', async () => {
    const env: Env = { defaultBranch: 'main', empty: false, branches: new Set(['main']) }
    const fn = stubFetch(env)
    await remote().getRepoInfo()
    env.branches = new Set() // main が消えた（権限不足など）。デフォルトの名前は変わらない
    fn.mockClear()
    const r = remote()
    await r.getRepoInfo()
    expect(await r.getHead('main')).toEqual({
      kind: 'failed',
      failure: { kind: 'http', httpStatus: 404 },
    })
    expect(projectCalls(fn)).toBe(1)
    expect(branchCalls(fn)).toBe(1)
  })

  it('試し直しも 404 なら、そこで止まる（通信は 1 回の追加だけ）', async () => {
    const env: Env = { defaultBranch: 'master', empty: false, branches: new Set(['master']) }
    const fn = stubFetch(env)
    await remote().getRepoInfo()
    env.defaultBranch = 'main'
    env.branches = new Set() // 新しい名前も読めない
    fn.mockClear()
    const r = remote()
    await r.getRepoInfo()
    expect(await r.getHead('master')).toEqual({
      kind: 'failed',
      failure: { kind: 'http', httpStatus: 404 },
    })
    expect(projectCalls(fn)).toBe(1)
    expect(branchCalls(fn)).toBe(2)
  })

  it('同じ窓口で getRepoInfo を 2 回（読み直し→キャッシュ）呼んでも、getHead の 404 は 1 回目の値を使い、不要な試し直し・別名は生じない', async () => {
    const env: Env = { defaultBranch: 'main', empty: false, branches: new Set() }
    const fn = stubFetch(env)
    const r = remote()
    await r.getRepoInfo() // 読み直し（project 1 回）
    await r.getRepoInfo() // キャッシュに当たる（印が立つ）。通信なし
    expect(projectCalls(fn)).toBe(1)
    fn.mockClear()
    // 同名（main）の 404: this.project（1 回目の新しい値）を使うので再読込せず、試し直さず失敗
    expect(await r.getHead('main')).toEqual({
      kind: 'failed',
      failure: { kind: 'http', httpStatus: 404 },
    })
    expect(projectCalls(fn)).toBe(0)
    expect(branchCalls(fn)).toBe(1)
    // 別名は作られない: 次の getHead も同じ名前で読む
    fn.mockClear()
    await r.getHead('main')
    expect(String(fn.mock.calls[0][0])).toMatch(/branches\/main$/)
    expect(branchCalls(fn)).toBe(1)
  })

  it('キャッシュを使っていない窓口（毎回読み直す経路）は、404 で二重に試し直さない', async () => {
    const env: Env = { defaultBranch: 'main', empty: false, branches: new Set() }
    const fn = stubFetch(env)
    const r = remote()
    await r.getRepoInfo() // 読み直し（キャッシュは使っていない）
    fn.mockClear()
    // 別の名前を渡されて 404。this.project は新しい読み込みで、デフォルトは main だが試し直さない
    expect(await r.getHead('other')).toEqual({
      kind: 'failed',
      failure: { kind: 'http', httpStatus: 404 },
    })
    expect(projectCalls(fn)).toBe(0)
    expect(branchCalls(fn)).toBe(1)
  })

  it('readFileAtHead はキャッシュを使わず読み直す（名前変更の直後でも新名で読め、空に誤表示されない）', async () => {
    const env: Env = { defaultBranch: 'master', empty: false, branches: new Set(['master']) }
    const urls: string[] = []
    const fn = vi.fn(async (url: string) => {
      urls.push(url)
      if (url.includes('/repository/files/')) {
        return url.includes('ref=main') ? new Response('{"a":1}', { status: 200 }) : json(404, {})
      }
      return json(200, { default_branch: env.defaultBranch, empty_repo: env.empty })
    })
    vi.stubGlobal('fetch', fn)
    await remote().getRepoInfo()
    env.defaultBranch = 'main'
    fn.mockClear()
    urls.length = 0
    expect(await remote().readFileAtHead('.agasteer/notes/metadata.json')).toEqual({
      kind: 'ok',
      text: '{"a":1}',
    })
    expect(projectCalls(fn)).toBe(1)
    // 読み直した値でキャッシュが更新され、次の入口は新名
    expect(await remote().getRepoInfo()).toMatchObject({ branch: 'main' })
    expect(projectCalls(fn)).toBe(1)
  })

  it('キャッシュしたブランチが 404 で、実は空だった → 読み直して empty を返す', async () => {
    const env: Env = { defaultBranch: 'main', empty: false, branches: new Set(['main']) }
    const fn = stubFetch(env)
    await remote().getRepoInfo()
    env.empty = true
    env.branches = new Set()
    expect(await remote().getHead('main')).toEqual({ kind: 'empty' })
    expect(projectCalls(fn)).toBe(2)
    // 空に見えたものは覚えない
    await remote().getRepoInfo()
    expect(projectCalls(fn)).toBe(3)
  })

  it('checkConnection は常に通信する（キャッシュがあっても）。成功したらキャッシュを更新する', async () => {
    const env: Env = { defaultBranch: 'main', empty: false, branches: new Set(['main']) }
    const fn = stubFetch(env)
    await remote().getRepoInfo()
    expect(await remote().checkConnection()).toEqual({ kind: 'ok' })
    expect(projectCalls(fn)).toBe(2)
    expect(await remote().checkConnection()).toEqual({ kind: 'ok' })
    expect(projectCalls(fn)).toBe(3)
    // 接続テストで新しく読んだ値が、次の同期で使われる
    env.defaultBranch = 'dev'
    await remote().checkConnection()
    expect(await remote().getRepoInfo()).toMatchObject({ branch: 'dev' })
    expect(projectCalls(fn)).toBe(4)
  })

  it('checkConnection の失敗（401）はキャッシュに関係なく失敗として返る', async () => {
    stubFetch({ defaultBranch: 'main', empty: false, branches: new Set(['main']) })
    await remote().getRepoInfo()
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json(401, { message: '401 Unauthorized' }))
    )
    const r = await remote().checkConnection()
    expect(r).toMatchObject({ kind: 'failed', stage: 'user' })
  })

  it('トークンの生値は、キャッシュキーにも失敗の内容にも出ない', async () => {
    expect(projectCacheKey(PATH, TOKEN)).not.toContain(TOKEN)
    expect(projectCacheKey(PATH, TOKEN)).toContain(PATH)
    stubFetch({ defaultBranch: 'main', empty: false, branches: new Set() })
    await remote().getRepoInfo()
    const failed = await remote().getHead('main')
    expect(JSON.stringify(failed)).not.toContain(TOKEN)
  })
})
