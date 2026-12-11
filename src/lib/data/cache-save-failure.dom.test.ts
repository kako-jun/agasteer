// @vitest-environment jsdom
/**
 * #321: キャッシュ（IndexedDB）の保存に失敗すると、中身が古いまま最後の同期コミットだけが進みうる。
 * 再起動後に、保存できなかった分を「手元で削除」と扱わないよう、失敗を localStorage に記録する。
 */
import { asRepoKeyForTest } from '../sync/sync-target'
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

/** このタブ・永続の状態の組（pulledOnce, cacheBroken） */
const COMPLETE = { pulledOnce: true, cacheBroken: false }
const UNKNOWN = { pulledOnce: false, cacheBroken: false }
const BROKEN = { pulledOnce: true, cacheBroken: true }
const BROKEN_NEVER_PULLED = { pulledOnce: false, cacheBroken: true }

type Seed = { pulledOnce?: boolean; cacheBroken?: boolean }

function seed(record: Seed = {}, repoName = REPO): void {
  localStorage.setItem(
    'agasteer',
    JSON.stringify({
      settings: { repoName },
      globalState: {},
      byRepo: {
        [REPO]: {
          isDirty: true,
          cacheBroken: record.cacheBroken,
          // 永続の記録は世代つき（#332 D）
          ...(record.pulledOnce ? { pulledGen: 2 } : {}),
        },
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

const record = () => storage.getPersistedCacheState(asRepoKeyForTest(REPO))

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
    ['そろっている', COMPLETE, BROKEN],
    ['欠けうる', BROKEN, BROKEN],
    ['記録なし', {}, BROKEN_NEVER_PULLED],
    ['記録なしで欠けうる', BROKEN_NEVER_PULLED, BROKEN_NEVER_PULLED],
  ])(
    '%sキャッシュは cacheBroken を立て、pulledOnce は変えず、失敗は呼び出し元へ返す',
    async (_l, before, after) => {
      seed(before)
      await storage.setCurrentRepo(asRepoKeyForTest(REPO))
      failWrites(storeName)
      await expect(save(storage)).rejects.toBeTruthy()
      expect(record()).toEqual(after)
    }
  )

  it('成功した保存は記録に触れない（下ろすのは全件を保存し直せたとき）', async () => {
    seed(BROKEN)
    await storage.setCurrentRepo(asRepoKeyForTest(REPO))
    await save(storage)
    expect(record()).toEqual(BROKEN)
  })
})

describe('記録するリポと、記録の書き込みの失敗', () => {
  it('設定のリポ名が先に切り替わっていても、開いている DB のリポに記録する', async () => {
    seed(COMPLETE, 'o/other')
    await storage.setCurrentRepo(asRepoKeyForTest(REPO))
    failWrites('leaves')
    await expect(storage.saveLeaves([leaf])).rejects.toBeTruthy()
    expect(record()).toEqual(BROKEN)
    expect(storage.getPersistedCacheState(asRepoKeyForTest('o/other'))).toEqual(UNKNOWN)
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

  it.each([
    ['そろっているキャッシュ', COMPLETE, BROKEN],
    ['Push で保存し直した記録なしのキャッシュ', UNKNOWN, BROKEN_NEVER_PULLED],
  ])(
    'localStorage が満杯でも、%sは欠けうるにできる（false が true になり値が短くなる）',
    async (_label, before, after) => {
      seed(before)
      // アプリが一度書いた形（既定値を含む）にしてから満杯にする
      storage.setPersistedCacheBroken(asRepoKeyForTest(REPO), false)
      await storage.setCurrentRepo(asRepoKeyForTest(REPO))
      failWrites('leaves')
      fillLocalStorage()
      await expect(storage.saveLeaves([leaf])).rejects.toBeTruthy()
      expect(record()).toEqual(after)
    }
  )

  it('キーがまだ無いキャッシュは満杯だと書けないが、保存の失敗はそのまま返り、記録なしのまま', async () => {
    seed()
    storage.setPersistedDirtyFlag(true)
    await storage.setCurrentRepo(asRepoKeyForTest(REPO))
    failWrites('leaves')
    fillLocalStorage()
    await expect(storage.saveLeaves([leaf])).rejects.toBeTruthy()
    expect(record()).toEqual(UNKNOWN)
  })
})
