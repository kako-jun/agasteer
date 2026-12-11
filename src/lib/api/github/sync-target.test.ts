import { afterEach, describe, expect, it } from 'vitest'
import { getSyncBranch, setBranchOverrideForTest } from './sync-target'

describe('getSyncBranch（契約テスト用の注入点）', () => {
  afterEach(() => setBranchOverrideForTest(null))

  it('上書きが無ければ既定ブランチをそのまま返す（従来どおり）', () => {
    expect(getSyncBranch('develop')).toBe('develop')
    expect(getSyncBranch('main')).toBe('main')
  })

  it('既定ブランチが無ければ main（従来の `|| main` と同じ）', () => {
    expect(getSyncBranch(undefined)).toBe('main')
    expect(getSyncBranch(null)).toBe('main')
    expect(getSyncBranch('')).toBe('main')
  })

  it('上書きがあればそれを返し、解除すれば元に戻る', () => {
    setBranchOverrideForTest('contract-x')
    expect(getSyncBranch('main')).toBe('contract-x')
    expect(getSyncBranch(undefined)).toBe('contract-x')
    setBranchOverrideForTest(null)
    expect(getSyncBranch('main')).toBe('main')
  })

  it('空文字の上書きは解除と同じ', () => {
    setBranchOverrideForTest('')
    expect(getSyncBranch('trunk')).toBe('trunk')
  })
})
