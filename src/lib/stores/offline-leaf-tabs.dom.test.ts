// @vitest-environment jsdom
/**
 * #325: 複数タブのオフラインリーフ。モジュールを読み直した 2 組を 2 つのタブに見立て、
 * 同じ fake-indexeddb と実物の BroadcastChannel を共有させる。
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { IDBDatabase as FakeDatabase, IDBFactory, IDBObjectStore } from 'fake-indexeddb'
import type { Leaf } from '../types'

const toast = vi.hoisted(() => vi.fn())
vi.mock('../ui/ui.svelte', () => ({ showPullToast: toast }))
vi.mock('../i18n', async () => {
  const { readable } = await import('svelte/store')
  return { _: readable((key: string) => key) }
})

const RealChannel = globalThis.BroadcastChannel
let channels: BroadcastChannel[] = []
let documentListeners: [string, EventListenerOrEventListenerObject, unknown][] = []

const OFFLINE = '__offline__'
const INITIAL = '# Offline\n\n'

const leaf = (content: string, extra: Partial<Leaf> = {}): Leaf => ({
  id: OFFLINE,
  title: 'Offline',
  noteId: '',
  content,
  order: -1,
  updatedAt: Date.now(),
  ...extra,
})

async function openTab() {
  vi.resetModules()
  const offline = await import('../data/offline-storage')
  const loader = await import('./offline-leaf-loader')
  const core = await import('./core-state.svelte')
  const registry = await import('./editor-registry')
  await loader.loadOfflineLeafStore()
  /** 開いているエディタに表示されている内容 */
  const editor = { content: core.offlineLeafStore.value.content }
  registry.registerLeafEditorSync(OFFLINE, 'left', {
    applyExternalContent: (content) => (editor.content = content),
  })
  /** updateOfflineContent と同じ手順 */
  const type = (content: string) => {
    editor.content = content
    core.offlineLeafStore.value = { ...core.offlineLeafStore.value, content }
    return offline.writeOfflineLeaf(leaf(content))
  }
  const shown = () => core.offlineLeafStore.value.content
  return { offline, loader, core, editor, type, shown }
}
type Tab = Awaited<ReturnType<typeof openTab>>

const saved = async (tab: Tab) => (await tab.offline.readOfflineLeaf())?.content
const settle = () => new Promise((resolve) => setTimeout(resolve, 60))
const compose = (type: 'compositionstart' | 'compositionend') =>
  document.dispatchEvent(new Event(type, { bubbles: true }))

/** 指定したタブの接続でだけ、書き込みを失敗させる */
async function breakWrites(tab: Tab) {
  const db = await tab.offline.openOfflineDb()
  const transaction = db.transaction.bind(db)
  return vi.spyOn(db, 'transaction').mockImplementation((...args: any[]) => {
    if (args[1] !== 'readwrite') return (transaction as any)(...args)
    throw new Error('quota')
  })
}

// 最初のテストが、モジュールの初回の変換・読み込みの時間を負う（高負荷では 5 秒の上限を超える）
// ため、計測の対象にならない beforeAll で先に済ませる (#335)
const WARM_UP_TIMEOUT_MS = 60_000
beforeAll(async () => {
  await openTab()
}, WARM_UP_TIMEOUT_MS)

beforeEach(() => {
  ;(globalThis as any).indexedDB = new IDBFactory()
  vi.stubGlobal('navigator', { language: 'ja', languages: ['ja'] })
  vi.stubGlobal(
    'BroadcastChannel',
    class extends RealChannel {
      constructor(name: string) {
        super(name)
        channels.push(this)
      }
    }
  )
  const add = document.addEventListener.bind(document)
  vi.spyOn(document, 'addEventListener').mockImplementation((type, listener, options) => {
    documentListeners.push([type, listener, options])
    add(type, listener, options)
  })
  vi.spyOn(console, 'error').mockImplementation(() => {})
  toast.mockClear()
})

