/**
 * #325: オフラインリーフの操作（pane-navigation の実物）。
 *
 * stores と data は実物を fake-indexeddb 上で動かし、保存されることと、読み込めるまで
 * 開くことも変更することもできないことを縛る。
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { IDBFactory } from 'fake-indexeddb'

const backing = new Map<string, string>()
;(globalThis as any).localStorage = {
  getItem: (k: string) => backing.get(k) ?? null,
  setItem: (k: string, v: string) => void backing.set(k, v),
  removeItem: (k: string) => void backing.delete(k),
  clear: () => backing.clear(),
  key: (i: number) => Array.from(backing.keys())[i] ?? null,
  get length() {
    return backing.size
  },
}

const toast = vi.hoisted(() => vi.fn())

vi.mock('./app-state.svelte', () => ({
  appState: {},
  appActions: {},
  derivedState: {
    currentOfflineLeaf: { id: '__offline__', title: 'Offline', noteId: '', content: '' },
  },
  getNotesForPane: vi.fn(() => []),
  getLeavesForPane: vi.fn(() => []),
  getWorldForPane: vi.fn(() => 'home'),
}))
vi.mock('./ui', () => ({ showPullToast: toast, showPushToast: vi.fn() }))
vi.mock('./ui/ui.svelte', () => ({ showPullToast: toast }))
vi.mock('./actions/move', () => ({}))
vi.mock('./actions/git-pull', () => ({}))
vi.mock('./archive-load.svelte', () => ({}))
vi.mock('./pane-navigation-url-restore.svelte', () => ({}))
vi.mock('./i18n', async () => {
  const { readable } = await import('svelte/store')
  return { _: readable((key: string) => key) }
})

async function load() {
  vi.resetModules()
  return {
    nav: await import('./pane-navigation.svelte'),
    stores: await import('./stores'),
    offline: await import('./data/offline-storage'),
  }
}
type App = Awaited<ReturnType<typeof load>>

/** 保存の完了を待ち、再起動した別のモジュールから読む */
async function saved() {
  await new Promise((resolve) => setTimeout(resolve, 30))
  return (await load()).offline.readOfflineLeaf()
}

async function ready(): Promise<App> {
  const app = await load()
  await app.stores.loadOfflineLeafStore()
  return app
}

// 最初のテストが、モジュールの初回の変換・読み込みの時間を負う（高負荷では 5 秒の上限を超える）
// ため、計測の対象にならない beforeAll で先に済ませる (#335)
const WARM_UP_TIMEOUT_MS = 60_000
beforeAll(async () => {
  await load()
}, WARM_UP_TIMEOUT_MS)

beforeEach(() => {
  backing.clear()
  ;(globalThis as any).indexedDB = new IDBFactory()
  vi.stubGlobal('navigator', { language: 'ja', languages: ['ja'] })
  vi.stubGlobal('BroadcastChannel', undefined)
  vi.spyOn(console, 'error').mockImplementation(() => {})
  toast.mockClear()
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('pane-navigation のオフラインリーフ (#325)', () => {
  it('本文の変更を、タイマーや離脱を待たずに保存する', async () => {
    const app = await ready()
    app.nav.updateOfflineContent('typed')
    expect(app.stores.offlineLeafStore.value.content).toBe('typed')
    expect((await saved())?.content).toBe('typed')
  })

  it('バッジの変更を、本文を保ったまま保存する', async () => {
    const app = await ready()
    app.nav.updateOfflineContent('typed')
    app.nav.updateOfflineBadge('star', 'red')
    expect(await saved()).toMatchObject({ content: 'typed', badgeIcon: 'star', badgeColor: 'red' })
  })

  it('読み込み済みなら開ける', async () => {
    const app = await ready()
    app.nav.openOfflineView('left')
    expect(app.stores.leftLeaf.value?.id).toBe('__offline__')
    expect(app.stores.leftView.value).toBe('edit')
  })

  it('読み込めるまでは開かず、知らせて読み込みを始める', async () => {
    const app = await load()
    app.nav.openOfflineView('left')
    app.nav.openOfflineView('right')
    expect(app.stores.leftLeaf.value).toBeNull()
    expect(app.stores.rightLeaf.value).toBeNull()
    expect(toast).toHaveBeenCalledWith('toast.offlineLeafUnavailable', 'error')
    await vi.waitFor(() => expect(app.stores.isOfflineLeafAvailable()).toBe(true))
  })

  it.each([
    ['本文', (app: App) => app.nav.updateOfflineContent('overwrite')],
    ['バッジ', (app: App) => app.nav.updateOfflineBadge('x', 'y')],
  ])('読み込む前の%sの変更は受け付けず、保存済みの内容を上書きしない', async (_name, change) => {
    const first = await ready()
    first.nav.updateOfflineContent('precious')
    await saved()
    const app = await load()
    change(app)
    expect(app.stores.offlineLeafStore.value.content).toBe('')
    expect(await saved()).toMatchObject({ content: 'precious' })
  })
})
