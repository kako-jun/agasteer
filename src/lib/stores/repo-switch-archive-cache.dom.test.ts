// @vitest-environment jsdom
/**
 * #332 C: リポ切替はメモリ上のアーカイブだけをリセットし、IndexedDB のアーカイブキャッシュは消さない。
 * 未 Push のアーカイブ移動はキャッシュにしか残らないので、切替で消えると失われる。
 * キャッシュはリポごとの DB に分かれているので、別リポの内容が混ざることもない。
 */
import { asRepoKeyForTest } from '../sync/sync-target'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { IDBFactory } from 'fake-indexeddb'

const A = 'o/repo-a'
const B = 'o/repo-b'
const noteA = { id: 'na', name: 'Archived A', order: 0 }
const leafA = { id: 'la', noteId: 'na', title: 'moved-a', content: 'a', updatedAt: 1, order: 0 }
const noteB = { id: 'nb', name: 'Archived B', order: 0 }
const leafB = { id: 'lb', noteId: 'nb', title: 'moved-b', content: 'b', updatedAt: 1, order: 0 }

type Storage = typeof import('../data/storage')
type Reset = typeof import('./repo-switch-reset')
type Core = typeof import('./core-state.svelte')

let storage: Storage
let reset: Reset
let core: Core

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

async function cache() {
  return {
    notes: (await storage.loadArchiveNotes()).map((n) => n.id),
    leaves: (await storage.loadArchiveLeaves()).map((l) => l.id),
  }
}

beforeEach(async () => {
  localStorage.clear()
  vi.stubGlobal('indexedDB', new IDBFactory())
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.resetModules()
  storage = await import('../data/storage')
  reset = await import('./repo-switch-reset')
  core = await import('./core-state.svelte')
})

afterEach(() => {
  storage.closeCurrentRepoDb()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('リポ切替とアーカイブのキャッシュ', () => {
  it('メモリ上のアーカイブはリセットする', async () => {
    await storage.setCurrentRepo(asRepoKeyForTest(A))
    core.archiveNotes.value = [noteA] as never
    core.archiveLeaves.value = [leafA] as never
    core.isArchiveLoaded.value = true
    reset.resetForRepoSwitch()
    await flush()
    expect(core.archiveNotes.value).toEqual([])
    expect(core.archiveLeaves.value).toEqual([])
    expect(core.isArchiveLoaded.value).toBe(false)
  })

  it('切替（旧リポの DB が開いている間にリセット）→ 戻ると、旧リポのキャッシュが残っている', async () => {
    await storage.setCurrentRepo(asRepoKeyForTest(A))
    await storage.saveArchiveNotes([noteA] as never)
    await storage.saveArchiveLeaves([leafA] as never)

    reset.resetForRepoSwitch() // handleSettingsChange: updateSettings と rehydrate より前
    await flush() // rehydrate（setCurrentRepo）が始まる前に、旧リポの DB への書き込みは済んでいる
    await storage.setCurrentRepo(asRepoKeyForTest(B))
    await storage.setCurrentRepo(asRepoKeyForTest(A))

    expect(await cache()).toEqual({ notes: ['na'], leaves: ['la'] })
  })

  it('Pull 失敗後のリセット（新リポの DB が開いている）でも、新リポのキャッシュは残る', async () => {
    await storage.setCurrentRepo(asRepoKeyForTest(B))
    await storage.saveArchiveNotes([noteB] as never)
    await storage.saveArchiveLeaves([leafB] as never)

    reset.resetForRepoSwitch() // handleCloseSettings: Pull 失敗時
    await flush()

    expect(await cache()).toEqual({ notes: ['nb'], leaves: ['lb'] })
  })

  it('キャッシュはリポごとに分かれ、別リポの内容は混ざらない', async () => {
    await storage.setCurrentRepo(asRepoKeyForTest(A))
    await storage.saveArchiveNotes([noteA] as never)
    await storage.saveArchiveLeaves([leafA] as never)
    reset.resetForRepoSwitch()
    await flush()
    await storage.setCurrentRepo(asRepoKeyForTest(B))
    expect(await cache()).toEqual({ notes: [], leaves: [] })

    await storage.saveArchiveNotes([noteB] as never)
    await storage.saveArchiveLeaves([leafB] as never)
    reset.resetForRepoSwitch()
    await flush()
    await storage.setCurrentRepo(asRepoKeyForTest(A))
    expect(await cache()).toEqual({ notes: ['na'], leaves: ['la'] })
    await storage.setCurrentRepo(asRepoKeyForTest(B))
    expect(await cache()).toEqual({ notes: ['nb'], leaves: ['lb'] })
  })
})
