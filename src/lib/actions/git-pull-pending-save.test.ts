/**
 * #332 E: Pull の途中で第 1 優先リーフを編集し、その後 Pull が失敗した場合に、
 * 残っていたデバウンス保存がキャッシュを壊さないこと。
 *
 * git-pull.ts / stores / storage.ts は実物を fake-indexeddb 上で動かす。
 * 置き換えるのは GitHub API・UI・app-state だけ。
 */

import { asRepoKeyForTest } from '../sync/sync-target'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { IDBFactory, IDBObjectStore } from 'fake-indexeddb'
import type { Leaf, Note } from '../types'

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

const appState = vi.hoisted(() => ({
  isArchiveLoading: false,
  pendingRepoSync: false,
  pendingRehydrateRepo: null as string | null,
  repoChangePending: false,
  isFirstPriorityFetched: false,
  isLoadingUI: false,
  isPullCompleted: false,
  selectedIndexLeft: 0,
  selectedIndexRight: 0,
  loadingLeafIds: new Set<string>(),
  leafSkeletonMap: new Map(),
}))
const executePull = vi.hoisted(() => vi.fn())

vi.mock('../app-state.svelte', () => ({
  appState,
  appActions: {
    restoreStateFromUrl: vi.fn(async () => {}),
    pushToGitHub: vi.fn(),
    resetLeafStats: vi.fn(),
    rebuildLeafStats: vi.fn(),
  },
}))
vi.mock('../api', () => ({
  executePull,
  translateGitHubMessage: (m: string) => m,
  canSync: () => ({ canPull: true, canPush: true }),
}))
vi.mock('../ui', () => ({ showPullToast: vi.fn() }))
vi.mock('./conflict-resolve', () => ({
  resolveConflict: vi.fn(async () => 'pull'),
  forgetNotifiedMergeFailure: vi.fn(),
}))
vi.mock('../i18n', async () => {
  const { readable } = await import('svelte/store')
  return { _: readable((k: string) => k) }
})
vi.mock('../navigation', () => ({ getPriorityFromUrl: () => undefined }))

const REPO = 'owner/a'

const note: Note = { id: 'n1', name: 'Note', order: 0 }
const makeLeaf = (id: string, content: string, order: number): Leaf => ({
  id,
  title: id,
  noteId: 'n1',
  content,
  order,
  updatedAt: 1,
})
const cachedLeaves = [makeLeaf('l1', 'one', 0), makeLeaf('l2', 'two', 1)]

async function load() {
  vi.resetModules()
  const storage = await import('../data/storage')
  const stores = await import('../stores')
  const { pullFromGitHub } = await import('./git-pull')
  stores.settings.value = { ...stores.settings.value, token: 't', repoName: REPO }
  await storage.setCurrentRepo(asRepoKeyForTest(REPO))
  await storage.saveNotes([note])
  await storage.saveLeaves(cachedLeaves)
  return { storage, stores, pullFromGitHub }
}
type Modules = Awaited<ReturnType<typeof load>>

/** 第 1 優先リーフ l1 だけが届き、そこをユーザーが編集してから Pull が終わる */
function pullThatEditsThenEnds(m: Modules, message: string, success = false) {
  executePull.mockImplementation(async (_settings: unknown, options: any) => {
    options.onStructure([note], { version: 1, notes: {}, leaves: {}, pushCount: 2 }, [])
    options.onLeaf(makeLeaf('l1', 'one', 0))
    options.onPriorityComplete()
    m.stores.mutateLeavesItem('l1', { content: 'edited during pull', updatedAt: 2 })
    if (success) options.onLeaf(makeLeaf('l2', 'two', 1))
    return {
      success,
      message,
      variant: success ? 'success' : 'error',
      notes: success ? [note] : [],
      leaves: success ? cachedLeaves.map((l) => ({ ...l })) : [],
      metadata: { version: 1, notes: {}, leaves: {}, pushCount: 2 },
    }
  })
}

const cache = async (m: Modules) =>
  (await m.storage.loadLeaves()).map((l) => `${l.id}:${l.content}`).sort()

/** デバウンス（1 秒）が発火するのを待つ */
const waitDebounce = () => new Promise((resolve) => setTimeout(resolve, 1200))

// 初回のモジュール変換（数秒かかる）を、最初のテストの時間制限に含めない
beforeAll(async () => {
  await import('./git-pull')
}, 60_000)

