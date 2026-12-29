// @vitest-environment jsdom
/**
 * #452: 起動し直しても左右の場所を復元する（pane-navigation と stores は実物）。
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { IDBFactory } from 'fake-indexeddb'
import type { Leaf, Note } from './types'

const app = vi.hoisted(() => ({
  appState: {
    isFirstPriorityFetched: true,
    isRestoringFromUrl: false,
    isArchiveLoading: false,
    atGuardEntry: false,
  },
}))
vi.mock('./app-state.svelte', () => ({
  appState: app.appState,
  appActions: {},
  derivedState: {},
  getNotesForPane: vi.fn(() => []),
  getLeavesForPane: vi.fn(() => []),
  getWorldForPane: vi.fn(() => 'home'),
}))
vi.mock('./ui', () => ({
  showPullToast: vi.fn(),
  showPushToast: vi.fn(),
  getBreadcrumbs: vi.fn(() => []),
}))
vi.mock('./ui/ui.svelte', () => ({ showPullToast: vi.fn() }))
vi.mock('./actions/move', () => ({}))
vi.mock('./actions/git-pull', () => ({}))
const archiveLoad = vi.hoisted(() => ({ performArchiveLoad: vi.fn() }))
vi.mock('./archive-load.svelte', () => archiveLoad)
vi.mock('./i18n', async () => {
  const { readable } = await import('svelte/store')
  return { _: readable((key: string) => key) }
})

const note = { id: 'n1', name: '仕事', order: 0 } as Note
const leaf = { id: 'l1', noteId: 'n1', title: '50%オフ', content: '', order: 0 } as Leaf

/** アプリの起動し直し（モジュールを作り直し、データを読み込んだ状態にする） */
async function boot(url: string, leaves: Leaf[] = [leaf]) {
  vi.resetModules()
  window.history.replaceState(null, '', url)
  const location = await import('./saved-location')
  location.applySavedLocation()
  const nav = await import('./pane-navigation.svelte')
  const stores = await import('./stores')
  stores.notes.value = [note]
  stores.leaves.value = leaves
  return { location, nav, stores }
}
type App = Awaited<ReturnType<typeof boot>>

/** 一度復元してから、左にオフラインリーフ、右にリーフのプレビューを開いて記録する */
async function leave(): Promise<void> {
  const first = await boot('/')
  await first.nav.restoreStateFromUrl()
  await first.stores.loadOfflineLeafStore()
  first.nav.openOfflineView('left')
  first.stores.rightNote.value = note
  first.stores.rightLeaf.value = leaf
  first.stores.rightView.value = 'preview'
  // derivedState を差し替えているので、オフラインリーフはここで置く
  const { createOfflineLeaf } = await import('./utils/offline')
  first.stores.leftLeaf.value = createOfflineLeaf('')
  first.stores.leftView.value = 'edit'
  first.nav.updateUrlFromState()
}

const panes = ({ stores }: App) => ({
  left: [stores.leftView.value, stores.leftLeaf.value?.id ?? null],
  right: [stores.rightView.value, stores.rightLeaf.value?.id ?? null],
})

beforeAll(async () => {
  await boot('/')
}, 60_000)

