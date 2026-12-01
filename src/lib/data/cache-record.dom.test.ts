// @vitest-environment jsdom
/**
 * #321: キャッシュがそろっているかの記録は3値。「記録が無い」を「そろっている」と読まないこと。
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { getPersistedCacheIncomplete, setPersistedCacheIncomplete } from './storage'

describe('cacheIncomplete の記録', () => {
  beforeEach(() => localStorage.clear())

  it('更新前から使っているリポ（他の状態だけがある）は、記録なし', () => {
    localStorage.setItem(
      'agasteer',
      JSON.stringify({
        settings: {},
        byRepo: { 'o/r': { isDirty: true, lastKnownCommitSha: 'x' } },
      })
    )
    expect(getPersistedCacheIncomplete('o/r')).toBeUndefined()
  })

  it('true / false を保存でき、記録なしに戻せる。他のリポに影響しない', () => {
    for (const value of [true, false, undefined]) {
      setPersistedCacheIncomplete('o/r', value)
      expect(getPersistedCacheIncomplete('o/r')).toBe(value)
    }
    expect(getPersistedCacheIncomplete('o/other')).toBeUndefined()
  })
})
