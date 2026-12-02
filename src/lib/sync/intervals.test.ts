import { describe, expect, it } from 'vitest'
import {
  normalizeAutoPushIntervalSec,
  normalizeRemoteCheckIntervalMin,
  autoPushIntervalMs,
  remoteCheckIntervalMs,
} from './intervals'

describe('normalizeAutoPushIntervalSec（15〜600、既定 42）', () => {
  it.each([
    [15, 15],
    [14, 15],
    [0, 15],
    [-5, 15],
    [600, 600],
    [601, 600],
    [1e12, 600],
    [Infinity, 600],
    [-Infinity, 15],
    [42, 42],
    [20.4, 20],
    [20.6, 21],
    ['30', 30],
    [' 30 ', 30],
    ['10', 15],
    ['', 42],
    ['   ', 42],
    ['abc', 42],
    [NaN, 42],
    [null, 42],
    [undefined, 42],
    [true, 42],
    [{}, 42],
  ])('%j -> %j', (input, expected) => {
    expect(normalizeAutoPushIntervalSec(input)).toBe(expected)
  })
})

describe('normalizeRemoteCheckIntervalMin（1〜60、既定 5）', () => {
  it.each([
    [1, 1],
    [0, 1],
    [-3, 1],
    [60, 60],
    [61, 60],
    [1e9, 60],
    [5, 5],
    [2.5, 3],
    ['15', 15],
    ['', 5],
    ['x', 5],
    [NaN, 5],
    [null, 5],
    [undefined, 5],
  ])('%j -> %j', (input, expected) => {
    expect(normalizeRemoteCheckIntervalMin(input)).toBe(expected)
  })
})

describe('設定値からミリ秒（2 つのキーは独立）', () => {
  it('未設定は今までの値（42 秒・5 分）', () => {
    expect(autoPushIntervalMs({})).toBe(42_000)
    expect(remoteCheckIntervalMs({})).toBe(300_000)
  })
  it('片方だけ変えてももう片方は変わらない', () => {
    const s = { autoPushIntervalSec: 120 }
    expect(autoPushIntervalMs(s)).toBe(120_000)
    expect(remoteCheckIntervalMs(s)).toBe(300_000)
    const t = { remoteCheckIntervalMin: 30 }
    expect(remoteCheckIntervalMs(t)).toBe(1_800_000)
    expect(autoPushIntervalMs(t)).toBe(42_000)
  })
  it('壊れた保存値でも読み出し側で補正される', () => {
    expect(autoPushIntervalMs({ autoPushIntervalSec: 'zzz' })).toBe(42_000)
    expect(remoteCheckIntervalMs({ remoteCheckIntervalMin: -1 })).toBe(60_000)
  })
})