beforeEach(() => {
  backing.clear()
  backing.set(
    'agasteer',
    JSON.stringify({
      settings: { token: 't', repoName: REPO },
      globalState: {},
      byRepo: {},
      v131Migrated: true,
    })
  )
  ;(globalThis as any).indexedDB = new IDBFactory()
  Object.assign(appState, { isFirstPriorityFetched: false, isPullCompleted: false })
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('Pull 中の編集と、失敗後に残ったデバウンス保存 (#332 E)', () => {
  it('pullIncomplete: 次回用に保存した部分キャッシュと編集を、空の保存で消さない', async () => {
    const m = await load()
    pullThatEditsThenEnds(m, 'github.pullIncomplete')
    await m.pullFromGitHub(false, undefined, { status: 'check_failed' } as any)
    await waitDebounce()
    await m.stores.flushPendingSaves()
    expect(await cache(m)).toEqual(['l1:edited during pull'])
  })

  it.each([
    ['起動時の Pull', true],
    ['通常の Pull', false],
  ])('%s が失敗: 書き戻したバックアップを部分的なストアで置き換えない', async (_n, initial) => {
    const m = await load()
    pullThatEditsThenEnds(m, 'github.networkError')
    await m.pullFromGitHub(initial, undefined, { status: 'check_failed' } as any)
    await waitDebounce()
    await m.stores.flushPendingSaves()
    expect(await cache(m)).toEqual(['l1:one', 'l2:two'])
  })

  it('Pull が成功: Pull 中の編集を含む全件がキャッシュに残る', async () => {
    const m = await load()
    pullThatEditsThenEnds(m, 'github.pullOk', true)
    await m.pullFromGitHub(false, undefined, { status: 'check_failed' } as any)
    await waitDebounce()
    await m.stores.flushPendingSaves()
    expect(await cache(m)).toEqual(['l1:edited during pull', 'l2:two'])
  })

  it('通常の Pull が失敗: バックアップを復元できたら編集のロックを解除する', async () => {
    const m = await load()
    pullThatEditsThenEnds(m, 'github.networkError')
    await m.pullFromGitHub(false, undefined, { status: 'check_failed' } as any)
    expect(appState.isFirstPriorityFetched).toBe(true)
    expect(m.stores.leaves.value.map((l) => l.id).sort()).toEqual(['l1', 'l2'])
  })

  it('通常の Pull が失敗して復元もできない: 部分的なストアはロックしたままにする', async () => {
    const m = await load()
    pullThatEditsThenEnds(m, 'github.networkError')
    const put = IDBObjectStore.prototype.put
    const impl = executePull.getMockImplementation()!
    executePull.mockImplementation(async (...args: unknown[]) => {
      const result = await impl(...args)
      // 保留保存は通し、その後の書き戻し（全件）だけを失敗させる
      vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
        this: IDBObjectStore,
        value: any,
        key?: IDBValidKey
      ) {
        if (value?.id === 'l2') throw new Error('quota')
        return put.call(this, value, key)
      })
      return result
    })
    await m.pullFromGitHub(false, undefined, { status: 'check_failed' } as any).catch(() => {})
    expect(appState.isFirstPriorityFetched).toBe(false)
  })

  it('起動時の Pull が失敗: 部分的なストアを編集できるまま残さない', async () => {
    const m = await load()
    pullThatEditsThenEnds(m, 'github.networkError')
    await m.pullFromGitHub(true, undefined, { status: 'check_failed' } as any)
    expect(appState.isFirstPriorityFetched).toBe(false)
  })

  it('Pull 開始直前の未保存の編集も、失敗時に戻すバックアップに入る', async () => {
    const m = await load()
    m.stores.leaves.value = cachedLeaves.map((l) => ({ ...l }))
    m.stores.notes.value = [note]
    // デバウンスが発火する前に Pull を始める
    m.stores.mutateLeavesItem('l2', { content: 'edited just before pull', updatedAt: 2 })
    executePull.mockResolvedValue({
      success: false,
      message: 'github.networkError',
      variant: 'error',
      notes: [],
      leaves: [],
      metadata: { version: 1, notes: {}, leaves: {}, pushCount: 2 },
    })
    await m.pullFromGitHub(false, undefined, { status: 'check_failed' } as any)
    await waitDebounce()
    expect(await cache(m)).toEqual(['l1:one', 'l2:edited just before pull'])
  })

  it('Pull 開始前の保存が失敗して保留に戻っても、クリア後の空のストアで書かない', async () => {
    const m = await load()
    m.stores.leaves.value = cachedLeaves.map((l) => ({ ...l }))
    m.stores.notes.value = [note]
    m.stores.mutateLeavesItem('l2', { content: 'edited just before pull', updatedAt: 2 })
    executePull.mockResolvedValue({
      success: false,
      message: 'github.networkError',
      variant: 'error',
      notes: [],
      leaves: [],
      metadata: { version: 1, notes: {}, leaves: {}, pushCount: 2 },
    })
    // Pull 開始前の保存（1 回目）だけ失敗させる
    const put = IDBObjectStore.prototype.put
    let failed = false
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
      this: IDBObjectStore,
      value: any,
      key?: IDBValidKey
    ) {
      if (!failed && value?.id === 'l2') {
        failed = true
        throw new Error('quota')
      }
      return put.call(this, value, key)
    })
    await m.pullFromGitHub(false, undefined, { status: 'check_failed' } as any)
    await waitDebounce()
    await m.stores.flushPendingSaves()
    // 失敗した編集は戻せないが、キャッシュは空にならず、Pull 前の内容に戻る
    expect(await cache(m)).toEqual(['l1:one', 'l2:two'])
  })
})
