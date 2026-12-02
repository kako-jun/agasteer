// @vitest-environment jsdom
/**
 * #346: 自動 Push の間隔は設定値から読む。保存した次の判定（1 秒ごと）から再起動なしで反映される。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('svelte', async () => await import('../../../node_modules/svelte/src/index-client.js'))
const { flushSync } = await import('svelte')

const state = vi.hoisted(() => ({
  settings: { value: {} as Record<string, unknown> },
}))

vi.mock('../data/storage', () => ({
  saveLeaves: vi.fn(async () => {}),
  saveNotes: vi.fn(async () => {}),
  saveArchiveLeaves: vi.fn(async () => {}),
  saveArchiveNotes: vi.fn(async () => {}),
}))
vi.mock('../data/offline-storage', () => ({ flushOfflineWrites: vi.fn(async () => {}) }))
vi.mock('./core-state.svelte', () => ({
  leaves: { value: [] },
  notes: { value: [] },
  archiveLeaves: { value: [] },
  archiveNotes: { value: [] },
  settings: state.settings,
}))

const { initAutoPushProgress, initActivityDetection, autoPushProgress, shouldAutoPush } =
  await import('./auto-save.svelte')

let cleanup: () => void

async function start(settings: Record<string, unknown>) {
  state.settings.value = settings
  cleanup = initActivityDetection()
  initAutoPushProgress({ value: true })
  flushSync()
  // 開始時刻の記録（dirty になった瞬間）後の最初の 1 秒判定まで進める
  await vi.advanceTimersByTimeAsync(0)
}

beforeEach(() => {
  vi.useFakeTimers()
  autoPushProgress.value = 0
  shouldAutoPush.value = false
})
afterEach(() => {
  cleanup?.()
  vi.useRealTimers()
})

describe('自動 Push の間隔（#346）', () => {
  it('未設定は今までどおり 42 秒で発火する', async () => {
    await start({})
    await vi.advanceTimersByTimeAsync(41_000)
    expect(shouldAutoPush.value).toBe(false)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(shouldAutoPush.value).toBe(true)
  })

  it('間隔を 15 秒にすると 15 秒で発火し、進捗は 15 秒で 1 になる', async () => {
    await start({ autoPushIntervalSec: 15 })
    await vi.advanceTimersByTimeAsync(7_000)
    expect(autoPushProgress.value).toBeCloseTo(7 / 15, 1)
    expect(shouldAutoPush.value).toBe(false)
    await vi.advanceTimersByTimeAsync(8_000)
    expect(autoPushProgress.value).toBe(1)
    expect(shouldAutoPush.value).toBe(true)
  })

  it('間隔を 10 分にすると 10 分手前までは発火しない', async () => {
    await start({ autoPushIntervalSec: 600 })
    await vi.advanceTimersByTimeAsync(599_000)
    expect(shouldAutoPush.value).toBe(false)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(shouldAutoPush.value).toBe(true)
  })

  it('壊れた設定値（範囲外・文字）は補正されて判定に使われる', async () => {
    await start({ autoPushIntervalSec: 1 })
    await vi.advanceTimersByTimeAsync(14_000)
    expect(shouldAutoPush.value).toBe(false)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(shouldAutoPush.value).toBe(true)
  })

  it('途中で短くすると次の判定ですぐ発火し、長くすると発火が先に延びる', async () => {
    await start({ autoPushIntervalSec: 120 })
    await vi.advanceTimersByTimeAsync(30_000)
    expect(shouldAutoPush.value).toBe(false)
    // 短くする: 経過 30 秒 >= 20 秒 → 次の判定で発火
    state.settings.value = { autoPushIntervalSec: 20 }
    await vi.advanceTimersByTimeAsync(1_000)
    expect(shouldAutoPush.value).toBe(true)
    // 長くする: 進捗は新しい間隔に対する割合に戻る（バーが後ろに下がる）
    shouldAutoPush.value = false
    state.settings.value = { autoPushIntervalSec: 300 }
    await vi.advanceTimersByTimeAsync(1_000)
    expect(shouldAutoPush.value).toBe(false)
    expect(autoPushProgress.value).toBeCloseTo(32 / 300, 1)
  })
})
