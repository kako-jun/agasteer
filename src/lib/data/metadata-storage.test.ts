import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { IDBFactory, IDBObjectStore } from 'fake-indexeddb'
import type { Metadata } from '../types'

const backing = new Map<string, string>()
let quota = Number.POSITIVE_INFINITY

const legacy: Metadata = {
  version: 1,
  notes: {},
  leaves: Object.fromEntries(
    Array.from({ length: 100 }, (_, i) => [
      `note/leaf-${i}.md`,
      { id: `leaf-${i}`, updatedAt: 100 + i, order: i },
    ])
  ),
  pushCount: 5,
}

/** 削除した移行処理を一度も通っていない端末の localStorage */
function seedLegacy(): void {
  backing.set(
    'agasteer',
    JSON.stringify({
      settings: { token: '', repoName: 'owner/repo' },
      globalState: { tourShown: true },
      byRepo: { 'owner/repo': { isDirty: true, lastKnownCommitSha: 'old', metadata: legacy } },
    })
  )
}

beforeEach(() => {
  backing.clear()
  quota = Number.POSITIVE_INFINITY
  vi.stubGlobal('indexedDB', new IDBFactory())
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => backing.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (value.length > quota) throw new DOMException('Quota exceeded', 'QuotaExceededError')
      backing.set(key, value)
    },
    removeItem: (key: string) => void backing.delete(key),
  })
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('旧形式の metadata が localStorage に残っている場合', () => {
  it('起動・保存・再読み込みができ、metadata は IndexedDB だけを読み書きする', async () => {
    seedLegacy()
    vi.resetModules()
    const storage = await import('./storage')
    const metadataStorage = await import('./metadata-storage')

    await expect(storage.loadSettings()).resolves.toMatchObject({ repoName: 'owner/repo' })
    expect(await metadataStorage.getPersistedMetadata()).toBeNull()
    expect(storage.getPersistedDirtyFlag()).toBe(true)
    expect(storage.getPersistedCommitSha()).toBe('old')

    storage.setPersistedDirtyFlag(false)
    storage.setPersistedCommitSha('new')
    const saved: Metadata = { version: 1, notes: {}, leaves: {}, pushCount: 6 }
    await metadataStorage.setPersistedMetadata(saved)

    vi.resetModules()
    const reloaded = await import('./storage')
    const reloadedMetadataStorage = await import('./metadata-storage')
    await reloaded.loadSettings()
    expect(await reloadedMetadataStorage.getPersistedMetadata()).toEqual(saved)
    expect(reloaded.getPersistedDirtyFlag()).toBe(false)
    expect(reloaded.getPersistedCommitSha()).toBe('new')
    expect(console.error).not.toHaveBeenCalled()
  })

  it('旧データが容量の大半を占めていても、増分が上限内なら保存でき、metadata の更新は localStorage を増やさない', async () => {
    seedLegacy()
    const seededLength = backing.get('agasteer')!.length
    // 起動後の再直列化で加わる既定の設定値などの分だけ余裕を持たせる
    quota = seededLength + 1000
    vi.resetModules()
    const storage = await import('./storage')
    const metadataStorage = await import('./metadata-storage')
    await storage.loadSettings()

    expect(() => storage.setPersistedDirtyFlag(false)).not.toThrow()
    expect(() => storage.setPersistedCommitSha('a'.repeat(40))).not.toThrow()
    const lengthBefore = backing.get('agasteer')!.length

    await metadataStorage.setPersistedMetadata({ ...legacy, pushCount: 6 })
    expect(backing.get('agasteer')!.length).toBe(lengthBefore)
    expect((await metadataStorage.getPersistedMetadata())?.pushCount).toBe(6)
  })

  it('IndexedDB が開けない場合、旧データは読まず null を返す', async () => {
    seedLegacy()
    vi.stubGlobal('indexedDB', {
      open: () => {
        throw new Error('unavailable')
      },
    })
    vi.resetModules()
    const metadataStorage = await import('./metadata-storage')

    expect(await metadataStorage.getPersistedMetadata()).toBeNull()
  })
})

describe('#295 S1: getPersistedMetadata resilience to a rejected pending write', () => {
  it('still returns the last committed value while a newer write is pending and later rejects', async () => {
    backing.set(
      'agasteer',
      JSON.stringify({
        settings: { token: '', repoName: 'owner/repo' },
        globalState: { tourShown: true },
        byRepo: { 'owner/repo': { isDirty: false } },
      })
    )

    vi.resetModules()
    const storage = await import('./storage')
    const metadataStorage = await import('./metadata-storage')
    await storage.loadSettings()

    const committed: Metadata = { version: 1, notes: {}, leaves: {}, pushCount: 3 }
    await metadataStorage.setPersistedMetadata(committed)
    expect(await metadataStorage.getPersistedMetadata()).toEqual(committed)

    // 次の書き込みだけ失敗させる（put() が同期的に throw する = トランザクションが
    // reject する状況を再現）。
    const putSpy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementationOnce(() => {
      throw new Error('simulated put failure')
    })
    const failing: Metadata = { ...committed, pushCount: 99 }
    const pendingWrite = metadataStorage.setPersistedMetadata(failing)

    // #295 S1修正前: ここで metadataWrites.get(key) の reject がそのまま伝播し、
    // catch節に落ちて null になっていた。
    // 修正後は pending write の reject を握りつぶしてから readMetadata するため、
    // IndexedDB に既にコミット済みの値を正しく返す。
    await expect(metadataStorage.getPersistedMetadata()).resolves.toEqual(committed)

    await expect(pendingWrite).rejects.toThrow('simulated put failure')
    putSpy.mockRestore()

    // 失敗した書き込みはコミットされていないので、最終状態も committed のまま。
    expect(await metadataStorage.getPersistedMetadata()).toEqual(committed)
  })
})
