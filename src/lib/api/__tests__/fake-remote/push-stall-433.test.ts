// @vitest-environment jsdom
/**
 * Push の詰まり・タイムアウト後の再 Push・並走（#433）。
 *
 * 偽リモートの `stallNext`（応答の詰まり）・`dropResponse('hang')`（応答が来ない）・`refReadLag`（ref の読みの遅れ）で、
 * 実物のストア・Push・競合解決を通す。不変条件の表（docs/development/sync/push-invariants.md）の
 * 「穴」だった行を、1 行 1 テストで固定する。
 *
 * テスト観点:
 * | 表の行 | 場面 | 期待 |
 * |---|---|---|
 * | P1 | ステージ4（tree の読み）で詰まる → 30 秒でタイムアウト | 失敗を 1 回だけ知らせ、ロックを解く。詰まった Push はその場で打ち切られ（以後の通信なし）、飛行中フラグは残らない。診断に段階 4 が残る |
 * | P1 | ステージ4（home の metadata.json の読み）で詰まる。archive も読む構成 | 同上（直列読みなので、home が詰まっている間は archive の読みは始まらない） |
 * | P2 | 詰まった Push のあとで再 Push → 詰まっていた読みが遅れて返る（新 Push の ref 更新より前） | 古い Push は続きを書かない（コミットは新 Push の 1 つだけ、422 なし）。新 Push のトーストは消えず、5 から出直さない |
 * | P3 | 詰まった Push（ref 更新の前）のまま、別の端末が Push → 手元で編集して Push | 別端末の変更が消えない（飛行中フラグの救済で他端末の先端を自分のものと誤認しない） |
 * | P4 | 同時 Push で負けた（422）直後、ref の読みが遅れて古い先端を返す | 負けた親の上に作り直さない（再実行は 1 回）。赤いエラーにならず、両方の変更が残る |
 * | P5 | 同時 Push で負けた再実行 | 1 回の操作のあいだ、トーストは消えず、カウントダウンは増えない（#238） |
 * | P7 | 同時 Push で負けた直後の先端の読み直し（再実行の前の待ち）が無応答 | 1 回ごとに 5 秒で打ち切り、「動いていない」として先へ進む。30 秒のタイムアウトを待たずに再実行が通り、ロックが残らない |
 * | P6 | GitLab: ステージ4の読みで詰まる → タイムアウト → 再 Push | 古い Push は続きを書かない。新 Push は成功 |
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
import { uiRecorder } from './ui-recorder'
import { Device, settle, type World } from './device'
import { FakeRemote } from './fake-remote'
import { createGitLabWire } from './gitlab-wire'

let world: World
const TIMEOUT = 60_000

beforeAll(async () => {
  installFixedRandom()
  const warm = createWorld(installClock())
  await Device.create(warm, 'warm-up', TOKENS.A)
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  uiRecorder.reset()
}, TIMEOUT)

beforeEach(() => {
  installFixedRandom()
  world = createWorld(installClock())
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

/** 端末 A の書き込み（POST / PATCH）の数 */
const writes = (d: Device) => d.calls.filter((c) => c.method !== 'GET').length

/** 偽タイマーのまま、`p` が終わるかタイムアウトの時刻まで進める */
async function timeOut(p: Promise<void>): Promise<void> {
  await vi.advanceTimersByTimeAsync(PUSH_TIMEOUT_MS + 1)
  await pump(p)
}

/** Push の飛行中フラグ（localStorage の設定）。リポごと 1 スロット */
function inFlightOf(d: Device): unknown {
  return d.data.getPushInFlightAt()
}

/**
 * トーストの並びの「1 回の操作」の形を調べる: sticky が出たら、完了トーストまで clear も sticky の出し直しも無く、
 * カウントダウンは増えない（#238。リトライ・救済で内部の段階が巻き戻っても数字を増やさない）
 */
function expectOneContinuousToast(trace: string[]): void {
  const start = trace.indexOf('sticky')
  expect(start, `sticky が出ていない: ${trace.join(' ')}`).toBeGreaterThanOrEqual(0)
  const end = trace.findIndex((t, i) => i > start && t.startsWith('complete'))
  expect(end, `完了トーストが無い: ${trace.join(' ')}`).toBeGreaterThan(start)
  const during = trace.slice(start + 1, end)
  expect(
    during.filter((t) => t === 'clear' || t === 'sticky'),
    trace.join(' ')
  ).toEqual([])
  // 画面のカウントダウンは単調減少ガードで増えない。ここでは「表示を巻き戻す原因（sticky の出し直し）」が無いことを見る
}

