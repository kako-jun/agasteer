// @vitest-environment jsdom
/**
 * #325: 背景化・ページ離脱時の保存（setupLeaveSave）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  saveLeaves: vi.fn(async () => {}),
  saveNotes: vi.fn(async () => {}),
  saveArchiveLeaves: vi.fn(async () => {}),
  saveArchiveNotes: vi.fn(async () => {}),
  flushOfflineWrites: vi.fn(async () => {}),
}))

vi.mock('../data/storage', () => ({
  saveLeaves: mocks.saveLeaves,
  saveNotes: mocks.saveNotes,
  saveArchiveLeaves: mocks.saveArchiveLeaves,
  saveArchiveNotes: mocks.saveArchiveNotes,
}))
vi.mock('../data/offline-storage', () => ({ flushOfflineWrites: mocks.flushOfflineWrites }))
vi.mock('./core-state.svelte', () => ({
  leaves: { value: [] },
  notes: { value: [] },
  archiveLeaves: { value: [] },
  archiveNotes: { value: [] },
}))

const { setupLeaveSave, scheduleLeavesSave, flushPendingSaves } = await import('./auto-save.svelte')
const { registerEditorFlusher, unregisterEditorFlusher } = await import('./editor-registry')

function setVisibility(state: 'hidden' | 'visible'): void {
  Object.defineProperty(document, 'visibilityState', { value: state, configurable: true })
  document.dispatchEvent(new Event('visibilitychange'))
}

const triggers: [string, () => void][] = [
  ['visibilitychange(hidden)', () => setVisibility('hidden')],
  ['pagehide', () => void window.dispatchEvent(new Event('pagehide'))],
  ['beforeunload', () => void window.dispatchEvent(new Event('beforeunload'))],
]

describe('setupLeaveSave (#325)', () => {
  let cleanup: () => void
  let canSave = true
  // IME 未確定分を store に反映すると保存がスケジュールされる
  const flusher = vi.fn(() => scheduleLeavesSave())

  beforeEach(() => {
    vi.useFakeTimers()
    canSave = true
    cleanup = setupLeaveSave(() => canSave)
    registerEditorFlusher('left', flusher)
  })

  afterEach(async () => {
    cleanup()
    unregisterEditorFlusher('left', flusher)
    await flushPendingSaves()
    vi.useRealTimers()
    vi.clearAllMocks()
  })

  it.each(triggers)('%s: IME flush の後、タイマーを待たずに保存する', (_name, fire) => {
    fire()
    expect(flusher).toHaveBeenCalledTimes(1)
    expect(mocks.saveLeaves).toHaveBeenCalledTimes(1)
    expect(mocks.flushOfflineWrites).toHaveBeenCalledTimes(1)
  })

  it('visible への復帰では何もしない', () => {
    setVisibility('visible')
    expect(flusher).not.toHaveBeenCalled()
    expect(mocks.saveLeaves).not.toHaveBeenCalled()
  })

  it.each(triggers)(
    '%s: ストアが部分的な間はキャッシュを書かず、保留は残る',
    async (_name, fire) => {
      canSave = false
      fire()
      expect(mocks.saveLeaves).not.toHaveBeenCalled()
      expect(mocks.flushOfflineWrites).toHaveBeenCalledTimes(1)
      await flushPendingSaves()
      expect(mocks.saveLeaves).toHaveBeenCalledTimes(1)
    }
  )

  it('部分的な間に見送った保留分は、書ける状態になった次の離脱で保存する', () => {
    canSave = false
    scheduleLeavesSave()
    setVisibility('hidden')
    expect(mocks.saveLeaves).not.toHaveBeenCalled()
    canSave = true
    window.dispatchEvent(new Event('pagehide'))
    expect(mocks.saveLeaves).toHaveBeenCalledTimes(1)
  })

  it('cleanup 後は保存しない', () => {
    cleanup()
    setVisibility('hidden')
    window.dispatchEvent(new Event('pagehide'))
    expect(flusher).not.toHaveBeenCalled()
  })
})
