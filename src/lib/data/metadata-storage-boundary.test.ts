/**
 * metadata-storage.ts / storage.ts の境界値・競合・異常系テスト（#295）
 *
 * metadata-storage.test.ts で未カバーの観点を補う。
 * 対象:
 * - 破損した localStorage
 * - getPersistedMetadata/setPersistedMetadata のリポ未設定/未書込/競合/順序/回復/分離
 * - ログ出力（正常系で沈黙）
 * - notes/leaves の日本語・絵文字・サロゲートペアの往復
 */
import { asRepoKeyForTest } from '../sync/sync-target'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { IDBFactory, IDBObjectStore } from 'fake-indexeddb'
import type { Metadata } from '../types'

const backing = new Map<string, string>()

/** localStorage の 'agasteer' キーへ直接 JSON をセットする（localStorage.setItem を経由しない） */
function seedRaw(value: unknown): void {
  backing.set('agasteer', JSON.stringify(value))
}

beforeEach(() => {
  backing.clear()
  vi.stubGlobal('indexedDB', new IDBFactory())
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => backing.get(key) ?? null,
    setItem: (key: string, value: string) => backing.set(key, value),
    removeItem: (key: string) => void backing.delete(key),
  })
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('破損した localStorage', () => {
  it('T5 [異常] 退避キーは1つだけ作られ、本体は既定値に置き換わる', async () => {
    backing.set('agasteer', '{ this is not valid json')
    vi.resetModules()
    const storage = await import('./storage')

    await storage.loadSettings()
    storage.isTourShown()
    storage.getPersistedDirtyFlag()
    await storage.loadSettings()

    const corruptKeys = [...backing.keys()].filter((k) => k.startsWith('agasteer-corrupt-'))
    expect(corruptKeys).toHaveLength(1)
    expect(backing.get(corruptKeys[0])).toBe('{ this is not valid json')
    expect(JSON.parse(backing.get('agasteer')!).byRepo).toEqual({})
  })

  it('既定値への置き換えが失敗しても loadSettings は完了する', async () => {
    backing.set('agasteer', '{ this is not valid json')
    vi.spyOn(globalThis.localStorage, 'setItem').mockImplementation((key, value) => {
      if (key === 'agasteer') throw new DOMException('Write failed', 'QuotaExceededError')
      backing.set(key, value)
    })
    vi.resetModules()
    const storage = await import('./storage')

    await expect(storage.loadSettings()).resolves.toBeDefined()
    expect(console.error).toHaveBeenCalledWith(
      'Failed to reset corrupted localStorage:',
      expect.anything()
    )
  })

  it('退避に失敗した場合は本体の raw を残し、起動でき、次の通常保存で上書きされる', async () => {
    const raw = '{ this is not valid json'
    backing.set('agasteer', raw)
    vi.spyOn(globalThis.localStorage, 'setItem').mockImplementation((key, value) => {
      if (key.startsWith('agasteer-corrupt-')) {
        throw new DOMException('Quota exceeded', 'QuotaExceededError')
      }
      backing.set(key, value)
    })
    vi.resetModules()
    const storage = await import('./storage')

    await expect(storage.loadSettings()).resolves.toMatchObject({ repoName: '' })
    expect(storage.isTourShown()).toBe(false)
    expect(storage.getPersistedDirtyFlag()).toBe(false)
    expect(backing.get('agasteer')).toBe(raw)
    expect([...backing.keys()]).toEqual(['agasteer'])
    expect(console.error).toHaveBeenCalledWith(
      'localStorage parse failed; raw backup failed, "agasteer" not replaced',
      expect.anything()
    )
    expect(console.error).not.toHaveBeenCalledWith(
      expect.stringContaining('raw saved as'),
      expect.anything()
    )

    // 通常の保存は止めないので、ここで raw は失われる
    expect(() => storage.setTourShown(true)).not.toThrow()
    expect(storage.isTourShown()).toBe(true)
    expect(JSON.parse(backing.get('agasteer')!).globalState.tourShown).toBe(true)
  })
})

describe('初回起動（agasteer キーなし）', () => {
  afterEach(() => {
    vi.doUnmock('svelte-i18n')
  })

  it.each([
    ['ja-JP', 'ja'],
    ['fr-FR', 'en'],
  ])(
    'ブラウザの locale %s では locale=%s の既定値を返し、agasteer キーは作らない',
    async (browserLocale, expected) => {
      vi.doMock('svelte-i18n', () => ({ getLocaleFromNavigator: () => browserLocale }))
      vi.resetModules()
      const storage = await import('./storage')

      await expect(storage.loadSettings()).resolves.toEqual({
        ...storage.defaultSettings,
        locale: expected,
      })
      expect(backing.has('agasteer')).toBe(false)
    }
  )
})