afterEach(() => {
  channels.splice(0).forEach((channel) => channel.close())
  documentListeners
    .splice(0)
    .forEach(([type, listener, options]) =>
      document.removeEventListener(type, listener, options as boolean)
    )
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('複数タブのオフラインリーフ (#325)', () => {
  it('片方の保存を、もう片方のストアと開いているエディタに反映し、追記が消えない', async () => {
    const a = await openTab()
    const b = await openTab()
    await a.type(`${INITIAL}from A`)
    await settle()
    expect(b.shown()).toBe(`${INITIAL}from A`)
    expect(b.editor.content).toBe(`${INITIAL}from A`)
    await b.type(`${b.editor.content} from B`)
    await settle()
    expect(a.shown()).toBe(`${INITIAL}from A from B`)
    expect(a.editor.content).toBe(`${INITIAL}from A from B`)
    expect(await saved(a)).toBe(`${INITIAL}from A from B`)
    expect(toast).not.toHaveBeenCalled()
  })

  it('バッジの変更も反映する', async () => {
    const a = await openTab()
    const b = await openTab()
    await a.offline.writeOfflineLeaf(leaf('', { badgeIcon: 'star', badgeColor: 'red' }))
    await settle()
    expect(b.core.offlineLeafStore.value).toMatchObject({ badgeIcon: 'star', badgeColor: 'red' })
  })

  it('IME 変換中はエディタを差し替えず、保存には両方を残し、確定後に両方を表示する', async () => {
    const a = await openTab()
    const b = await openTab()
    await a.type('base')
    await settle()
    compose('compositionstart')
    await a.type('base from A')
    await settle()
    expect(b.editor.content).toBe('base')
    // 変換中の背景化で、未確定分が保存される
    await b.type('base にほん')
    await settle()
    expect(b.editor.content).toBe('base にほん')
    expect(await saved(b)).toContain('base にほん')
    expect(await saved(b)).toContain('base from A')
    await b.type('base 日本')
    compose('compositionend')
    await settle()
    for (const text of [await saved(b), b.editor.content, b.shown()]) {
      expect(text).toBe('base 日本\n\n---\n\nbase from A')
    }
    expect(a.editor.content).toBe('base 日本\n\n---\n\nbase from A')
    expect(toast).toHaveBeenCalledWith('toast.offlineLeafCombined', 'error')
  })

  it('IME 変換中でも自分が何も変えていなければ、確定後に相手の内容になる', async () => {
    const a = await openTab()
    const b = await openTab()
    await a.type('base')
    await settle()
    compose('compositionstart')
    await a.type('base from A')
    await settle()
    compose('compositionend')
    await settle()
    expect(b.editor.content).toBe('base from A')
    expect(await saved(b)).toBe('base from A')
    expect(toast).not.toHaveBeenCalled()
  })

  it('保存に失敗した内容は、通知を受けると相手の内容と合わせて保存する', async () => {
    const a = await openTab()
    const b = await openTab()
    await a.type('base')
    await settle()
    const broken = await breakWrites(a)
    await a.type('base A unsaved')
    await a.type('base A unsaved more')
    expect(toast.mock.calls).toEqual([['toast.offlineLeafSaveFailed', 'error']])
    broken.mockRestore()
    await b.type('base from B')
    await settle()
    const both = 'base A unsaved more\n\n---\n\nbase from B'
    expect(await saved(a)).toBe(both)
    expect(a.editor.content).toBe(both)
    expect(b.editor.content).toBe(both)
  })

  describe('保存に失敗している間に、相手が 2 回保存する', () => {
    async function failingA() {
      const a = await openTab()
      const b = await openTab()
      await a.type('base')
      await settle()
      const broken = await breakWrites(a)
      await a.type('base A unsaved')
      await b.type('base B1')
      await settle()
      await b.type('base B1 more')
      await settle()
      return { a, b, broken }
    }

    async function expectEverywhere(a: Tab, b: Tab, content: string) {
      await settle()
      for (const text of [await saved(a), a.editor.content, a.shown(), b.editor.content]) {
        expect(text).toBe(content)
      }
    }

    it('失敗が続く間、自分の未保存の内容は画面に残る', async () => {
      const { a } = await failingA()
      expect(a.editor.content).toBe('base A unsaved')
      expect(a.shown()).toBe('base A unsaved')
      await a.type('base A unsaved still')
      await a.offline.flushOfflineWrites()
      await settle()
      expect(a.editor.content).toBe('base A unsaved still')
    })

    it('相手の次の保存の通知で復旧しても、両方の入力が残る', async () => {
      const { a, b, broken } = await failingA()
      broken.mockRestore()
      await b.type('base B1 more and more')
      await expectEverywhere(a, b, 'base A unsaved\n\n---\n\nbase B1 more and more')
    })

    it('自分の次の入力で復旧しても、両方の入力が残る', async () => {
      const { a, b, broken } = await failingA()
      broken.mockRestore()
      await a.type('base A unsaved!')
      await expectEverywhere(a, b, 'base A unsaved!\n\n---\n\nbase B1 more')
    })

    it('背景化・離脱の flush で復旧しても、両方の入力が残る', async () => {
      const { a, b, broken } = await failingA()
      broken.mockRestore()
      await a.offline.flushOfflineWrites()
      await expectEverywhere(a, b, 'base A unsaved\n\n---\n\nbase B1 more')
    })

    it('相手の 2 回目の通知より先に書き直しても、2 回目の内容が消えない', async () => {
      vi.stubGlobal('BroadcastChannel', undefined)
      const a = await openTab()
      const b = await openTab()
      const broken = await breakWrites(a)
      await a.type('A unsaved')
      await b.type('B1')
      // 1 回目の通知だけが届いている
      a.offline.holdIncomingOfflineLeaf((await a.offline.readOfflineLeaf())!)
      await b.type('B1 more')
      broken.mockRestore()
      await a.offline.flushOfflineWrites()
      await settle()
      expect(await saved(a)).toBe('A unsaved\n\n---\n\nB1 more')
    })

    it('相手の内容を反映した直後の保存が失敗しても、次の相手の保存で自分の入力が消えない', async () => {
      vi.stubGlobal('BroadcastChannel', undefined)
      const a = await openTab()
      const b = await openTab()
      await b.type('B1')
      const record = (await a.offline.readOfflineLeaf())!
      const broken = await breakWrites(a)
      // 失敗が分かる前に、相手の内容を反映する
      const writing = a.type('A typed')
      a.offline.holdIncomingOfflineLeaf(record)
      const merged = a.offline.releaseIncomingOfflineLeaf(leaf('A typed'))!.leaf.content
      a.core.offlineLeafStore.value = { ...a.core.offlineLeafStore.value, content: merged }
      await writing
      await settle()
      await b.type('B1 more')
      a.offline.holdIncomingOfflineLeaf((await b.offline.readOfflineLeaf())!)
      broken.mockRestore()
      await a.offline.flushOfflineWrites()
      await settle()
      expect(await saved(a)).toContain('A typed')
      expect(await saved(a)).toContain('B1 more')
    })
  })

  it('通知が届かなくても、失敗した内容の書き直しは新しい内容を上書きしない', async () => {
    vi.stubGlobal('BroadcastChannel', undefined)
    const a = await openTab()
    const b = await openTab()
    const broken = await breakWrites(a)
    await a.type('A unsaved')
    broken.mockRestore()
    await b.type('newer from B')
    // 背景化・離脱の flush
    await a.offline.flushOfflineWrites()
    await settle()
    const both = 'A unsaved\n\n---\n\nnewer from B'
    expect(await saved(b)).toBe(both)
    expect(a.editor.content).toBe(both)
    // 合わせた後の入力は普通に保存する
    await a.type(`${both}!`)
    expect(await saved(b)).toBe(`${both}!`)
  })

  it('保存に失敗しても、成功した後の次の失敗はもう一度知らせる', async () => {
    const a = await openTab()
    for (let i = 0; i < 2; i++) {
      const broken = await breakWrites(a)
      await a.type(`failed ${i}`)
      broken.mockRestore()
      await a.type(`ok ${i}`)
    }
    expect(toast).toHaveBeenCalledTimes(2)
    expect(await saved(a)).toBe('ok 1')
  })

  it('開いているタブがあるときに移行が追記したら、そのタブも読み直す（Web Locks なし）', async () => {
    const a = await openTab()
    const open = indexedDB.open('agasteer/db/owner__a', 2)
    open.onupgradeneeded = () => void open.result.createObjectStore('offline', { keyPath: 'id' })
    const db = await new Promise<IDBDatabase>((r) => (open.onsuccess = () => r(open.result)))
    const tx = db.transaction('offline', 'readwrite')
    tx.objectStore('offline').put(leaf('legacy memo'))
    await new Promise((r) => (tx.oncomplete = r))
    db.close()
    const b = await openTab()
    await settle()
    expect(b.shown()).toBe('legacy memo')
    expect(a.editor.content).toBe('legacy memo')
    await a.type('legacy memo + A')
    expect(await saved(b)).toBe('legacy memo + A')
  })

  it('一部の旧 DB を移せなかったら知らせる', async () => {
    const original = indexedDB.open.bind(indexedDB)
    const made = original('agasteer/db/owner__broken', 1)
    await new Promise((r) => (made.onsuccess = r))
    made.result.close()
    vi.spyOn(indexedDB, 'open').mockImplementation((name: string, version?: number) => {
      if (name === 'agasteer/db/owner__broken') throw new Error('corrupt')
      return original(name, version)
    })
    const a = await openTab()
    expect(a.loader.isOfflineLeafAvailable()).toBe(true)
    expect(toast).toHaveBeenCalledWith('toast.offlineLeafMigrationIncomplete', 'error')
  })
})
