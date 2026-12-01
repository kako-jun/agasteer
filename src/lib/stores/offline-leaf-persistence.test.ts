/**
 * #325: オフラインリーフの保存と、リポ切替での読み直し。
 *
 * 実際の storage.ts / offline-storage.ts / offline-leaf-session.ts / rehydrate.svelte.ts を
 * fake-indexeddb 上で動かし、どのリポの DB に何が残るかを縛る。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { IDBFactory } from 'fake-indexeddb'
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

const A = 'owner/a'
const B = 'owner/b'

function seedSettings(repoName: string): void {
  backing.set(
    'agasteer',
    JSON.stringify({
      settings: { token: '', repoName },
      globalState: {},
      byRepo: {},
      v131Migrated: true,
    })
  )
}

async function load() {
  vi.resetModules()
  return {
    storage: await import('../data/storage'),
    offline: await import('../data/offline-storage'),
    session: await import('./offline-leaf-session'),
    core: await import('./core-state.svelte'),
    pane: await import('./pane-state.svelte'),
    registry: await import('./editor-registry'),
    rehydrate: await import('./rehydrate.svelte'),
  }
}

type Modules = Awaited<ReturnType<typeof load>>

function leaf(content: string): Leaf {
  return { id: '__offline__', title: 'Offline', noteId: '', content, order: -1, updatedAt: 1 }
}

const stored = async (m: Modules, repo: string) =>
  (await m.offline.readOfflineLeaf(repo))?.content ?? null

/** pane-navigation の updateOfflineContent と同じ手順 */
function type(m: Modules, content: string): void {
  if (!m.session.isOfflineLeafAvailable()) return
  m.core.offlineLeafStore.value = { ...m.core.offlineLeafStore.value, content }
  m.session.persistOfflineLeaf(leaf(content))
}

/** DB の open を指定回数ぶん失敗させる（openPerRepoDB は 4 回まで再試行する） */
function breakOpen(repo: string) {
  const name = `agasteer/db/${repo.replace('/', '__')}`
  const original = indexedDB.open.bind(indexedDB)
  return vi.spyOn(indexedDB, 'open').mockImplementation((n: string, v?: number) => {
    if (n === name) throw new Error('open failed')
    return original(n, v)
  })
}

