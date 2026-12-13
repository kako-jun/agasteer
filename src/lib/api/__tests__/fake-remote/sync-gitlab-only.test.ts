// @vitest-environment jsdom
/**
 * 2 端末の通しシナリオのうち、GitHub のゴールデンと比べられないものの GitLab 版（#384）。
 *
 * `sync-golden-gitlab.test.ts` は GitHub のゴールデンと利用者に見える結果を比べるが、ref の更新（`updateRef`）で
 * 止める・落とすシナリオ（T29・T31 系・T34 系・T35）と、GitHub の操作名でレート制限を差し込むもの（T41-stale・
 * T41-push）は、通信の形が違うので外している。ここでは GitLab の着地の操作（`commitActions`＝`POST
 * /repository/commits`）に同じ故障を差し込み、GitLab の期待値で確かめる（どれも GitHub のゴールデンと同じ
 * 「利用者に見える筋」になること: 編集が消えない・兄弟コミットを作らない・ダイアログを出さずに救済する）。
 * あわせて、GitLab だけの失敗（権限不足・保護ブランチ・名前の重なり）が Push のトーストまで届く文言も確かめる。
 */
import 'fake-indexeddb/auto'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

vi.hoisted(() => {
  ;(window as unknown as { matchMedia: unknown }).matchMedia = (q: string) => ({
    matches: false,
    media: q,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
  })
})
vi.mock('../../../../main', () => ({ waitForSwCheck: Promise.resolve() }))
vi.mock('../../../ui', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  const { uiOverrides } = await import('./ui-recorder')
  return { ...actual, ...uiOverrides() }
})
vi.mock('../../../i18n', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  const { keyEchoI18n } = await import('./ui-recorder')
  return { ...actual, _: keyEchoI18n() }
})

import { PUSH_TIMEOUT_MS } from '../../../sync/constants'
import { FakeRemote } from './fake-remote'
import { createGitLabWire } from './gitlab-wire'
import {
  BASE_LEAVES,
  BASE_NOTES,
  REPO,
  TOKENS,
  appFiles,
  createWorld,
  fakeTimeoutTimers,
  installClock,
  installFixedRandom,
  pump,
  restoreTimeoutTimers,
  seedBase,
} from './scenario-kit'
import { uiRecorder, type UiEvent } from './ui-recorder'
import { Device, settle, type World } from './device'

const GITLAB_URL = `https://gitlab.com/${REPO}`
const TIMEOUT_MS = 60_000
const SCOPE = 'insufficient_granular_scope'

function createGitLabWorld(clock: World['clock']): World {
  const remote = new FakeRemote({ now: () => clock.now(), tokens: Object.values(TOKENS) })
  const wire = createGitLabWire({
    remote,
    project: REPO,
    deviceByToken: { [TOKENS.A]: 'A', [TOKENS.B]: 'B', [TOKENS.C]: 'C' },
  })
  vi.stubGlobal('fetch', wire.fetch)
  uiRecorder.reset()
  return { remote, wire, repo: REPO, clock }
}

let world: World

beforeAll(async () => {
  installFixedRandom()
  const warm = createWorld(installClock())
  await Device.create(warm, 'warm-up', TOKENS.A)
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  uiRecorder.reset()
}, TIMEOUT_MS)

