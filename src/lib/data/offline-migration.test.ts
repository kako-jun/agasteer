/**
 * #325: 旧保存先（per-repo DB の offline store）からの移行。
 * 期間限定の移行コードのテスト（削除予定: 2027-03-01 以降、offline-migration.ts と一緒に消す）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { IDBDatabase as FakeDatabase, IDBFactory, IDBObjectStore } from 'fake-indexeddb'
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

const A = 'agasteer/db/owner__a'
const B = 'agasteer/db/owner__b'
const C = 'agasteer/db/owner__c'

/** 1 つのタブ（モジュールを読み直す） */
async function load() {
  vi.resetModules()
  return {
    offline: await import('./offline-storage'),
    migration: await import('./offline-migration'),
  }
}
type Tab = Awaited<ReturnType<typeof load>>

const leaf = (content: string, updatedAt = 1, extra: Partial<Leaf> = {}): Leaf => ({
  id: '__offline__',
  title: 'Offline',
  noteId: '',
  content,
  order: -1,
  updatedAt,
  ...extra,
})

const req = <T>(r: IDBRequest<T>) =>
  new Promise<T>((resolve, reject) => {
    r.onsuccess = () => resolve(r.result)
    r.onerror = () => reject(r.error)
  })

/** 旧版の形式の per-repo DB を作る（offline 以外のキャッシュも入れる） */
async function seedLegacy(name: string, record: Leaf | null): Promise<void> {
  const open = indexedDB.open(name, 2)
  open.onupgradeneeded = () => {
    open.result.createObjectStore('leaves', { keyPath: 'id' })
    open.result.createObjectStore('offline', { keyPath: 'id' })
  }
  const db = await req(open)
  const tx = db.transaction(['leaves', 'offline'], 'readwrite')
  tx.objectStore('leaves').put({ id: 'cached', content: 'cache' })
  if (record) tx.objectStore('offline').put(record)
  await new Promise<void>((resolve) => (tx.oncomplete = () => resolve()))
  db.close()
}

async function legacy(name: string) {
  const db = await req(indexedDB.open(name))
  const tx = db.transaction(['leaves', 'offline'])
  const [offline, leaves] = await Promise.all([
    req(tx.objectStore('offline').get('__offline__')),
    req(tx.objectStore('leaves').getAll()),
  ])
  db.close()
  return { offline: (offline as Leaf | undefined)?.content ?? null, cached: leaves.length }
}

const moved = async (tab: Tab) => await tab.offline.readOfflineLeaf()

/**
 * このテストで使う範囲の Web Locks（排他・共有・ifAvailable・待ち行列）。
 * navigator.locks の有無は Node の版で違うので、実行環境のものは使わない。
 */
function createLockManager() {
  type Mode = 'shared' | 'exclusive'
  let held: { mode: Mode; count: number } | null = null
  const waiting: { mode: Mode; grant: () => void }[] = []
  const compatible = (mode: Mode) => !held || (mode === 'shared' && held.mode === 'shared')

  function drain(): void {
    while (waiting.length > 0 && compatible(waiting[0].mode)) waiting.shift()!.grant()
  }

  /** このテストのロック名は 1 つだけなので、名前は区別しない */
  function request(
    options: { mode?: Mode; ifAvailable?: boolean },
    callback: (lock: unknown) => unknown
  ): Promise<unknown> {
    const mode = options.mode ?? 'exclusive'
    return new Promise((resolve, reject) => {
      const grant = () => {
        held = { mode, count: (held?.count ?? 0) + 1 }
        Promise.resolve()
          .then(() => callback({ mode }))
          .finally(() => {
            if (--held!.count === 0) held = null
            drain()
          })
          .then(resolve, reject)
      }
      if (waiting.length === 0 && compatible(mode)) grant()
      else if (options.ifAvailable) {
        Promise.resolve()
          .then(() => callback(null))
          .then(resolve, reject)
      } else waiting.push({ mode, grant })
    })
  }

  /** タブ 1 つ分。close() で、そのタブが持つロックを手放す */
  async function openTab() {
    const tab = await load()
    let close!: () => void
    const closed = new Promise<void>((resolve) => (close = resolve))
    const locks = {
      request: (_name: string, options: object, callback: (lock: unknown) => unknown) =>
        request(options, (lock) => Promise.race([callback(lock), closed])),
    }
    return {
      ...tab,
      close,
      migrate: () => {
        // 移行は呼び出しの先頭で navigator.locks を読むので、直前に差し替える
        vi.stubGlobal('navigator', { locks })
        return tab.migration.migrateLegacyOfflineLeaves()
      },
    }
  }

  return { openTab }
}

