// @vitest-environment jsdom
/**
 * #332 F: キャッシュ（IndexedDB）の内容と、最後に同期したコミット（localStorage）は、
 * 同じ端末の複数タブが別々に書くと食い違う。内容を書いたタブが、その基準も書く。
 * module を別々に import したもの = 別のタブ（IndexedDB と localStorage は共有、メモリは別）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { IDBFactory, IDBObjectStore } from 'fake-indexeddb'
import { asRepoKeyForTest } from '../sync/sync-target'

type Storage = typeof import('./storage')

const REPO = 'o/r'
const OTHER = 'o/s'
const X = 'x'.repeat(40)
const Y = 'y'.repeat(40)
const note = { id: 'n1', name: 'Work', order: 0 }
const leaf = { id: 'a', noteId: 'n1', title: 'Todo', content: 'x', updatedAt: 1, order: 0 }

const SAVES: [string, (s: Storage) => Promise<void>][] = [
  ['ノート', (s) => s.saveNotes([note])],
  ['リーフ', (s) => s.saveLeaves([leaf])],
  ['アーカイブのノート', (s) => s.saveArchiveNotes([note])],
  ['アーカイブのリーフ', (s) => s.saveArchiveLeaves([leaf])],
]

function seed(sha: string | null, repoName = REPO): void {
  localStorage.setItem(
    'agasteer',
    JSON.stringify({
      settings: { repoName },
      globalState: {},
      byRepo: { [REPO]: { lastKnownCommitSha: sha } },
    })
  )
}

/** 1 つのタブ: メモリの基準コミットを返す関数を登録した storage */
async function openTab(memorySha: () => string | null): Promise<Storage> {
  vi.resetModules()
  const tab = await import('./storage')
  tab.setCacheCommitShaSource(memorySha)
  await tab.setCurrentRepo(asRepoKeyForTest(REPO))
  return tab
}

const persisted = (repo = REPO) =>
  (JSON.parse(localStorage.getItem('agasteer') ?? '{}').byRepo?.[repo]?.lastKnownCommitSha ??
    null) as string | null

let opened: Storage[] = []

beforeEach(() => {
  localStorage.clear()
  vi.stubGlobal('indexedDB', new IDBFactory())
  vi.spyOn(console, 'error').mockImplementation(() => {})
  opened = []
})

afterEach(() => {
  for (const t of opened) t.closeCurrentRepoDb()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe.each(SAVES)('%sの保存', (_label, save) => {
  it('保存に成功したら、保存したタブのメモリの基準コミットを記録する（別のタブが書いた記録を置き換える）', async () => {
    seed(Y) // タブ A が Pull して Y を記録した
    const tabB = await openTab(() => X) // タブ B のメモリは X のまま
    opened.push(tabB)
    await save(tabB)
    expect(persisted()).toBe(X)
  })

  it('メモリの基準コミットが null なら、記録を消さない', async () => {
    seed(Y)
    const tab = await openTab(() => null)
    opened.push(tab)
    await save(tab)
    expect(persisted()).toBe(Y)
  })

  it('保存に失敗したら、基準コミットを書かない', async () => {
    seed(Y)
    const tab = await openTab(() => X)
    opened.push(tab)
    const put = IDBObjectStore.prototype.put
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
      this: IDBObjectStore,
      ...args
    ) {
      if (this.name) throw new DOMException('full', 'QuotaExceededError')
      return put.apply(this, args)
    })
    await expect(save(tab)).rejects.toBeTruthy()
    expect(persisted()).toBe(Y)
  })
})

describe('基準コミットの書き込み', () => {
  it('内容の保存が済んでから、基準コミットを取得して書く（内容が先、基準が後）', async () => {
    seed(Y)
    const order: string[] = []
    const tab = await openTab(() => {
      order.push('sha')
      return X
    })
    opened.push(tab)
    const put = IDBObjectStore.prototype.put
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
      this: IDBObjectStore,
      ...args
    ) {
      order.push('put')
      return put.apply(this, args)
    })
    await tab.saveNotes([note])
    expect(order.at(0)).toBe('put')
    expect(order.at(-1)).toBe('sha')
  })

  it('保存の途中で設定のリポが切り替わったら、どちらのリポにも書かない（旧リポのメモリを新リポの記録に書かない）', async () => {
    seed(Y)
    const tab = await openTab(() => X)
    opened.push(tab)
    const saving = tab.saveNotes([note])
    // 保存の完了を待つ間に、設定のリポ名が切り替わる
    localStorage.setItem(
      'agasteer',
      JSON.stringify({
        settings: { repoName: OTHER },
        globalState: {},
        byRepo: { [REPO]: { lastKnownCommitSha: Y } },
      })
    )
    await saving
    expect(persisted(REPO)).toBe(Y)
    expect(persisted(OTHER)).toBeNull()
  })

  it('localStorage に書けなくても、キャッシュの保存は成功のまま', async () => {
    seed(Y)
    const tab = await openTab(() => X)
    opened.push(tab)
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('quota', 'QuotaExceededError')
    })
    await expect(tab.saveNotes([note])).resolves.toBeUndefined()
  })

  it('基準コミットの取得元が未登録なら何も書かない', async () => {
    seed(Y)
    vi.resetModules()
    const tab = await import('./storage')
    opened.push(tab)
    await tab.setCurrentRepo(asRepoKeyForTest(REPO))
    await tab.saveNotes([note])
    expect(persisted()).toBe(Y)
  })
})