beforeEach(() => {
  installFixedRandom()
  world = createGitLabWorld(installClock())
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const text = (path: string) => world.remote.fileText(`.agasteer/notes/${path}`)
/** 着地の操作（POST /repository/commits）の呼び出し */
const commitCalls = () =>
  world.wire.calls.filter((c) => c.method === 'POST' && c.url.endsWith('/repository/commits'))
const arrivalOrder = () => commitCalls().map((c) => c.device)
/** エラーのトーストの文面（途中経過のトーストは除く） */
const toasts = (events: UiEvent[]) =>
  events
    .filter((e) => e.kind === 'toast' && e.variant === 'error')
    .map((e) => (e as { message: string }).message)
const dialogs = (events: UiEvent[]) => events.filter((e) => e.kind === 'dialog')

/** 着地の送信が出るまで、偽タイマーを回す（応答が返らない送信を作るとき） */
async function untilCommitSent() {
  for (let i = 0; i < 20000 && commitCalls().length === 0; i++) {
    await vi.advanceTimersByTimeAsync(0)
    await settle(1)
  }
  expect(commitCalls().length).toBeGreaterThan(0)
}

async function onePulled(name: 'A' | 'B', persistSettings = true) {
  const d = await Device.create(world, name, TOKENS[name], GITLAB_URL, persistSettings)
  await d.pull()
  return d
}

describe('同時 Push・応答の消失・orphan（GitLab の着地の操作で）', () => {
  it(
    '同時 Push: 先着が着地し、後着は raced → 取り込み直して再 Push。両方の編集が残る',
    async () => {
      seedBase(world)
      const a = await onePulled('A', false)
      const b = await onePulled('B', false)
      const base = world.remote.headOf()!
      world.clock.advance(60_000)
      a.edit('a', 'a1\nFROM-A\na3\n')
      b.edit('b', 'b1\nFROM-B\nb3\n')
      const gate = world.remote.hold('commitActions')
      const pa = a.pushStart()
      await gate.arrived(1)
      const pb = b.pushStart()
      await gate.arrived(2)
      expect(arrivalOrder()).toEqual(['A', 'B'])
      gate.releaseNext()
      await settle()
      const aCommit = world.remote.headOf()!
      expect(world.remote.getCommit(aCommit).parents).toEqual([base])
      gate.releaseNext()
      gate.releaseAll()
      await Promise.all([pa, pb])
      await settle()
      // 後着の B は H0（base）から送って拒否され、取り込み直して A のコミットの上に再 Push した
      const head = world.remote.headOf()!
      expect(world.remote.history()).toContain(aCommit)
      expect(world.remote.getCommit(head).parents).toEqual([aCommit])
      expect(text('Work/a.md')).toBe('a1\nFROM-A\na3\n')
      expect(text('Work/b.md')).toBe('b1\nFROM-B\nb3\n')
      expect(b.state().lastKnownCommitSha).toBe(head)
      expect(b.state().isDirty).toBe(false)
      // 先着だった A は次の Push でリモートを取り込む（自分の編集も B の編集も残る）
      await a.push()
      expect(a.state().leaves['Work/a'].content).toBe('a1\nFROM-A\na3\n')
      expect(a.state().leaves['Work/b'].content).toBe('b1\nFROM-B\nb3\n')
      expect(dialogs(uiRecorder.drain())).toEqual([])
    },
    TIMEOUT_MS
  )

  it(
    '着地の応答が返らない（実は成功）→ 30 秒でタイムアウト → 次の Push で救済。ダイアログなし・兄弟コミットなし',
    async () => {
      seedBase(world)
      const a = await onePulled('A')
      fakeTimeoutTimers()
      world.clock.advance(60_000)
      const base = world.remote.headOf()!
      a.edit('a', 'a1\nA2\na3\n')
      world.remote.dropResponse('commitActions')
      const hung = a.pushStart()
      await untilCommitSent()
      await vi.advanceTimersByTimeAsync(PUSH_TIMEOUT_MS + 1)
      await pump(hung)
      restoreTimeoutTimers()
      // リモートは進んでいる（送信は成功していた）が、A はそれを知らない
      const orphanHead = world.remote.headOf()!
      expect(orphanHead).not.toBe(base)
      expect(text('Work/a.md')).toBe('a1\nA2\na3\n')
      expect(a.state().lastKnownCommitSha).toBe(base)
      const historyLength = world.remote.history().length
      uiRecorder.drain()

      await a.push()
      expect(uiRecorder.pending()).toEqual({ choices: 0, confirms: 0 })
      expect(dialogs(uiRecorder.drain())).toEqual([])
      expect(a.state().lastKnownCommitSha).toBe(orphanHead)
      expect(a.state().isDirty).toBe(false)
      // 2 回目の Push は新しいコミットを作らない（兄弟コミットなし）
      expect(world.remote.headOf()).toBe(orphanHead)
      expect(world.remote.history()).toHaveLength(historyLength)
    },
    TIMEOUT_MS
  )

  it(
    '着地が止まったままタイムアウト → その間に他端末が着地 → 止まっていた送信は拒否（実は失敗）→ 次の Push で自動マージ',
    async () => {
      seedBase(world)
      const b = await onePulled('B')
      const base = world.remote.headOf()!
      world.clock.advance(60_000)
      b.edit('b', 'b1\nFROM-B\nb3\n')
      const gate = world.remote.hold('commitActions')
      fakeTimeoutTimers()
      const hung = b.pushStart()
      await gate.arrived(1)
      await vi.advanceTimersByTimeAsync(PUSH_TIMEOUT_MS + 1)
      await pump(hung)
      restoreTimeoutTimers()
      // その間に別の端末が先に着地する（metadata.json も変わる）
      const otherLeaves = BASE_LEAVES.map((l) =>
        l.title === 'a' ? { ...l, content: 'a1\nFROM-A\na3\n' } : l
      )
      const [aCommit] = world.remote.seed([appFiles(BASE_NOTES, otherLeaves, 2)], 'other device')
      expect(world.remote.getCommit(aCommit).parents).toEqual([base])
      gate.releaseAll()
      await settle()
      // 止まっていた送信は、照合値（last_commit_id）が古いので拒否される。基準は動かさない
      expect(world.remote.headOf()).toBe(aCommit)
      expect(b.state().lastKnownCommitSha).toBe(base)
      expect(b.state().isDirty).toBe(true)
      uiRecorder.drain()

      await b.push()
      expect(dialogs(uiRecorder.drain())).toEqual([])
      expect(world.remote.history()).toContain(aCommit)
      expect(text('Work/a.md')).toBe('a1\nFROM-A\na3\n')
      expect(text('Work/b.md')).toBe('b1\nFROM-B\nb3\n')
      expect(b.state().lastKnownCommitSha).toBe(world.remote.headOf())
    },
    TIMEOUT_MS
  )

  it(
    'orphan が残ったまま次の自動 Push: 兄弟コミットを作らず、orphan の上に積む',
    async () => {
      seedBase(world)
      const a = await onePulled('A')
      fakeTimeoutTimers()
      world.clock.advance(60_000)
      a.edit('a', 'a1\nA2\na3\n')
      world.remote.dropResponse('commitActions')
      const hung = a.pushStart()
      await untilCommitSent()
      await vi.advanceTimersByTimeAsync(PUSH_TIMEOUT_MS + 1)
      await pump(hung)
      restoreTimeoutTimers()
      const orphan = world.remote.headOf()!
      a.edit('a', 'a1\nA2\nA3\n')
      uiRecorder.drain()

      await a.push({ unattended: true })
      expect(world.remote.getCommit(world.remote.headOf()!).parents).toEqual([orphan])
      expect(dialogs(uiRecorder.drain())).toEqual([])
      expect(a.state().lastKnownCommitSha).toBe(world.remote.headOf())
      expect(text('Work/a.md')).toBe('a1\nA2\nA3\n')
    },
    TIMEOUT_MS
  )
})

describe('レート制限（GitLab は 429 と Retry-After）', () => {
  it(
    'stale 判定のブランチの読みが 429: 理由つきで中止し dirty のまま。解除後の Push は通る',
    async () => {
      seedBase(world)
      const a = await onePulled('A')
      world.clock.advance(60_000)
      a.edit('a', 'a1\nA2\na3\n')
      uiRecorder.drain()
      world.remote.rateLimit('getRef', 1)
      await a.push()
      expect(toasts(uiRecorder.drain())).toEqual(['github.rateLimited {"minutes":1} (E-1003/429)'])
      expect(commitCalls()).toEqual([])
      expect(a.state().isDirty).toBe(true)
      await a.push()
      expect(text('Work/a.md')).toBe('a1\nA2\na3\n')
      expect(a.state().isDirty).toBe(false)
    },
    TIMEOUT_MS
  )

  it(
    '着地の送信が 429: 失敗を知らせ（E-1013/429）リモートは不変・dirty のまま。解除後の Push は通る',
    async () => {
      seedBase(world)
      const a = await onePulled('A')
      const head = world.remote.headOf()
      world.clock.advance(60_000)
      a.edit('a', 'a1\nA2\na3\n')
      uiRecorder.drain()
      world.remote.rateLimit('commitActions', 1)
      await a.push()
      expect(toasts(uiRecorder.drain())).toEqual(['github.rateLimited {"minutes":1} (E-1013/429)'])
      expect(world.remote.headOf()).toBe(head)
      expect(a.state().isDirty).toBe(true)
      await a.push()
      expect(text('Work/a.md')).toBe('a1\nA2\na3\n')
      expect(a.state().isDirty).toBe(false)
    },
    TIMEOUT_MS
  )
})

describe('GitLab だけの失敗がトーストまで届く', () => {
  it(
    'stale 判定のプロジェクトの読みが権限不足の 403: Push を中止し、トーストは scopeMissing（E-1002/403）',
    async () => {
      seedBase(world)
      const a = await onePulled('A')
      const head = world.remote.headOf()
      world.clock.advance(60_000)
      a.edit('a', 'a1\nA2\na3\n')
      uiRecorder.drain()
      world.remote.failNext('getRepo', 403, SCOPE)
      await a.push()
      expect(toasts(uiRecorder.drain())).toEqual(['settings.gitlab.scopeMissing (E-1002/403)'])
      expect(world.remote.headOf()).toBe(head)
      expect(commitCalls()).toEqual([])
      expect(a.state().isDirty).toBe(true)
    },
    TIMEOUT_MS
  )

  it(
    '保護ブランチで拒否: トーストは protectedBranch（E-1016/403）',
    async () => {
      seedBase(world)
      const a = await onePulled('A')
      world.clock.advance(60_000)
      a.edit('a', 'a1\nA2\na3\n')
      uiRecorder.drain()
      world.remote.failNext('commitActions', 403, 'You are not allowed to push into this branch')
      await a.push()
      expect(toasts(uiRecorder.drain())).toEqual(['github.protectedBranch (E-1016/403)'])
      expect(a.state().isDirty).toBe(true)
    },
    TIMEOUT_MS
  )

  it(
    '名前の置き換えで同じパスが 2 つ: 送らずに止め、トーストは duplicatePath（E-1017、HTTP ステータスなし）',
    async () => {
      seedBase(world)
      const a = await onePulled('A')
      world.clock.advance(60_000)
      a.addLeaf('Work', 'x/y', 'one\n', 'leaf-dup-1')
      a.addLeaf('Work', 'x:y', 'two\n', 'leaf-dup-2')
      const head = world.remote.headOf()
      uiRecorder.drain()
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      await a.push()
      warn.mockRestore()
      expect(toasts(uiRecorder.drain())).toEqual(['github.duplicatePath (E-1017)'])
      expect(world.remote.headOf()).toBe(head)
      expect(commitCalls()).toEqual([])
    },
    TIMEOUT_MS
  )
})
