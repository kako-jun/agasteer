/**
 * #332 E: ノート/リーフの保存に失敗したら保留に戻して再試行し、ストアを置き換えたら取り下げる。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  saveLeaves: vi.fn(async () => {}),
  saveNotes: vi.fn(async () => {}),
  saveArchiveLeaves: vi.fn(async () => {}),
  saveArchiveNotes: vi.fn(async () => {}),
}))

vi.mock('../data/storage', () => mocks)
vi.mock('../data/offline-storage', () => ({ flushOfflineWrites: vi.fn(async () => {}) }))
vi.mock('./core-state.svelte', () => ({
  leaves: { value: [] },
  notes: { value: [] },
  archiveLeaves: { value: [] },
  archiveNotes: { value: [] },
}))

const autoSave = await import('./auto-save.svelte')

const kinds = [
  ['leaves', autoSave.scheduleLeavesSave, mocks.saveLeaves],
  ['notes', autoSave.scheduleNotesSave, mocks.saveNotes],
  ['archive leaves', autoSave.scheduleArchiveLeavesSave, mocks.saveArchiveLeaves],
  ['archive notes', autoSave.scheduleArchiveNotesSave, mocks.saveArchiveNotes],
] as const

describe('保留保存の再試行 (#332 E)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.clearAllMocks()
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(async () => {
    await autoSave.flushPendingSaves()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it.each(kinds)('%s: 失敗した保存は次の flush で再試行し、成功したら終わる', async (...kind) => {
    const [, schedule, save] = kind
    save.mockRejectedValueOnce(new Error('quota'))
    schedule()
    await autoSave.flushPendingSaves()
    await autoSave.flushPendingSaves()
    await autoSave.flushPendingSaves()
    expect(save).toHaveBeenCalledTimes(2)
  })

  it('失敗し続けても、タイマーだけでは繰り返さない', async () => {
    mocks.saveLeaves.mockRejectedValue(new Error('quota'))
    autoSave.scheduleLeavesSave()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(mocks.saveLeaves).toHaveBeenCalledTimes(1)
    mocks.saveLeaves.mockResolvedValue(undefined)
  })

  it.each(kinds)('%s: ストアを全部置き換えた後は、残った保留を書かない', async (...kind) => {
    const [, schedule, save] = kind
    schedule()
    autoSave.discardPendingCacheSaves('all')
    await autoSave.flushPendingSaves()
    expect(save).not.toHaveBeenCalled()
  })

  it.each(kinds.slice(0, 2))('%s: ホームだけ置き換えた後も、同じく書かない', async (...kind) => {
    const [, schedule, save] = kind
    schedule()
    autoSave.discardPendingCacheSaves('home')
    await autoSave.flushPendingSaves()
    expect(save).not.toHaveBeenCalled()
  })

  it.each(kinds.slice(2))(
    '%s: ホームだけの置き換えでは、アーカイブの保留を取り下げない',
    async (...kind) => {
      const [, schedule, save] = kind
      schedule()
      autoSave.discardPendingCacheSaves('home')
      await autoSave.flushPendingSaves()
      expect(save).toHaveBeenCalledTimes(1)
    }
  )

  it('置き換え前に始めた保存が後で失敗しても、保留に戻さない', async () => {
    let fail!: (error: Error) => void
    mocks.saveLeaves.mockImplementationOnce(
      () => new Promise<void>((_resolve, reject) => (fail = reject))
    )
    autoSave.scheduleLeavesSave()
    const flushing = autoSave.flushPendingSaves()
    autoSave.discardPendingCacheSaves('home')
    fail(new Error('late failure'))
    await flushing
    await autoSave.flushPendingSaves()
    expect(mocks.saveLeaves).toHaveBeenCalledTimes(1)
  })
})