beforeEach(() => {
  localStorage.clear()
  ;(globalThis as any).indexedDB = new IDBFactory()
  vi.stubGlobal('BroadcastChannel', undefined)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('左右の場所の保存と復元 (#452)', () => {
  it('クエリなしで開き直すと、左右とも前回の場所になる', async () => {
    await leave()
    const next = await boot('/')
    await next.nav.restoreStateFromUrl()
    expect(panes(next)).toEqual({ left: ['edit', '__offline__'], right: ['preview', 'l1'] })
  })

  it('復元する前の画面（起動直後のトップ）では、URL も保存値も上書きしない', async () => {
    await leave()
    const saved = localStorage.getItem('agasteer.location')
    const next = await boot('/')
    next.nav.updateUrlFromState()
    expect(localStorage.getItem('agasteer.location')).toBe(saved)
    expect(window.location.search).toBe(saved)
  })

  it('場所の入った URL は、保存値より優先する', async () => {
    await leave()
    const next = await boot('/?left=%E4%BB%95%E4%BA%8B')
    await next.nav.restoreStateFromUrl()
    expect(next.stores.leftView.value).toBe('note')
    expect(next.stores.rightView.value).toBe('note')
  })

  it('解釈できないクエリは、指定なしと同じく保存値を使う', async () => {
    await leave()
    const next = await boot('/?note=n1&leaf=l1')
    await next.nav.restoreStateFromUrl()
    expect(next.stores.leftLeaf.value?.id).toBe('__offline__')
  })

  it('保存した場所が削除されていた側は、トップにする', async () => {
    await leave()
    const next = await boot('/', [])
    await next.nav.restoreStateFromUrl()
    expect(panes(next)).toEqual({ left: ['edit', '__offline__'], right: ['home', null] })
  })

  it('保存値を捨てた後（リポ切替）は、トップから始まる', async () => {
    await leave()
    const current = await boot('/')
    current.location.clearSavedLocation()
    const next = await boot('/')
    await next.nav.restoreStateFromUrl()
    expect(panes(next)).toEqual({ left: ['home', null], right: ['home', null] })
  })

  it(':q で一覧に戻した後は、起動し直しても一覧を開く', async () => {
    const first = await boot('/')
    await first.nav.restoreStateFromUrl()
    first.stores.leftNote.value = note
    first.stores.leftLeaf.value = leaf
    first.stores.leftView.value = 'note'
    first.nav.updateUrlFromState()
    const next = await boot('/')
    await next.nav.restoreStateFromUrl()
    expect(panes(next).left).toEqual(['note', null])
  })

  it('読み込めずに開けなかった場所は、保存値を上書きせず、後の復元で開き直せる', async () => {
    await leave()
    const saved = localStorage.getItem('agasteer.location')
    const next = await boot('/', [])
    await next.nav.restoreStateFromUrl()
    next.nav.updateUrlFromState()
    expect(localStorage.getItem('agasteer.location')).toBe(saved)
    expect(window.location.search).toBe(saved)

    next.stores.leaves.value = [leaf]
    await next.nav.restoreStateFromUrl()
    expect(panes(next).right).toEqual(['preview', 'l1'])
  })

  it('開けなかった後でも、ユーザーが移動したら保存する', async () => {
    await leave()
    const saved = localStorage.getItem('agasteer.location')
    const next = await boot('/', [])
    await next.nav.restoreStateFromUrl()
    next.nav.navigateToMediaLibrary('right')
    next.nav.updateUrlFromState()
    expect(localStorage.getItem('agasteer.location')).not.toBe(saved)
  })

  it('右が開けなかった後、左だけ移動しても保存を再開する', async () => {
    await leave()
    const saved = localStorage.getItem('agasteer.location')
    const next = await boot('/', [])
    await next.nav.restoreStateFromUrl()
    next.nav.navigateToMediaLibrary('left')
    next.nav.updateUrlFromState()
    expect(localStorage.getItem('agasteer.location')).not.toBe(saved)
  })

  it('アーカイブ待ち中に、開けなかった側を動かした場合も保存を再開する', async () => {
    const url = `/?${new URLSearchParams({ left: '仕事>ない', right: 'archive:' })}`
    const next = await boot(url)
    next.stores.settings.value = {
      ...next.stores.settings.value,
      token: 'token',
      repoName: 'owner/repo',
    }
    archiveLoad.performArchiveLoad.mockImplementationOnce(async () => {
      next.nav.navigateToMediaLibrary('left')
    })
    await next.nav.restoreStateFromUrl()
    expect(archiveLoad.performArchiveLoad).toHaveBeenCalled()
    next.nav.updateUrlFromState()
    expect(localStorage.getItem('agasteer.location')).toContain('media')
  })
})