describe('getPersistedMetadata/setPersistedMetadata: 未設定・同値分割・競合・回復・分離', () => {
  it('T6 [未設定] repoName空の場合、getPersistedMetadataはnull、setPersistedMetadataはIndexedDBに触れずresolveする', async () => {
    seedRaw({
      settings: { token: '', repoName: '' },
      globalState: { tourShown: true },
      byRepo: {},
    })
    vi.resetModules()
    const metadataStorage = await import('./metadata-storage')

    const openSpy = vi.spyOn(globalThis.indexedDB, 'open')

    await expect(metadataStorage.getPersistedMetadata()).resolves.toBeNull()
    const dummy: Metadata = { version: 1, notes: {}, leaves: {}, pushCount: 1 }
    await expect(metadataStorage.setPersistedMetadata(dummy)).resolves.toBeUndefined()

    expect(openSpy).not.toHaveBeenCalled()
  })

  it('T7 [同値分割] repoName設定済みだが未書込のリポではgetPersistedMetadataがnull', async () => {
    seedRaw({
      settings: { token: '', repoName: 'owner/unwritten' },
      globalState: { tourShown: true },
      byRepo: {},
    })
    vi.resetModules()
    const metadataStorage = await import('./metadata-storage')

    expect(await metadataStorage.getPersistedMetadata()).toBeNull()
  })

  it('T8 [race] setPersistedMetadata(A)をawaitせず直後にgetPersistedMetadataを呼ぶと、Aが返る', async () => {
    seedRaw({
      settings: { token: '', repoName: 'owner/repo' },
      globalState: { tourShown: true },
      byRepo: { 'owner/repo': { isDirty: false } },
    })
    vi.resetModules()
    const metadataStorage = await import('./metadata-storage')

    const valueA: Metadata = { version: 1, notes: {}, leaves: {}, pushCount: 1 }
    const pendingWrite = metadataStorage.setPersistedMetadata(valueA)
    const result = await metadataStorage.getPersistedMetadata()

    expect(result).toEqual(valueA)
    await pendingWrite
  })

  it('T9 [順序] 同一リポへA→Bを連続でawaitせず発行すると、最終値はB', async () => {
    seedRaw({
      settings: { token: '', repoName: 'owner/repo' },
      globalState: { tourShown: true },
      byRepo: { 'owner/repo': { isDirty: false } },
    })
    vi.resetModules()
    const metadataStorage = await import('./metadata-storage')

    const valueA: Metadata = { version: 1, notes: {}, leaves: {}, pushCount: 1 }
    const valueB: Metadata = { version: 1, notes: {}, leaves: {}, pushCount: 2 }
    const writeA = metadataStorage.setPersistedMetadata(valueA)
    const writeB = metadataStorage.setPersistedMetadata(valueB)
    await Promise.all([writeA, writeB])

    expect(await metadataStorage.getPersistedMetadata()).toEqual(valueB)
  })

  it('T10 [回復] 1回目の書き込みがトランザクション失敗した後も、2回目の書き込みは成功し読み出せる', async () => {
    seedRaw({
      settings: { token: '', repoName: 'owner/repo' },
      globalState: { tourShown: true },
      byRepo: { 'owner/repo': { isDirty: false } },
    })
    vi.resetModules()
    const metadataStorage = await import('./metadata-storage')

    const putSpy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementationOnce(() => {
      throw new Error('simulated put failure')
    })
    const first: Metadata = { version: 1, notes: {}, leaves: {}, pushCount: 1 }
    await expect(metadataStorage.setPersistedMetadata(first)).rejects.toThrow(
      'simulated put failure'
    )
    putSpy.mockRestore()

    const second: Metadata = { version: 1, notes: {}, leaves: {}, pushCount: 2 }
    await metadataStorage.setPersistedMetadata(second)

    expect(await metadataStorage.getPersistedMetadata()).toEqual(second)
  })

  it('T11 [分離] リポBへ切替・書込・flush後にAへ戻ると値は不変で、Bへ戻すと更新値のまま', async () => {
    seedRaw({
      settings: { token: '', repoName: 'owner/repo-a' },
      globalState: { tourShown: true },
      byRepo: {
        'owner/repo-a': { isDirty: false },
        'owner/repo-b': { isDirty: false },
      },
    })
    vi.resetModules()
    const storage = await import('./storage')
    const metadataStorage = await import('./metadata-storage')

    // 実アプリでの repo 切替は必ず「settings.repoName の永続化」と「cachedRepoName
    // の更新」がセットで起きる（saveStorageData 経由、または #295 M1 起動時のように
    // Object.assign 直後に syncRepoNameCache で明示同期）。syncRepoNameCache だけを
    // 呼んで永続値と乖離させるのはテスト側の誤用であり、getPerRepoState 経由で
    // loadStorageData が走った際にキャッシュが永続値へ巻き戻されて別リポの書き込み
    // 先を誤る（実運用では起きない組み合わせ）。ここでは実際の切替と同じく両方を
    // 揃えて更新する。
    function switchRepo(repoKey: string): void {
      const current = JSON.parse(backing.get('agasteer')!)
      current.settings.repoName = repoKey
      backing.set('agasteer', JSON.stringify(current))
      storage.syncRepoNameCache(asRepoKeyForTest(repoKey))
    }

    const valueA: Metadata = { version: 1, notes: {}, leaves: {}, pushCount: 1 }
    await metadataStorage.setPersistedMetadata(valueA)
    await metadataStorage.flushPersistedMetadata()

    switchRepo('owner/repo-b')
    expect(await metadataStorage.getPersistedMetadata()).toBeNull()

    const valueB: Metadata = { version: 1, notes: {}, leaves: {}, pushCount: 2 }
    await metadataStorage.setPersistedMetadata(valueB)
    await metadataStorage.flushPersistedMetadata()

    switchRepo('owner/repo-a')
    expect(await metadataStorage.getPersistedMetadata()).toEqual(valueA)

    switchRepo('owner/repo-b')
    expect(await metadataStorage.getPersistedMetadata()).toEqual(valueB)
  })

  it('T12 [事故再発防止] IndexedDBが開けない状態でもgetPersistedMetadataはnullを返し、setPersistedDirtyFlag/setPersistedCommitShaの保存は成功する', async () => {
    seedRaw({
      settings: { token: '', repoName: 'owner/repo' },
      globalState: { tourShown: true },
      byRepo: { 'owner/repo': { isDirty: false } },
    })
    vi.stubGlobal('indexedDB', {
      open: () => {
        throw new Error('indexedDB unavailable')
      },
    })
    vi.resetModules()
    const storage = await import('./storage')
    const metadataStorage = await import('./metadata-storage')

    expect(await metadataStorage.getPersistedMetadata()).toBeNull()

    expect(() => storage.setPersistedDirtyFlag(true)).not.toThrow()
    expect(storage.getPersistedDirtyFlag()).toBe(true)

    expect(() => storage.setPersistedCommitSha('abc123')).not.toThrow()
    expect(storage.getPersistedCommitSha()).toBe('abc123')
  })
})