describe('#433 ステージ4の詰まりとタイムアウト（P1）', () => {
  it(
    'P1: tree の読みで詰まる → 30 秒でタイムアウト。詰まった Push は打ち切られ、飛行中フラグは残らない',
    async () => {
      seedBase(world)
      const a = await Device.create(world, 'A', TOKENS.A, REPO)
      await a.pull()
      world.clock.advance(60_000)
      a.edit('a', 'a1\nA2\na3\n')
      // ステージ4の tree の読み（Push の getTree）を詰まらせる
      const stall = world.remote.stallNext('getTree')
      fakeTimeoutTimers()
      uiRecorder.resetPushTrace()
      const p = a.pushStart()
      await stall.arrived()
      await timeOut(p)
      restoreTimeoutTimers()
      // 失敗を 1 回だけ知らせる（赤のタイムアウト）
      const trace = uiRecorder.pushTrace()
      expect(trace.filter((t) => t.startsWith('complete'))).toEqual(['complete:error'])
      expect(trace).toContain('countdown:4')
      expect(a.stores.isPushingBackground.value).toBe(false)
      // 詰まった読みは打ち切られている
      expect(a.calls.some((c) => c.fault === 'aborted')).toBe(true)
      // ref の更新の前に止めたので、着地していない。救済の印（飛行中フラグ）を残さない
      expect(inFlightOf(a)).toBeUndefined()
      // あとから詰まりが解けても、古い Push は続きを書かない
      const before = a.calls.length
      stall.releaseAll()
      await settle(30)
      expect(a.calls.length).toBe(before)
      expect(writes(a)).toBe(0)
    },
    TIMEOUT
  )

  it(
    'P1: home の metadata.json の読みで詰まる → archive の読みは始まらず（直列）、打ち切られ、再 Push は通る',
    async () => {
      seedBase(world)
      const a = await Device.create(world, 'A', TOKENS.A, REPO)
      await a.pull()
      world.clock.advance(60_000)
      await a.archiveLeaf('c')
      await a.push()
      expect(a.state().isDirty).toBe(false)
      world.clock.advance(60_000)
      a.edit('a', 'a1\nA2\na3\n')
      // home の blob 読み（直列の 1 件目）を止める。止まっている間、archive の読みは始まらない
      const unhandled: unknown[] = []
      const onUnhandled = (e: unknown) => unhandled.push(e)
      process.on('unhandledRejection', onUnhandled)
      const stall = world.remote.stallNext('getBlob', 1)
      const blobGets = () => a.calls.filter((c) => /\/git\/blobs\/[0-9a-f]+$/.test(c.url)).length
      const blobsBefore = blobGets()
      const writesBefore = writes(a)
      fakeTimeoutTimers()
      uiRecorder.resetPushTrace()
      const p = a.pushStart()
      await stall.arrived(1)
      await settle(30)
      // home が無応答のあいだ、archive の blob 読みは出ていない（並列の同時詰まりが無い）
      expect(blobGets() - blobsBefore).toBe(1)
      await timeOut(p)
      restoreTimeoutTimers()
      expect(uiRecorder.pushTrace().filter((t) => t.startsWith('complete'))).toEqual([
        'complete:error',
      ])
      expect(a.calls.some((c) => c.fault === 'aborted')).toBe(true)
      expect(inFlightOf(a)).toBeUndefined()
      stall.releaseAll()
      await settle(30)
      expect(writes(a)).toBe(writesBefore)
      // 再 Push は通る
      await a.push()
      expect(a.state().isDirty).toBe(false)
      expect(world.remote.fileText('.agasteer/notes/Work/a.md')).toBe('a1\nA2\na3\n')
      process.off('unhandledRejection', onUnhandled)
      expect(unhandled).toEqual([])
    },
    TIMEOUT
  )
})

describe('#433 詰まった Push と再 Push の並走（P2）', () => {
  it(
    'P2: 詰まっていた読みが、再 Push の ref 更新より前に返る → 古い Push は書かない。新 Push のトーストは 1 本',
    async () => {
      seedBase(world)
      const a = await Device.create(world, 'A', TOKENS.A, REPO)
      await a.pull()
      world.clock.advance(60_000)
      a.edit('a', 'a1\nA2\na3\n')
      const stall = world.remote.stallNext('getTree')
      fakeTimeoutTimers()
      const first = a.pushStart()
      await stall.arrived()
      await timeOut(first)
      restoreTimeoutTimers()
      // 利用者がもう一度 Push を押す（その間に少し書き足す）
      world.clock.advance(5_000)
      a.edit('a', 'a1\nA2\nA3\n')
      // 新 Push の ref 更新を止め、その間に古い Push の詰まりを解く
      const refGate = world.remote.stallNext('updateRef')
      uiRecorder.resetPushTrace()
      const second = a.pushStart()
      await refGate.arrived()
      stall.releaseAll()
      await settle(40)
      refGate.releaseAll()
      await second
      await settle()
      const commitsAfterSeed = world.remote.history().length - 1
      // コミットは新 Push の 1 つだけ（古い Push は続きを書かない）。422 も無い
      expect(commitsAfterSeed).toBe(1)
      expect(a.calls.filter((c) => c.status === 422)).toEqual([])
      expect(world.remote.fileText('.agasteer/notes/Work/a.md')).toBe('a1\nA2\nA3\n')
      expect(a.state().lastKnownCommitSha).toBe(world.remote.headOf())
      expect(a.state().isDirty).toBe(false)
      expectOneContinuousToast(uiRecorder.pushTrace())
    },
    TIMEOUT
  )
})

