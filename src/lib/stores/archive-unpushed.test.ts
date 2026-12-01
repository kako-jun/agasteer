// #326: アーカイブの未 Push の変更の記録と、記録があるときのキャッシュの保持
import { beforeEach, describe, expect, it, vi } from 'vitest'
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

const clearArchiveData = vi.hoisted(() => vi.fn(async () => {}))
const saveArchiveLeaves = vi.hoisted(() => vi.fn(async (_leaves: unknown[]) => {}))
vi.mock('../data/storage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../data/storage')>()),
  clearArchiveData,
  saveArchiveLeaves,
  saveArchiveNotes: vi.fn(async () => {}),
}))

const { syncRepoNameCache } = await import('../data/storage')
const { hasUnpushedArchive, setUnpushedArchive } = await import('../data/archive-unpushed')
const {
  archiveNotes,
  archiveLeaves,
  isArchiveLoaded,
  updateLeaves,
  updateArchiveNotes,
  updateArchiveLeaves,
  mutateArchiveLeavesItem,
} = await import('./stores.svelte')
const { resetArchive } = await import('./repo-switch-reset')
const { flushPendingSaves } = await import('./auto-save.svelte')

const note = { id: 'n', name: 'N', order: 0 } as Note
const leaf = { id: 'l', noteId: 'n', title: 'L', content: 'c', order: 0, updatedAt: 1 } as Leaf

function useRepo(repoName: string) {
  const data = JSON.parse(backing.get('agasteer') ?? '{}')
  backing.set('agasteer', JSON.stringify({ ...data, settings: { repoName } }))
  syncRepoNameCache(repoName)
}

beforeEach(() => {
  backing.clear()
  clearArchiveData.mockClear()
  useRepo('owner/a')
  archiveNotes.value = []
  archiveLeaves.value = []
})

describe('アーカイブの未 Push の変更の記録 (#326)', () => {
  it('Home の編集では記録しない', () => {
    updateLeaves([leaf])
    expect(hasUnpushedArchive()).toBe(false)
  })

  it.each([
    ['updateArchiveNotes', () => updateArchiveNotes([note])],
    ['updateArchiveLeaves', () => updateArchiveLeaves([leaf])],
    [
      'mutateArchiveLeavesItem',
      () => {
        archiveLeaves.value = [{ ...leaf }]
        mutateArchiveLeavesItem('l', { content: 'edited' })
      },
    ],
  ])('%s で記録し、リポごとに持つ', (_name, edit) => {
    edit()
    expect(hasUnpushedArchive()).toBe(true)
    useRepo('owner/b')
    expect(hasUnpushedArchive()).toBe(false)
    useRepo('owner/a')
    expect(hasUnpushedArchive()).toBe(true)
  })

  it('resetArchive は、未 Push の変更があるキャッシュを消さない', () => {
    setUnpushedArchive(true)
    isArchiveLoaded.value = true
    resetArchive()
    expect(isArchiveLoaded.value).toBe(false)
    expect(clearArchiveData).not.toHaveBeenCalled()
    expect(hasUnpushedArchive()).toBe(true)
  })

  it('保存待ちの編集は、ストアを空にする前に保存し、後から空の内容で上書きしない', async () => {
    saveArchiveLeaves.mockClear()
    updateArchiveLeaves([leaf])
    resetArchive()
    await flushPendingSaves()
    expect(saveArchiveLeaves.mock.calls.map((c) => c[0])).toEqual([[leaf]])
  })

  it('記録が無ければ、resetArchive は従来どおりキャッシュを消す', () => {
    resetArchive()
    expect(clearArchiveData).toHaveBeenCalledTimes(1)
  })
})
