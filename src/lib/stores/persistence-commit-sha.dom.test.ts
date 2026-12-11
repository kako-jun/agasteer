// @vitest-environment jsdom
/**
 * #332 F: initStoreEffects が、キャッシュの保存で記録する基準コミットの取得元を登録する。
 * 取得元はこのタブのメモリの lastKnownCommitSha。rehydrate 中は null（どのリポの値か確かでない）。
 */
import { asRepoKeyForTest } from '../sync/sync-target'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { IDBFactory } from 'fake-indexeddb'

const REPO = 'o/r'
const X = 'x'.repeat(40)
const Y = 'y'.repeat(40)
const note = { id: 'n1', name: 'Work', order: 0 }

const persisted = () =>
  (JSON.parse(localStorage.getItem('agasteer') ?? '{}').byRepo?.[REPO]?.lastKnownCommitSha ??
    null) as string | null

let dispose: (() => void) | null = null
let storage: typeof import('../data/storage')
let effects: typeof import('./persistence-effects.svelte')
let core: typeof import('./core-state.svelte')

beforeEach(async () => {
  localStorage.clear()
  localStorage.setItem(
    'agasteer',
    JSON.stringify({
      settings: { repoName: REPO },
      globalState: {},
      byRepo: { [REPO]: { lastKnownCommitSha: Y } },
    })
  )
  vi.stubGlobal('indexedDB', new IDBFactory())
  vi.resetModules()
  storage = await import('../data/storage')
  effects = await import('./persistence-effects.svelte')
  core = await import('./core-state.svelte')
  await storage.setCurrentRepo(asRepoKeyForTest(REPO))
})

afterEach(() => {
  dispose?.()
  dispose = null
  effects.setRehydrating(false)
  storage.closeCurrentRepoDb()
  vi.unstubAllGlobals()
})

describe('initStoreEffects の基準コミットの取得元', () => {
  it('キャッシュの保存で、このタブのメモリの基準コミットが記録される', async () => {
    dispose = effects.initStoreEffects()
    // 別のタブが記録した値に戻してから（effect の書き込みを打ち消す）、このタブの保存で書き直す
    core.lastKnownCommitSha.value = X
    await Promise.resolve()
    localStorage.setItem(
      'agasteer',
      JSON.stringify({
        settings: { repoName: REPO },
        globalState: {},
        byRepo: { [REPO]: { lastKnownCommitSha: Y } },
      })
    )
    await storage.saveNotes([note])
    expect(persisted()).toBe(X)
  })

  it('rehydrate 中の保存では、基準コミットを書かない', async () => {
    dispose = effects.initStoreEffects()
    core.lastKnownCommitSha.value = X
    effects.setRehydrating(true)
    await storage.saveNotes([note])
    expect(persisted()).toBe(Y)
  })

  it('停止すると取得元も外れ、書かない', async () => {
    dispose = effects.initStoreEffects()
    core.lastKnownCommitSha.value = X
    dispose()
    dispose = null
    await storage.saveNotes([note])
    expect(persisted()).toBe(Y)
  })
})
