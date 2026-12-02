import { describe, expect, it } from 'vitest'
import type { Settings } from '../types'
import { defaultSettings } from '../data/storage'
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
    ['４５', 45],
    ['１５', 15],
    ['２０．６', 21],
    ['4５', 45],
    ['－５', 15],
    ['−5', 15],
    ['-5', 15],
    ['\u300045\u3000', 45],
    ['20.4', 20],
    ['99999999999999999999', 600],
    ['0x20', 42],
    ['1e1', 42],
    ['20秒', 42],
    ['4 5', 42],
    ['.5', 42],
    ['5.', 42],
    ['+5', 42],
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

describe('入力の確定時: 不正値は既定値でなく直前の保存値に戻る', () => {
  it('自動 Push', () => {
    expect(normalizeAutoPushIntervalSec('', 60)).toBe(60)
    expect(normalizeAutoPushIntervalSec('abc', 60)).toBe(60)
    expect(normalizeAutoPushIntervalSec('20秒', 60)).toBe(60)
    expect(normalizeAutoPushIntervalSec('0x20', 60)).toBe(60)
    expect(normalizeAutoPushIntervalSec(NaN, 60)).toBe(60)
  })
  it('範囲外の数値は直前の値でなく最も近い許容値', () => {
    expect(normalizeAutoPushIntervalSec('5', 60)).toBe(15)
    expect(normalizeAutoPushIntervalSec('９９９９', 60)).toBe(600)
    expect(normalizeAutoPushIntervalSec('４５', 60)).toBe(45)
  })
  it('リモート確認', () => {
    expect(normalizeRemoteCheckIntervalMin('x', 30)).toBe(30)
    expect(normalizeRemoteCheckIntervalMin('', 30)).toBe(30)
    expect(normalizeRemoteCheckIntervalMin('0', 30)).toBe(1)
    expect(normalizeRemoteCheckIntervalMin('９９', 30)).toBe(60)
  })
})

describe('設定値からミリ秒（2 つのキーは独立）', () => {
  it('未設定は今までの値（42 秒・5 分）', () => {
    expect(autoPushIntervalMs({})).toBe(42_000)
    expect(remoteCheckIntervalMs({})).toBe(300_000)
  })
  it('片方だけ変えてももう片方は変わらない', () => {
    // 実際の設定オブジェクトは両方のキーを持つ（型は片方のキーだけを要求する）
    const s: Settings = { ...defaultSettings, autoPushIntervalSec: 120 }
    expect(autoPushIntervalMs(s)).toBe(120_000)
    expect(remoteCheckIntervalMs(s)).toBe(300_000)
    const t: Settings = { ...defaultSettings, remoteCheckIntervalMin: 30 }
    expect(remoteCheckIntervalMs(t)).toBe(1_800_000)
    expect(autoPushIntervalMs(t)).toBe(42_000)
  })
  it('壊れた保存値でも読み出し側で補正される', () => {
    expect(autoPushIntervalMs({ autoPushIntervalSec: 'zzz' })).toBe(42_000)
    expect(remoteCheckIntervalMs({ remoteCheckIntervalMin: -1 })).toBe(60_000)
  })
})
