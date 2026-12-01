/**
 * #325: オフラインリーフの保存先（リポに依存しない専用 DB）と読み込み。
 * fake-indexeddb 上で実物を動かす。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { IDBFactory, IDBObjectStore, IDBTransaction } from 'fake-indexeddb'
import type { Leaf } from '../types'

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

// 読み込み側はトーストで失敗を知らせる。アプリでは i18n の初期化後に呼ぶ
const toast = vi.hoisted(() => vi.fn())
vi.mock('../ui/ui.svelte', () => ({ showPullToast: toast }))
vi.mock('../i18n', async () => {
  const { readable } = await import('svelte/store')
  return { _: readable((key: string) => key) }
})

async function load() {
  vi.resetModules()
  return {
    offline: await import('./offline-storage'),
    loader: await import('../stores/offline-leaf-loader'),
    core: await import('../stores/core-state.svelte'),
  }
}

const leaf = (content: string): Leaf => ({
  id: '__offline__',
  title: 'Offline',
  noteId: '',
  content,
  order: -1,
  updatedAt: 1,
})

/** 専用 DB の open を失敗させる */
function breakOpen() {
  const original = indexedDB.open.bind(indexedDB)
  return vi.spyOn(indexedDB, 'open').mockImplementation((name: string, version?: number) => {
    if (name === 'agasteer/offline') throw new Error('open failed')
    return original(name, version)
  })
}

beforeEach(() => {
  backing.clear()
  ;(globalThis as any).indexedDB = new IDBFactory()
  vi.stubGlobal('navigator', {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  toast.mockClear()
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('offline-storage', () => {
  it('リポ未設定でも保存でき、再起動後に読める', async () => {
    const m = await load()
    await m.offline.writeOfflineLeaf(leaf('memo'))
    expect((await (await load()).offline.readOfflineLeaf())?.content).toBe('memo')
  })

  it('接続が開いていれば、呼び出し直後に transaction を作る（デバウンスしない）', async () => {
    const m = await load()
    const db = await m.offline.openOfflineDb()
    const spy = vi.spyOn(db, 'transaction')
    const done = m.offline.writeOfflineLeaf(leaf('1'))
    expect(spy).toHaveBeenCalledTimes(1)
    await done
  })

  it('DB を開くのを待っていた古い呼び出しが、新しい内容を上書きしない', async () => {
    const m = await load()
    const writes = Array.from({ length: 30 }, (_, i) => m.offline.writeOfflineLeaf(leaf(`v${i}`)))
    await Promise.all(writes)
    await m.offline.flushOfflineWrites()
    expect((await (await load()).offline.readOfflineLeaf())?.content).toBe('v29')
  })

  it('失敗した内容は残り、flush で書き直す', async () => {
    const m = await load()
    const broken = breakOpen()
    await m.offline.writeOfflineLeaf(leaf('unsaved'))
    broken.mockRestore()
    await m.offline.flushOfflineWrites()
    expect((await (await load()).offline.readOfflineLeaf())?.content).toBe('unsaved')
  })

  it('put の後、commit の前に中断された内容は、未保存として残して書き直す', async () => {
    const m = await load()
    // 明示の commit() を止めないと、put の成功後の中断が効かない
    const commit = vi.spyOn(IDBTransaction.prototype, 'commit').mockImplementation(() => {})
    const put = IDBObjectStore.prototype.put
    const broken = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
      this: IDBObjectStore,
      value: any,
      key?: IDBValidKey
    ) {
      const request = put.call(this, value, key)
      request.addEventListener('success', () => this.transaction.abort())
      return request
    })
    await m.offline.writeOfflineLeaf(leaf('not committed'))
    broken.mockRestore()
    commit.mockRestore()
    // 中断が実際に効いたこと
    expect(await m.offline.readOfflineLeaf()).toBeNull()
    await m.offline.flushOfflineWrites()
    expect((await (await load()).offline.readOfflineLeaf())?.content).toBe('not committed')
  })

  it('通常の書き込みは、読み出しを待たずに put まで発行する（離脱の直前でも出せる）', async () => {
    const m = await load()
    await m.offline.openOfflineDb()
    const put = vi.spyOn(IDBObjectStore.prototype, 'put')
    const get = vi.spyOn(IDBObjectStore.prototype, 'get')
    const done = m.offline.writeOfflineLeaf(leaf('1'))
    expect(put).toHaveBeenCalledTimes(1)
    expect(get).not.toHaveBeenCalled()
    await done
  })

  it('読めなかった場合は「レコードなし」にせず例外にする', async () => {
    const m = await load()
    breakOpen()
    await expect(m.offline.readOfflineLeaf()).rejects.toThrow()
  })
})

describe('offline-leaf-loader', () => {
  it('読み込みが終わるまで利用不可で、読み込むと保存済みの内容になる', async () => {
    const first = await load()
    await first.offline.writeOfflineLeaf({ ...leaf('memo'), badgeIcon: 'star', badgeColor: 'red' })
    const m = await load()
    expect(m.loader.isOfflineLeafAvailable()).toBe(false)
    const loading = m.loader.loadOfflineLeafStore()
    expect(m.loader.loadOfflineLeafStore()).toBe(loading)
    expect(m.loader.isOfflineLeafAvailable()).toBe(false)
    await loading
    expect(m.loader.isOfflineLeafAvailable()).toBe(true)
    expect(m.core.offlineLeafStore.value).toMatchObject({
      content: 'memo',
      badgeIcon: 'star',
      badgeColor: 'red',
    })
  })

  it('読み込みに失敗したら利用不可のままで、次の呼び出しで読み直す', async () => {
    await (await load()).offline.writeOfflineLeaf(leaf('memo'))
    const m = await load()
    const broken = breakOpen()
    await m.loader.loadOfflineLeafStore()
    expect(m.loader.isOfflineLeafAvailable()).toBe(false)
    expect(toast).toHaveBeenCalledWith('toast.offlineLeafLoadFailed', 'error')
    broken.mockRestore()
    await m.loader.loadOfflineLeafStore()
    expect(m.loader.isOfflineLeafAvailable()).toBe(true)
    expect(m.core.offlineLeafStore.value.content).toBe('memo')
  })
})
