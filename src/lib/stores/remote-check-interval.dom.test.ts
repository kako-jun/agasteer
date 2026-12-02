// @vitest-environment jsdom
/**
 * #346: リモート確認の間隔は設定値から読む。保存した次の判定（1 秒ごと）から再起動なしで反映される。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const stores = vi.hoisted(() => {
  const createStore = <T>(value: T): { value: T } => ({ value })
  return {
    settings: createStore<Record<string, unknown>>({}),
    isPulling: createStore(false),
    isPushing: createStore(false),
    isPushingBackground: createStore(false),
    isStale: createStore(false),
    isDirty: createStore(false),
    lastStaleCheckTime: createStore(0),
    lastKnownCommitSha: createStore<string | null>('local-sha'),
    githubConfigured: createStore(true),
  }
})
const mocks = vi.hoisted(() => ({
  checkStaleStatus: vi.fn(async () => ({ status: 'up_to_date' })),
}))

vi.mock('./stores.svelte', () => stores)
vi.mock('../api/sync', () => ({ checkStaleStatus: mocks.checkStaleStatus }))
vi.mock('../data/storage', () => ({
  getPushInFlightAt: vi.fn(() => undefined),
  setPushInFlightAt: vi.fn(),
}))

const { startStaleChecker, stopStaleChecker, staleCheckProgress } =
  await import('./stale-checker.svelte')

beforeEach(() => {
  vi.useFakeTimers()
  vi.clearAllMocks()
  Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true })
  stores.lastStaleCheckTime.value = Date.now()
  stores.settings.value = {}
  startStaleChecker()
})
afterEach(() => {
  stopStaleChecker()
  vi.useRealTimers()
})

describe('リモート確認の間隔（#346）', () => {
  it('未設定は今までどおり 5 分で確認する', async () => {
    await vi.advanceTimersByTimeAsync(299_000)
    expect(mocks.checkStaleStatus).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(mocks.checkStaleStatus).toHaveBeenCalledTimes(1)
  })

  it('1 分にすると 1 分で確認し、進捗は間隔に対する割合になる', async () => {
    stores.settings.value = { remoteCheckIntervalMin: 1 }
    await vi.advanceTimersByTimeAsync(30_000)
    expect(staleCheckProgress.value).toBeCloseTo(0.5, 1)
    expect(mocks.checkStaleStatus).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(30_000)
    expect(mocks.checkStaleStatus).toHaveBeenCalledTimes(1)
  })

  it('60 分にすると 59 分までは確認しない', async () => {
    stores.settings.value = { remoteCheckIntervalMin: 60 }
    await vi.advanceTimersByTimeAsync(59 * 60_000)
    expect(mocks.checkStaleStatus).not.toHaveBeenCalled()
  })

  it('壊れた値（0・文字）は補正される（0 は 1 分、文字は 5 分）', async () => {
    stores.settings.value = { remoteCheckIntervalMin: 0 }
    await vi.advanceTimersByTimeAsync(60_000)
    expect(mocks.checkStaleStatus).toHaveBeenCalledTimes(1)
    stores.settings.value = { remoteCheckIntervalMin: 'abc' }
    stores.lastStaleCheckTime.value = Date.now()
    await vi.advanceTimersByTimeAsync(299_000)
    expect(mocks.checkStaleStatus).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(mocks.checkStaleStatus).toHaveBeenCalledTimes(2)
  })

  it('途中で短くすると次の判定ですぐ確認し、自動 Push の間隔には影響しない', async () => {
    stores.settings.value = { remoteCheckIntervalMin: 30, autoPushIntervalSec: 600 }
    await vi.advanceTimersByTimeAsync(120_000)
    expect(mocks.checkStaleStatus).not.toHaveBeenCalled()
    stores.settings.value = { remoteCheckIntervalMin: 2, autoPushIntervalSec: 600 }
    await vi.advanceTimersByTimeAsync(1_000)
    expect(mocks.checkStaleStatus).toHaveBeenCalledTimes(1)
  })
})
