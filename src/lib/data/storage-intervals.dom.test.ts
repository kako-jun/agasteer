// @vitest-environment jsdom
/**
 * #346: 自動 Push の間隔・リモート確認の間隔の読み込み時の補正（壊れた保存値）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

async function load(stored: unknown) {
  localStorage.clear()
  if (stored !== undefined) {
    localStorage.setItem('agasteer', JSON.stringify({ settings: stored }))
  }
  vi.resetModules()
  const storage = await import('./storage')
  return storage.loadSettings()
}

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('間隔の設定の読み込み（#346）', () => {
  it('設定がなければ既定値（42 秒・5 分）', async () => {
    const s = await load(undefined)
    expect(s.autoPushIntervalSec).toBe(42)
    expect(s.remoteCheckIntervalMin).toBe(5)
  })

  it('保存した値はそのまま読める', async () => {
    const s = await load({ autoPushIntervalSec: 120, remoteCheckIntervalMin: 30 })
    expect(s.autoPushIntervalSec).toBe(120)
    expect(s.remoteCheckIntervalMin).toBe(30)
  })

  it.each([
    [{ autoPushIntervalSec: '', remoteCheckIntervalMin: 'abc' }, 42, 5],
    [{ autoPushIntervalSec: -3, remoteCheckIntervalMin: -3 }, 15, 1],
    [{ autoPushIntervalSec: 1e15, remoteCheckIntervalMin: 1e15 }, 600, 60],
    [{ autoPushIntervalSec: 20.7, remoteCheckIntervalMin: 2.2 }, 21, 2],
    [{ autoPushIntervalSec: null, remoteCheckIntervalMin: {} }, 42, 5],
  ])('壊れた保存値 %j は補正される', async (stored, push, check) => {
    const s = await load(stored)
    expect(s.autoPushIntervalSec).toBe(push)
    expect(s.remoteCheckIntervalMin).toBe(check)
  })

  it('片方だけ壊れていても、もう片方は影響されない', async () => {
    const s = await load({ autoPushIntervalSec: 'xx', remoteCheckIntervalMin: 45 })
    expect(s.autoPushIntervalSec).toBe(42)
    expect(s.remoteCheckIntervalMin).toBe(45)
  })
})