describe('ログ出力: 正常系は沈黙', () => {
  it('T13 [ログ/正常系] 初回起動のloadSettingsではconsole.errorが呼ばれない', async () => {
    // 'agasteer' キー無し = 初回起動。正常に完了するはず。
    vi.resetModules()
    const storage = await import('./storage')

    await storage.loadSettings()

    expect(console.error).not.toHaveBeenCalled()
  })
})

describe('i18n: notes/leavesの日本語・絵文字・サロゲートペアの往復', () => {
  it('T14 [i18n] キー・値に日本語・絵文字・サロゲートペアを含むmetadataが読み戻しで完全一致する', async () => {
    const original: Metadata = {
      version: 1,
      notes: {
        'ノート/絵文字🎌フォルダ': {
          id: 'id-日本語-🧑‍💻',
          order: 0,
          badgeIcon: '📁',
          badgeColor: '#123456',
        },
      },
      leaves: {
        'リーフ/サロゲート𝓐対応.md': {
          id: 'leaf-😀-テスト',
          updatedAt: 999,
          order: 2,
          badgeIcon: '📝',
        },
      },
      pushCount: 5,
    }
    seedRaw({
      settings: { token: '', repoName: 'owner/repo' },
      globalState: { tourShown: true },
      byRepo: { 'owner/repo': { isDirty: false } },
    })
    vi.resetModules()
    const metadataStorage = await import('./metadata-storage')

    await metadataStorage.setPersistedMetadata(original)

    expect(await metadataStorage.getPersistedMetadata()).toEqual(original)
  })
})
