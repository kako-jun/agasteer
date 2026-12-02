// @vitest-environment jsdom
/**
 * #321: キャッシュの状態は独立した2つの真偽値。記録が無いのは「Pull がまだ無い・欠けていない」。
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { getPersistedCacheState, setPersistedCacheBroken, setPersistedPulledOnce } from './storage'

const state = (pulledOnce: boolean, cacheBroken: boolean) => ({ pulledOnce, cacheBroken })

describe('pulledOnce / cacheBroken の記録', () => {
  beforeEach(() => localStorage.clear())

  it('更新前から使っているリポ（他の状態だけがある）は、どちらも false', () => {
    localStorage.setItem(
      'agasteer',
      JSON.stringify({
        settings: {},
        byRepo: { 'o/r': { isDirty: true, lastKnownCommitSha: 'x' } },
      })
    )
    expect(getPersistedCacheState('o/r')).toEqual(state(false, false))
  })

  it('2つは独立に保存でき、他のリポに影響しない', () => {
    setPersistedCacheBroken('o/r', true)
    expect(getPersistedCacheState('o/r')).toEqual(state(false, true))
    setPersistedPulledOnce('o/r')
    expect(getPersistedCacheState('o/r')).toEqual(state(true, true))
    setPersistedCacheBroken('o/r', false)
    expect(getPersistedCacheState('o/r')).toEqual(state(true, false))
    expect(getPersistedCacheState('o/other')).toEqual(state(false, false))
  })
})

describe('pulledOnce の世代（#332 D）', () => {
  beforeEach(() => localStorage.clear())

  it('旧版の記録（世代なしの pulledOnce）は、そろったことがあるとみなさない（アーカイブのキャッシュが古いことがある）', () => {
    localStorage.setItem(
      'agasteer',
      JSON.stringify({ settings: {}, byRepo: { 'o/r': { isDirty: false, pulledOnce: true } } })
    )
    expect(getPersistedCacheState('o/r')).toEqual(state(false, false))
    // Pull の成功で、現行の世代の記録ができる
    setPersistedPulledOnce('o/r')
    expect(getPersistedCacheState('o/r')).toEqual(state(true, false))
  })
})

describe('旧キャッシュの端末の起動判定（#332 D）', () => {
  beforeEach(() => localStorage.clear())

  it('旧版の記録しかない clean なキャッシュは、同期済みでも起動時の Pull を省かない（full Pull になる）', async () => {
    const { shouldUseStartupCache } = await import('../startup-cache')
    localStorage.setItem(
      'agasteer',
      JSON.stringify({ settings: {}, byRepo: { 'o/r': { isDirty: false, pulledOnce: true } } })
    )
    const decide = () =>
      shouldUseStartupCache({
        lastKnownCommitSha: 'same-sha',
        staleResult: { status: 'up_to_date' },
        cache: {
          wasDirty: false,
          ...getPersistedCacheState('o/r'),
          notes: [],
          leaves: [],
          metadata: { version: 1, notes: {}, leaves: {}, pushCount: 1 },
          lastPulledPushCount: 1,
        },
      } as never)
    expect(decide()).toBe(false)
    // 更新後の Pull が成功すれば、次の起動からは省ける
    setPersistedPulledOnce('o/r')
    expect(decide()).toBe(true)
  })
})