describe('#433 タイムアウト後の救済の誤認（P3）', () => {
  it(
    'P3: ref 更新の前に詰まった Push のあと、別の端末が Push → 手元の Push で別端末の変更が消えない',
    async () => {
      seedBase(world)
      const a = await Device.create(world, 'A', TOKENS.A, REPO)
      const b = await Device.create(world, 'B', TOKENS.B, REPO)
      await a.pull()
      await b.pull()
      world.clock.advance(60_000)
      a.edit('a', 'a1\nA2\na3\n')
      // A の tree の読みが詰まる（電波の悪い場所。このテストの間、応答は返らない）
      const stall = world.remote.stallNext('getTree')
      fakeTimeoutTimers()
      const hung = a.pushStart()
      await stall.arrived()
      await timeOut(hung)
      restoreTimeoutTimers()
      // 別の端末 B が b を編集して Push（A の Push は着地していない）
      world.clock.advance(60_000)
      b.edit('b', 'b1\nFROM-B\nb3\n')
      await b.push()
      expect(world.remote.fileText('.agasteer/notes/Work/b.md')).toBe('b1\nFROM-B\nb3\n')
      // A がもう一度 Push する（別ファイルなので自動マージで両方残るべき）
      world.clock.advance(60_000)
      await a.push()
      expect(world.remote.fileText('.agasteer/notes/Work/b.md')).toBe('b1\nFROM-B\nb3\n')
      expect(world.remote.fileText('.agasteer/notes/Work/a.md')).toBe('a1\nA2\na3\n')
    },
    TIMEOUT
  )
})

describe('#433 同時 Push で負けた再実行（P4・P5）', () => {
  it(
    'P4/P5: 負けた直後に ref の読みが遅れても、同じ親で作り直さない。赤いエラーにならず、トーストは 1 本',
    async () => {
      seedBase(world)
      const a = await Device.create(world, 'A', TOKENS.A, REPO, false)
      const b = await Device.create(world, 'B', TOKENS.B, REPO, false)
      await a.pull()
      await b.pull()
      world.clock.advance(60_000)
      a.edit('a', 'a1\nA2\na3\n')
      b.edit('b', 'b1\nFROM-B\nb3\n')
      // A の ref 更新を止めている間に B が着地する。B の着地のあとの ref の読みは 4 回、古い値を返す（#316）。
      // 1 回は B 自身の着地の照合（診断）が使うので、A の再実行が古い値を 3 回読む
      const gate = world.remote.stallNext('updateRef')
      const pa = a.pushStart()
      await gate.arrived()
      world.remote.refReadLag(4)
      await b.push()
      uiRecorder.resetPushTrace()
      a.enter()
      gate.releaseAll()
      await pa
      await settle()
      const trace = uiRecorder.pushTrace()
      expect(trace.filter((t) => t.startsWith('complete'))).toEqual(['complete:success'])
      // 422 は 1 回だけ（負けた親の上に作り直さない）
      expect(a.calls.filter((c) => c.status === 422)).toHaveLength(1)
      expect(world.remote.fileText('.agasteer/notes/Work/a.md')).toBe('a1\nA2\na3\n')
      expect(world.remote.fileText('.agasteer/notes/Work/b.md')).toBe('b1\nFROM-B\nb3\n')
      expect(a.state().isDirty).toBe(false)
    },
    TIMEOUT
  )

  it(
    'P5: 同時 Push で負けた再実行のあいだ、トーストは消えず、sticky を出し直さない',
    async () => {
      seedBase(world)
      const a = await Device.create(world, 'A', TOKENS.A, REPO, false)
      const b = await Device.create(world, 'B', TOKENS.B, REPO, false)
      await a.pull()
      await b.pull()
      world.clock.advance(60_000)
      a.edit('a', 'a1\nA2\na3\n')
      b.edit('b', 'b1\nFROM-B\nb3\n')
      const gate = world.remote.stallNext('updateRef')
      const pa = a.pushStart()
      await gate.arrived()
      await b.push()
      uiRecorder.resetPushTrace()
      a.enter()
      gate.releaseAll()
      await pa
      await settle()
      // A の Push の開始（sticky）はリセット前に出ているので、ここでは再実行で sticky / clear が無いことを見る
      const trace = uiRecorder.pushTrace()
      expect(
        trace.filter((t) => t === 'clear' || t === 'sticky'),
        trace.join(' ')
      ).toEqual([])
      expect(trace.filter((t) => t.startsWith('complete'))).toEqual(['complete:success'])
      expect(world.remote.fileText('.agasteer/notes/Work/a.md')).toBe('a1\nA2\na3\n')
      expect(world.remote.fileText('.agasteer/notes/Work/b.md')).toBe('b1\nFROM-B\nb3\n')
    },
    TIMEOUT
  )
})

