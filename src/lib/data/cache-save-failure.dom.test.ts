// @vitest-environment jsdom
/**
 * #321: キャッシュ（IndexedDB）の保存に失敗すると、中身が古いまま最後の同期コミットだけが進みうる。
 * 再起動後に、保存できなかった分を「手元で削除」と扱わないよう、失敗を localStorage に記録する。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { IDBFactory, IDBObjectStore } from 'fake-indexeddb'

type Storage = typeof import('./storage')

const REPO = 'o/r'
const note = { id: 'n1', name: 'Work', order: 0 }
const leaf = { id: 'a', noteId: 'n1', title: 'Todo', content: 'x', updatedAt: 1, order: 0 }

const SAVES: [string, string, (s: Storage) => Promise<void>][] = [
  ['ノート', 'notes', (s) => s.saveNotes([note])],
  ['リーフ', 'leaves', (s) => s.saveLeaves([leaf])],
  ['アーカイブのノート', 'archiveNotes', (s) => s.saveArchiveNotes([note])],
  ['アーカイブのリーフ', 'archiveLeaves', (s) => s.saveArchiveLeaves([leaf])],
]

let storage: Storage

function seed(record?: unknown, repoName = REPO): void {
  localStorage.setItem(
    'agasteer',
    JSON.stringify({
      settings: { repoName },
      globalState: {},
      byRepo: {
        [REPO]: { isDirty: true, ...(record === undefined ? {} : { cacheIncomplete: record }) },
      },
    })
  )
}

/** 指定した store への書き込みを、容量不足として失敗させる */
function failWrites(storeName: string): void {
  const put = IDBObjectStore.prototype.put
  vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
    this: IDBObjectStore,
    ...args
  ) {
    if (this.name === storeName) throw new DOMException('full', 'QuotaExceededError')
    return put.apply(this, args)
  })
}

const record = () => storage.getPersistedCacheIncomplete(REPO)

beforeEach(async () => {
  localStorage.clear()
  vi.stubGlobal('indexedDB', new IDBFactory())
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.resetModules()
  storage = await import('./storage')
})

afterEach(() => {
  storage.closeCurrentRepoDb()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe.each(SAVES)('%sの保存の失敗', (_label, storeName, save) => {
  it.each([
    [false, true],
    [true, true],
    [undefined, 'noRecord'],
    ['noRecord', 'noRecord'],
  ])('記録が %s なら %s にし、失敗は呼び出し元へ返す', async (before, after) => {
    seed(before)
    await storage.setCurrentRepo(REPO)
    failWrites(storeName)
    await expect(save(storage)).rejects.toBeTruthy()
    expect(record()).toBe(after)
  })

  it('成功した保存は記録に触れない（解くのは全件を保存し直せたとき）', async () => {
    seed(true)
    await storage.setCurrentRepo(REPO)
    await save(storage)
    expect(record()).toBe(true)
  })
})

describe('記録するリポと、記録の書き込みの失敗', () => {
  it('設定のリポ名が先に切り替わっていても、開いている DB のリポに記録する', async () => {
    seed(false, 'o/other')
    await storage.setCurrentRepo(REPO)
    failWrites('leaves')
    await expect(storage.saveLeaves([leaf])).rejects.toBeTruthy()
    expect(record()).toBe(true)
    expect(storage.getPersistedCacheIncomplete('o/other')).toBeUndefined()
  })

  /** localStorage が満杯: 保存済みより長い値は書けず、同じか短い値は書ける */
  function fillLocalStorage(): void {
    const setItem = Storage.prototype.setItem
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: globalThis.Storage,
      key,
      value
    ) {
      if (value.length > (this.getItem(key)?.length ?? 0)) {
        throw new DOMException('quota', 'QuotaExceededError')
      }
      setItem.call(this, key, value)
    })
  }

  it('localStorage が満杯でも、そろっている記録は「欠けうる」にできる（値が短くなる）', async () => {
    seed(false)
    // アプリが一度書いた形（既定値を含む）にしてから満杯にする
    storage.setPersistedCacheIncomplete(REPO, false)
    await storage.setCurrentRepo(REPO)
    failWrites('leaves')
    fillLocalStorage()
    await expect(storage.saveLeaves([leaf])).rejects.toBeTruthy()
    expect(record()).toBe(true)
  })

  it('記録を書けなくても、保存の失敗はそのまま返り、記録なしは記録なしのまま', async () => {
    seed(undefined)
    storage.setPersistedDirtyFlag(true)
    await storage.setCurrentRepo(REPO)
    failWrites('leaves')
    fillLocalStorage()
    await expect(storage.saveLeaves([leaf])).rejects.toBeTruthy()
    expect(record()).toBeUndefined()
  })
})