beforeEach(() => {
  backing.clear()
  ;(globalThis as any).indexedDB = new IDBFactory()
  vi.stubGlobal('navigator', {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('旧保存先からの移行', () => {
  it('全 per-repo DB の内容を新しい順につなげ、旧レコードだけを消す', async () => {
    await seedLegacy(A, leaf('# Offline\n\nfrom A', 10))
    await seedLegacy(B, leaf('# Offline\n\nfrom B', 20))
    const tab = await load()
    await tab.migration.migrateLegacyOfflineLeaves()
    expect((await moved(tab))?.content).toBe('# Offline\n\nfrom B\n\n---\n\n# Offline\n\nfrom A')
    expect((await moved(tab))?.updatedAt).toBe(20)
    expect(await legacy(A)).toEqual({ offline: null, cached: 1 })
    expect(await legacy(B)).toEqual({ offline: null, cached: 1 })
  })

  it('初期文言だけ・空の内容と、完全に同じ内容は重ねない', async () => {
    await seedLegacy(A, leaf('# Offline\n\n', 30))
    await seedLegacy(B, leaf('same', 20))
    await seedLegacy(C, leaf('same', 10))
    await seedLegacy('agasteer/db/o', leaf('', 5))
    const tab = await load()
    await tab.migration.migrateLegacyOfflineLeaves()
    expect((await moved(tab))?.content).toBe('same')
    for (const name of [A, B, C]) expect((await legacy(name)).offline).toBeNull()
  })

  it('初期文言だけなら移行先のレコードを作らず、旧レコードは消す', async () => {
    await seedLegacy(A, leaf('# Offline\n\n'))
    const tab = await load()
    await tab.migration.migrateLegacyOfflineLeaves()
    expect(await moved(tab)).toBeNull()
    expect((await legacy(A)).offline).toBeNull()
  })

  it('バッジは本文が初期文言だけのレコードからも引き継ぎ、最も新しいものを採る', async () => {
    await seedLegacy(A, leaf('memo', 10, { badgeIcon: 'old', badgeColor: 'blue' }))
    await seedLegacy(B, leaf('# Offline\n\n', 20, { badgeIcon: 'new', badgeColor: 'red' }))
    const tab = await load()
    await tab.migration.migrateLegacyOfflineLeaves()
    expect(await moved(tab)).toMatchObject({ content: 'memo', badgeIcon: 'new', badgeColor: 'red' })
  })

  it('移行先に内容があれば上書きせず、後ろに足す。移行先のバッジを残す', async () => {
    await seedLegacy(A, leaf('legacy', 99, { badgeIcon: 'old', badgeColor: 'blue' }))
    const tab = await load()
    await tab.offline.writeOfflineLeaf(leaf('current', 1, { badgeIcon: 'cur', badgeColor: 'g' }))
    await tab.migration.migrateLegacyOfflineLeaves()
    expect(await moved(tab)).toMatchObject({
      content: 'current\n\n---\n\nlegacy',
      badgeIcon: 'cur',
    })
  })

  it('移行先の保存が完了しなければ旧レコードを残して失敗し、次の実行で移る', async () => {
    await seedLegacy(A, leaf('precious'))
    const tab = await load()
    const put = IDBObjectStore.prototype.put
    const broken = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
      this: IDBObjectStore,
      value: any,
      key?: IDBValidKey
    ) {
      // 本文は書けて記録で失敗する: 同じ transaction なので両方とも取り消される
      if (value?.id === '__legacy-migration__') throw new Error('quota')
      return put.call(this, value, key)
    })
    await expect(tab.migration.migrateLegacyOfflineLeaves()).rejects.toThrow()
    expect((await legacy(A)).offline).toBe('precious')
    expect(await moved(tab)).toBeNull()
    broken.mockRestore()
    await tab.migration.migrateLegacyOfflineLeaves()
    expect((await moved(tab))?.content).toBe('precious')
    expect((await legacy(A)).offline).toBeNull()
  })

  it('transaction の complete 前に中断されたら、旧レコードを消さない', async () => {
    await seedLegacy(A, leaf('precious'))
    const tab = await load()
    const put = IDBObjectStore.prototype.put
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
      this: IDBObjectStore,
      value: any,
      key?: IDBValidKey
    ) {
      const request = put.call(this, value, key)
      if (value?.id === '__legacy-migration__') {
        // put の成功後、commit の前に中断する
        request.addEventListener('success', () => this.transaction.abort())
      }
      return request
    })
    await expect(tab.migration.migrateLegacyOfflineLeaves()).rejects.toThrow()
    expect((await legacy(A)).offline).toBe('precious')
    expect(await moved(tab)).toBeNull()
  })

  it('移行先へ保存した後、旧レコードを消せないまま再起動しても二重にならない', async () => {
    await seedLegacy(A, leaf('once'))
    const remove = IDBObjectStore.prototype.delete
    const broken = vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementation(() => {
      throw new Error('killed before delete')
    })
    const first = await load()
    await first.migration.migrateLegacyOfflineLeaves()
    expect((await legacy(A)).offline).toBe('once')
    // その後に利用者が移行先を編集する
    await first.offline.writeOfflineLeaf(leaf('once, then edited', 50))
    broken.mockRestore()
    expect(IDBObjectStore.prototype.delete).toBe(remove)
    const second = await load()
    await second.migration.migrateLegacyOfflineLeaves()
    await second.migration.migrateLegacyOfflineLeaves()
    expect((await moved(second))?.content).toBe('once, then edited')
    expect((await legacy(A)).offline).toBeNull()
  })

  it('複数のタブが同時に実行しても二重にならない（Web Locks がない環境）', async () => {
    await seedLegacy(A, leaf('from A', 10))
    await seedLegacy(B, leaf('from B', 20))
    const one = await load()
    const two = await load()
    await Promise.all([
      one.migration.migrateLegacyOfflineLeaves(),
      two.migration.migrateLegacyOfflineLeaves(),
    ])
    expect((await moved(one))?.content).toBe('from B\n\n---\n\nfrom A')
  })

  it('旧版のタブが移行後に書き直した内容は、次の実行で移す', async () => {
    await seedLegacy(A, leaf('v1', 1))
    await (await load()).migration.migrateLegacyOfflineLeaves()
    await seedLegacy(A, leaf('v2 from an old tab', 2))
    const tab = await load()
    await tab.migration.migrateLegacyOfflineLeaves()
    expect((await moved(tab))?.content).toBe('v1\n\n---\n\nv2 from an old tab')
  })

  it('読んだ後に旧版のタブが書き換えた旧レコードは消さない', async () => {
    await seedLegacy(A, leaf('read'))
    const tab = await load()
    const transaction = FakeDatabase.prototype.transaction
    let changed: Promise<void> | null = null
    vi.spyOn(FakeDatabase.prototype, 'transaction').mockImplementation(function (
      this: IDBDatabase,
      ...args: any[]
    ) {
      // 移行先へ書く直前に、旧版のタブが旧レコードを書き換える
      if (this.name === 'agasteer/offline' && args[1] === 'readwrite' && !changed) {
        changed = seedLegacy(A, leaf('changed'))
      }
      return (transaction as any).apply(this, args)
    })
    await tab.migration.migrateLegacyOfflineLeaves()
    await changed
    expect((await legacy(A)).offline).toBe('changed')
    expect((await moved(tab))?.content).toBe('read')
  })

  it('読めない旧 DB があっても他は移し、読めなかった方は残る', async () => {
    await seedLegacy(A, leaf('from A'))
    await seedLegacy(B, leaf('from B'))
    const original = indexedDB.open.bind(indexedDB)
    const broken = vi.spyOn(indexedDB, 'open').mockImplementation((n: string, v?: number) => {
      if (n === B) throw new Error('corrupt')
      return original(n, v)
    })
    const tab = await load()
    await tab.migration.migrateLegacyOfflineLeaves()
    broken.mockRestore()
    expect((await moved(tab))?.content).toBe('from A')
    expect((await legacy(B)).offline).toBe('from B')
  })

  const logEntries = async (tab: Tab) => {
    const db = await tab.offline.openOfflineDb()
    const store = db.transaction('offline').objectStore('offline')
    return (await req<any>(store.get('__legacy-migration__'))).entries
  }

  it('追記済みの記録は旧本文のコピーを持たない', async () => {
    await seedLegacy(A, leaf('secret memo'))
    const tab = await load()
    await tab.migration.migrateLegacyOfflineLeaves()
    const entries = await logEntries(tab)
    expect(entries[0].contentKey).toMatch(/^sha256:[0-9a-f]{64}$/)
    expect(JSON.stringify(entries)).not.toContain('secret memo')
  })

  it('crypto.subtle がない環境でも移行でき、二重にならない', async () => {
    vi.stubGlobal('crypto', {})
    await seedLegacy(A, leaf('memo'))
    const tab = await load()
    await tab.migration.migrateLegacyOfflineLeaves()
    await seedLegacy(A, leaf('memo'))
    await tab.migration.migrateLegacyOfflineLeaves()
    expect((await moved(tab))?.content).toBe('memo')
    expect((await legacy(A)).offline).toBeNull()
  })

  it('移行先で外したバッジは、旧レコードを消せないまま再実行しても戻らない', async () => {
    await seedLegacy(A, leaf('memo', 1, { badgeIcon: 'star', badgeColor: 'red' }))
    const broken = vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementation(() => {
      throw new Error('killed before delete')
    })
    const tab = await load()
    await tab.migration.migrateLegacyOfflineLeaves()
    await tab.offline.writeOfflineLeaf(leaf('memo', 5, { badgeIcon: '', badgeColor: '' }))
    broken.mockRestore()
    await tab.migration.migrateLegacyOfflineLeaves()
    expect(await moved(tab)).toMatchObject({ content: 'memo', badgeIcon: '' })
  })

  it('列挙 API がない環境では localStorage のリポ名から探し、空の DB を作らない', async () => {
    await seedLegacy(A, leaf('current', 3))
    await seedLegacy(B, leaf('history', 2))
    await seedLegacy(C, leaf('byRepo', 1))
    backing.set(
      'agasteer',
      JSON.stringify({
        settings: { repoName: 'owner/a', repoHistory: ['owner/b', 'owner/never'] },
        globalState: {},
        byRepo: { 'owner/c': { isDirty: false } },
      })
    )
    const databases = indexedDB.databases.bind(indexedDB)
    ;(indexedDB as any).databases = undefined
    const tab = await load()
    await tab.migration.migrateLegacyOfflineLeaves()
    expect((await moved(tab))?.content).toBe('current\n\n---\n\nhistory\n\n---\n\nbyRepo')
    expect((await databases()).map((d) => d.name).sort()).toEqual(
      [A, B, C, 'agasteer/offline'].sort()
    )
  })

  it('旧 DB がなければ何も作らない', async () => {
    const tab = await load()
    await tab.migration.migrateLegacyOfflineLeaves()
    expect(await indexedDB.databases()).toEqual([])
  })

  it('Web Locks: 他に新版のタブがある間は移行せず、閉じた後の起動で移す', async () => {
    const locks = createLockManager()
    const first = await locks.openTab()
    await first.migrate()
    await seedLegacy(A, leaf('written by an old tab'))
    const second = await locks.openTab()
    await second.migrate()
    expect(await moved(second)).toBeNull()
    expect((await legacy(A)).offline).toBe('written by an old tab')
    first.close()
    second.close()
    await new Promise((resolve) => setTimeout(resolve, 0))
    const third = await locks.openTab()
    await third.migrate()
    expect((await moved(third))?.content).toBe('written by an old tab')
  })

  it('Web Locks: 別のタブが移行中なら、終わるまで待ってから戻る', async () => {
    await seedLegacy(A, leaf('being migrated'))
    const locks = createLockManager()
    const first = await locks.openTab()
    const second = await locks.openTab()
    const migrating = first.migrate()
    await second.migrate()
    // 戻った時点で移行は終わっていて、空の内容を読み込まない
    expect((await moved(second))?.content).toBe('being migrated')
    await migrating
  })

  it('navigator.locks がない環境でも移行する', async () => {
    vi.stubGlobal('navigator', undefined)
    await seedLegacy(A, leaf('memo'))
    const tab = await load()
    await tab.migration.migrateLegacyOfflineLeaves()
    expect((await moved(tab))?.content).toBe('memo')
    expect((await legacy(A)).offline).toBeNull()
  })
})