describe('#433 先端の読み直しの詰まり（P7）', () => {
  it(
    'P7: 負けた直後の先端の読み直しが無応答でも、1 回 5 秒で打ち切って再実行が通る（30 秒のタイムアウトを待たない）',
    async () => {
      seedBase(world)
      const a = await Device.create(world, 'A', TOKENS.A, REPO, false)
      const b = await Device.create(world, 'B', TOKENS.B, REPO, false)
      await a.pull()
      await b.pull()
      world.clock.advance(60_000)
      a.edit('a', 'a1\nA2\na3\n')
      b.edit('b', 'b1\nFROM-B\nb3\n')
      const gate = world.remote.stallNext('updateRef')
      const pa = a.pushStart()
      await gate.arrived()
      await b.push()
      uiRecorder.resetPushTrace()
      a.enter()
      // A が負けた直後の先端の読み（再実行の前の待ち）を無応答にする
      const headStall = world.remote.stallNext('getRef')
      fakeTimeoutTimers()
      gate.releaseAll()
      await headStall.arrived()
      // 30 秒のタイムアウトより前（1 回の上限の 5 秒を少し超えるだけ）に、読みは打ち切られて再実行が進む
      await vi.advanceTimersByTimeAsync(6_000)
      await pump(pa)
      restoreTimeoutTimers()
      const trace = uiRecorder.pushTrace()
      expect(trace.filter((t) => t.startsWith('complete'))).toEqual(['complete:success'])
      expect(a.calls.some((c) => c.fault === 'aborted')).toBe(true)
      expect(a.stores.isPushingBackground.value).toBe(false)
      expect(world.remote.fileText('.agasteer/notes/Work/a.md')).toBe('a1\nA2\na3\n')
      expect(world.remote.fileText('.agasteer/notes/Work/b.md')).toBe('b1\nFROM-B\nb3\n')
      headStall.releaseAll()
    },
    TIMEOUT
  )
})

describe('#433 GitLab の詰まり（P6）', () => {
  it(
    'P6: GitLab のステージ4の読みで詰まる → タイムアウト → 再 Push。古い Push は続きを書かない',
    async () => {
      const remote = new FakeRemote({ now: () => world.clock.now(), tokens: Object.values(TOKENS) })
      const wire = createGitLabWire({
        remote,
        project: 'group/repo',
        deviceByToken: { [TOKENS.A]: 'A' },
      } as Parameters<typeof createGitLabWire>[0])
      vi.stubGlobal('fetch', wire.fetch)
      const gl: World = { remote, wire, repo: 'group/repo', clock: world.clock }
      remote.seed([appFiles(BASE_NOTES, BASE_LEAVES, 1)], 'seed: base')
      const a = await Device.create(gl, 'A', TOKENS.A, 'https://gitlab.com/group/repo')
      await a.pull()
      world.clock.advance(60_000)
      a.edit('a', 'a1\nA2\na3\n')
      const stall = remote.stallNext('getTree')
      fakeTimeoutTimers()
      const first = a.pushStart()
      await stall.arrived()
      await timeOut(first)
      restoreTimeoutTimers()
      expect(inFlightOf(a)).toBeUndefined()
      world.clock.advance(5_000)
      a.edit('a', 'a1\nA2\nA3\n')
      await a.push()
      stall.releaseAll()
      await settle(40)
      expect(remote.history().length - 1).toBe(1)
      expect(remote.fileText('.agasteer/notes/Work/a.md')).toBe('a1\nA2\nA3\n')
      expect(a.state().isDirty).toBe(false)
    },
    TIMEOUT
  )
})
