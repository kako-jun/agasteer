/**
 * GitLab のメディアの URL と、取り込み・ZIP の書き出しと取り込み（#383 PR 11b。設計書 §4.12）
 *
 * - GitLab の設定で外部のノートを取り込むと、添付の記法の URL は GitLab の形になる（`uploadMedia` の URL）
 * - ZIP の書き出しと取り込みは本文のメディア URL を走査しないので、GitLab の URL がそのまま残る
 *
 * 設定の同期先は `getSyncTarget` を差し替える（URL の解析と切り離して、取り込み・書き出しだけを見る）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Settings } from '../types'

const storageBacking = new Map<string, string>()
;(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => storageBacking.get(k) ?? null,
  setItem: (k: string, v: string) => void storageBacking.set(k, v),
  removeItem: (k: string) => void storageBacking.delete(k),
  clear: () => storageBacking.clear(),
  key: (i: number) => Array.from(storageBacking.keys())[i] ?? null,
  get length() {
    return storageBacking.size
  },
}

vi.mock('./media-storage', () => ({
  putPendingMedia: vi.fn(async () => {}),
  getPendingMedia: vi.fn(async () => null),
  getAllPendingMedia: vi.fn(async () => []),
  deletePendingMedia: vi.fn(async () => {}),
  getCachedMedia: vi.fn(async () => null),
  putCachedMedia: vi.fn(async () => {}),
  deleteCachedMedia: vi.fn(async () => {}),
  getAllCachedMediaMeta: vi.fn(async () => []),
}))

const GITLAB_URL = 'https://gitlab.com/g/sub/p-media/-/raw/main/20261201-abcdef12-photo.png'

beforeEach(() => {
  vi.resetModules()
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      throw new Error('fetch must not be called')
    })
  )
})

afterEach(() => {
  vi.doUnmock('../sync/sync-target')
  vi.unstubAllGlobals()
})

describe('GitLab の設定で取り込む', () => {
  it('添付の記法の URL は GitLab の形（オフラインなので通信はしない）', async () => {
    vi.doMock('../sync/sync-target', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../sync/sync-target')>()),
      getSyncTarget: () => ({ provider: 'gitlab', token: 'glpat-y', repoName: 'g/sub/p' }),
    }))
    vi.stubGlobal('navigator', { onLine: false })
    const { uploadMedia } = await import('../api/media')
    const { applyImportedAttachments } = await import('./importers')
    const settings = { token: '', gitlabToken: 'glpat-y', repoName: 'g/sub/p' } as Settings
    const result = {
      importedLeaves: [
        {
          id: 'l1',
          title: 'T',
          noteId: 'n1',
          content: 'see photo',
          updatedAt: 0,
          order: 0,
          attachments: [
            { name: 'photo.png', data: new Uint8Array([1, 2, 3]), mimeType: 'image/png' },
          ],
        },
      ],
      reportLeaf: { content: '' },
    }
    await applyImportedAttachments(
      result as unknown as Parameters<typeof applyImportedAttachments>[0],
      (key) => key,
      async (file) => {
        const uploaded = await uploadMedia(file, settings)
        return 'errorKind' in uploaded
          ? { ok: false, errorKind: uploaded.errorKind }
          : { ok: true, url: uploaded.url, name: file.name }
      }
    )
    expect(result.importedLeaves[0].content).toMatch(
      /^see photo\n\n!\[photo\.png\]\(https:\/\/gitlab\.com\/g\/sub\/p-media\/-\/raw\/main\/\d{8}-[0-9a-f]{8}-photo\.png\)$/
    )
    expect(fetch).not.toHaveBeenCalled()
  })
})

describe('ZIP の書き出しと取り込み', () => {
  it('本文の GitLab のメディア URL はそのまま残る', async () => {
    const { buildNotesZip } = await import('../utils/export')
    const { parseAgasteerZip } = await import('./importers')
    const content = `before ![p](${GITLAB_URL}) after ${GITLAB_URL}`
    const built = await buildNotesZip(
      [{ id: 'n1', name: 'N', order: 0 }],
      [{ id: 'l1', noteId: 'n1', title: 'T', content, updatedAt: 0, order: 0 }],
      undefined,
      { gitPolicyLine: '', infoFooterLine: '' }
    )
    expect(built.success).toBe(true)
    const file = new File([await built.blob!.arrayBuffer()], 'export.zip')
    const parsed = await parseAgasteerZip(file)
    expect(parsed).not.toBeNull()
    const leaf = parsed!.leaves.find((l) => l.title === 'T')
    expect(leaf?.content).toContain(content)
  })
})
