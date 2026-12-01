/**
 * #325: 左右両ペインでオフラインリーフを開いたとき、片方の入力が反対ペインのエディタへ
 * 反映されること。反映されないと、反対ペインの次の入力が古い本文を保存して上書きする。
 */
import { describe, expect, it, vi } from 'vitest'

const updateOfflineContent = vi.hoisted(() => vi.fn())

vi.mock('../stores', async () => {
  const registry = await import('../stores/editor-registry')
  return {
    syncLeafEditors: registry.syncLeafEditors,
    registerLeafEditorSync: registry.registerLeafEditorSync,
  }
})
vi.mock('../app-state.svelte', () => ({
  appState: {},
  appActions: { updateOfflineContent },
}))
vi.mock('../ui', () => ({}))
vi.mock('../data', () => ({}))
vi.mock('../i18n', () => ({
  _: { subscribe: (run: (v: unknown) => void) => (run(() => ''), () => {}) },
}))
vi.mock('../utils', () => ({ isOfflineLeaf: (id: string) => id === '__offline__' }))

const { updateLeafContent } = await import('./crud')
const { registerLeafEditorSync } = await import('../stores/editor-registry')

describe('オフラインリーフのペイン間同期 (#325)', () => {
  const left = { applyExternalContent: vi.fn() }
  const right = { applyExternalContent: vi.fn() }
  registerLeafEditorSync('__offline__', 'left', left)
  registerLeafEditorSync('__offline__', 'right', right)

  it.each([
    ['left', left, right],
    ['right', right, left],
  ] as const)('%s の入力は反対ペインにだけ反映する', async (pane, source, other) => {
    vi.clearAllMocks()
    await updateLeafContent(`typed in ${pane}`, '__offline__', pane)
    expect(updateOfflineContent).toHaveBeenCalledWith(`typed in ${pane}`)
    expect(other.applyExternalContent).toHaveBeenCalledWith(`typed in ${pane}`)
    expect(source.applyExternalContent).not.toHaveBeenCalled()
  })
})
