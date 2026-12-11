import { describe, expect, it, vi, beforeEach } from 'vitest'
import { asRepoKeyForTest } from '../sync/sync-target'

// #332 E: リポ切替で、旧リポの保存に失敗して保留に戻った分を取り下げることを縛る。
// auto-save は実物。保存関数だけモックして、失敗 → リポ切替 → 次の flush の書き込みを数える。
const localStorageBacking = new Map<string, string>()
;(globalThis as any).localStorage = {
  getItem: (k: string) => localStorageBacking.get(k) ?? null,
  setItem: (k: string, v: string) => void localStorageBacking.set(k, v),
  removeItem: (k: string) => void localStorageBacking.delete(k),
  clear: () => localStorageBacking.clear(),
  key: (i: number) => Array.from(localStorageBacking.keys())[i] ?? null,
  get length() {
    return localStorageBacking.size
  },
}

const mocks = vi.hoisted(() => ({
  saveLeaves: vi.fn(async () => {}),
  saveNotes: vi.fn(async () => {}),
  saveArchiveLeaves: vi.fn(async () => {}),
  saveArchiveNotes: vi.fn(async () => {}),
}))

vi.mock('../data/storage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../data/storage')>()
  return {
    ...actual,
    ...mocks,
    setCurrentRepo: vi.fn(async () => {}),
    closeCurrentRepoDb: vi.fn(),
    loadNotes: vi.fn(async () => []),
    loadLeaves: vi.fn(async () => []),
    getPersistedCommitSha: vi.fn(() => null),
    getPersistedLastPulledPushCount: vi.fn(() => 0),
    getPersistedCacheState: () => ({ pulledOnce: true, cacheBroken: false }),
  }
})
vi.mock('../data/metadata-storage', () => ({
  getPersistedMetadata: vi.fn(async () => null),
  flushPersistedMetadata: vi.fn(async () => {}),
  setPersistedMetadata: vi.fn(async () => {}),
}))
vi.mock('../api/media/insert-phase', () => ({
  waitForPendingMediaInserts: vi.fn(async () => {}),
}))

const { rehydrateForRepo } = await import('./rehydrate.svelte')
const autoSave = await import('./auto-save.svelte')

const kinds = [
  ['leaves', autoSave.scheduleLeavesSave, mocks.saveLeaves],
  ['notes', autoSave.scheduleNotesSave, mocks.saveNotes],
  ['archive leaves', autoSave.scheduleArchiveLeavesSave, mocks.saveArchiveLeaves],
  ['archive notes', autoSave.scheduleArchiveNotesSave, mocks.saveArchiveNotes],
] as const

describe('リポ切替と、失敗して保留に戻った保存 (#332 E)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  it.each(kinds)('%s: 切替後の flush で、新リポの store に書かない', async (...kind) => {
    const [, schedule, save] = kind
    save.mockRejectedValueOnce(new Error('quota'))
    schedule()
    // 切替の先頭の flush で失敗し、保留に戻る
    await rehydrateForRepo(asRepoKeyForTest('repoB'))
    expect(save).toHaveBeenCalledTimes(1)
    await autoSave.flushPendingSaves()
    expect(save).toHaveBeenCalledTimes(1)
  })
})