beforeEach(() => {
  backing.clear()
  seedSettings(A)
  ;(globalThis as any).indexedDB = new IDBFactory()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('offline-storage の書き込み', () => {
  it('transaction は呼び出し直後に作られ、保存はデバウンスしない', async () => {
    const m = await load()
    await m.storage.setCurrentRepo(A)
    const db = m.storage.peekOpenRepoDb(A)!
    const spy = vi.spyOn(db, 'transaction')
    const done = m.offline.writeOfflineLeaf(A, leaf('1'))
    expect(spy).toHaveBeenCalledTimes(1)
    await done
    expect(await stored(m, A)).toBe('1')
  })

  it('DB を開くのを待っていた古い書き込みが、後の新しい内容を上書きしない', async () => {
    const m = await load()
    // 未オープン: 一時接続を開いて書く経路
    const first = m.offline.writeOfflineLeaf(A, leaf('old'))
    const current = m.storage.setCurrentRepo(A)
    const second = m.offline.writeOfflineLeaf(A, leaf('new'))
    await Promise.all([first, current, second])
    await m.offline.writeOfflineLeaf(A, leaf('newest'))
    await m.offline.flushOfflineWrites()
    expect(await stored(m, A)).toBe('newest')
  })

  it('連続した書き込みは最後の内容が残る', async () => {
    const m = await load()
    await m.storage.setCurrentRepo(A)
    await Promise.all(
      Array.from({ length: 30 }, (_, i) => m.offline.writeOfflineLeaf(A, leaf(`v${i}`)))
    )
    expect(await stored(m, A)).toBe('v29')
  })

  it('現在の DB が別リポでも、指定したリポに書く', async () => {
    const m = await load()
    await m.storage.setCurrentRepo(B)
    await m.offline.writeOfflineLeaf(A, leaf('for A'))
    expect(await stored(m, A)).toBe('for A')
    expect(await stored(m, B)).toBeNull()
    expect(m.storage.peekOpenRepoDb(B)).not.toBeNull()
  })

  it('失敗した内容は残り、flush で書き直す。読み込みは未保存の内容を返す', async () => {
    const m = await load()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const broken = breakOpen(A)
    await m.offline.writeOfflineLeaf(A, leaf('unsaved'))
    expect(await stored(m, A)).toBe('unsaved')
    // 読み込みが始めた書き直しも失敗し終わってから、DB を直す
    await m.offline.flushOfflineWrites()
    broken.mockRestore()
    await m.offline.flushOfflineWrites()
    // メモリではなく DB に入ったことを、素のモジュールで確かめる
    expect(await stored(await load(), A)).toBe('unsaved')
  })

  it('読めなかった場合は「レコードなし」にせず例外にする', async () => {
    const m = await load()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    breakOpen(A)
    await expect(m.offline.readOfflineLeaf(A)).rejects.toThrow()
  })
})

describe('リポ切替でのオフラインリーフ', () => {
  async function startOn(m: Modules, repo: string) {
    await m.storage.setCurrentRepo(repo)
    await m.session.attachOfflineLeaf(repo)
  }

  async function switchTo(m: Modules, repo: string) {
    seedSettings(repo)
    m.storage.syncRepoNameCache(repo)
    await m.rehydrate.rehydrateForRepo(repo)
  }

  it('切替先の内容を読み直し、切替前の内容は切替前のリポに残る', async () => {
    const m = await load()
    await m.offline.writeOfflineLeaf(B, leaf('B memo'))
    await startOn(m, A)
    type(m, 'A memo')
    await switchTo(m, B)
    expect(m.core.offlineLeafStore.value.content).toBe('B memo')
    expect(await stored(m, A)).toBe('A memo')
    type(m, 'B memo 2')
    await m.offline.flushOfflineWrites()
    expect(await stored(m, B)).toBe('B memo 2')
    expect(await stored(m, A)).toBe('A memo')
    await switchTo(m, A)
    expect(m.core.offlineLeafStore.value.content).toBe('A memo')
  })

  it('切替先にレコードがなければ空にし、切替前の内容を持ち込まない', async () => {
    const m = await load()
    await startOn(m, A)
    type(m, 'A memo')
    await switchTo(m, B)
    expect(m.core.offlineLeafStore.value.content).toBe('')
    expect(await stored(m, B)).toBeNull()
  })

  it('IME の未確定分は切替前のリポに保存する', async () => {
    const m = await load()
    await startOn(m, A)
    let pending: string | null = 'A with composing'
    m.registry.registerEditorFlusher('left', () => {
      if (pending === null) return
      type(m, pending)
      pending = null
    })
    await switchTo(m, B)
    expect(await stored(m, A)).toBe('A with composing')
    expect(await stored(m, B)).toBeNull()
  })

  it('設定が先に切り替わり rehydrate が保留されている間の入力は、切替前のリポに保存する', async () => {
    const m = await load()
    await startOn(m, A)
    seedSettings(B)
    m.storage.syncRepoNameCache(B)
    m.storage.closeCurrentRepoDb()
    type(m, 'typed while queued')
    await m.offline.flushOfflineWrites()
    expect(await stored(m, A)).toBe('typed while queued')
    expect(await stored(m, B)).toBeNull()
  })

  it('読み込み中は利用不可で入力を受けず、開いていたオフラインリーフは閉じる', async () => {
    const m = await load()
    await m.offline.writeOfflineLeaf(B, leaf('B memo'))
    await startOn(m, A)
    m.pane.leftLeaf.value = leaf('A memo')
    m.pane.leftView.value = 'edit'
    const switching = switchTo(m, B)
    // IndexedDB の読み込み（マクロタスク）より前の、利用不可になった直後を捉える
    for (let i = 0; i < 100 && m.session.isOfflineLeafAvailable(); i++) await Promise.resolve()
    expect(m.session.isOfflineLeafAvailable()).toBe(false)
    expect(m.pane.leftLeaf.value).toBeNull()
    expect(m.pane.leftView.value).toBe('home')
    type(m, 'during switch')
    await switching
    expect(m.core.offlineLeafStore.value.content).toBe('B memo')
    expect(await stored(m, B)).toBe('B memo')
  })

  it('読み込みに失敗したら利用不可のままで切替先を上書きせず、再試行で読み込める', async () => {
    const m = await load()
    await m.offline.writeOfflineLeaf(B, leaf('B memo'))
    await startOn(m, A)
    type(m, 'A memo')
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const broken = breakOpen(B)
    await switchTo(m, B)
    expect(m.session.isOfflineLeafAvailable()).toBe(false)
    expect(m.core.offlineLeafStore.value.content).toBe('')
    type(m, 'must not be saved')
    broken.mockRestore()
    m.session.retryOfflineLeaf()
    await vi.waitFor(() => expect(m.session.isOfflineLeafAvailable()).toBe(true))
    expect(m.core.offlineLeafStore.value.content).toBe('B memo')
    expect(await stored(m, B)).toBe('B memo')
    expect(await stored(m, A)).toBe('A memo')
  })

  it('後の切替が始まったら、先の読み込み結果は捨てる', async () => {
    const m = await load()
    await m.offline.writeOfflineLeaf(A, leaf('A memo'))
    await m.offline.writeOfflineLeaf(B, leaf('B memo'))
    const a = m.session.attachOfflineLeaf(A)
    const b = m.session.attachOfflineLeaf(B)
    await Promise.all([a, b])
    expect(m.core.offlineLeafStore.value.content).toBe('B memo')
  })

  it('どのリポにも保存されていない入力は、レコードのないリポへの切替で消さない', async () => {
    const m = await load()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    type(m, 'typed without repo')
    // リポ名の入力欄は 1 文字ごとに切替が走る
    await switchTo(m, 'o')
    await switchTo(m, B)
    expect(m.core.offlineLeafStore.value.content).toBe('typed without repo')
  })
})
