/**
 * アーカイブを Home と同じコミットから読む（#332 D）
 *
 * - 通常の Pull（Home）は、アーカイブを使っている端末だけ、同じ tree・同じコミットからアーカイブも読む
 *   （使っていない端末は読まない = 取得量は従来と同じ）
 * - アーカイブ部分の失敗は Pull の失敗（途中の状態を残さない）
 * - アーカイブを開く時（キャッシュが無い）は、最後に同期したコミットで読む（ブランチ先頭でなく）
 */

import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest'

import { createFetchMock, makeSettings, type FetchMock } from './fetch-mock'

const storageBacking = new Map<string, string>()
;(globalThis as any).localStorage = {
  getItem: (k: string) => storageBacking.get(k) ?? null,
  setItem: (k: string, v: string) => void storageBacking.set(k, v),
  removeItem: (k: string) => void storageBacking.delete(k),
  clear: () => storageBacking.clear(),
  key: (i: number) => Array.from(storageBacking.keys())[i] ?? null,
  get length() {
    return storageBacking.size
  },
}

const { pullFromGitHub, pullArchive } = await import('../../github')
const { calculateGitBlobSha } = await import('../sha')

const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'
const REPO = 'https://api.github.com/repos/owner/repo'
const NOTES = '.agasteer/notes'
const ARCHIVE = '.agasteer/archive'
const C = 'commit-C'

let mock: FetchMock

beforeEach(() => {
  mock = createFetchMock()
  vi.stubGlobal('fetch', mock.fn)
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  mock.assertDrained()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function stageRepoRef(sha = C) {
  mock.on('GET', REPO, { json: { default_branch: 'main' } })
  mock.on('GET', '/git/ref/heads/main', { json: { object: { sha } } })
}

function stageTree(entries: { path: string; sha: string }[], sha = C) {
  mock.on('GET', `/git/trees/${sha}?recursive=1`, {
    json: { truncated: false, tree: entries.map((e) => ({ ...e, type: 'blob' })) },
  })
}

const HOME_AND_ARCHIVE = [
  { path: `${NOTES}/Work/Memo.md`, sha: 'h1' },
  { path: `${ARCHIVE}/Old/Done.md`, sha: 'a1' },
]

function callbacks() {
  return { onStructure: vi.fn(), onLeaf: vi.fn(), onPriorityComplete: vi.fn() }
}

describe('通常の Pull（Home）とアーカイブ（#332 D）', () => {
  it('アーカイブを使っている端末: Home を読んだのと同じ tree・同じコミットから、アーカイブも読む', async () => {
    stageRepoRef()
    stageTree(HOME_AND_ARCHIVE)
    mock.on('GET', `/contents/${NOTES}/Work/Memo.md`, { text: 'home body' })
    mock.on('GET', `/contents/${ARCHIVE}/Old/Done.md`, { text: 'archive body' })

    const res = await pullFromGitHub(makeSettings(), { archive: {} })

    expect(res.success).toBe(true)
    expect(res.commitSha).toBe(C)
    expect(res.leaves.map((l) => l.content)).toEqual(['home body'])
    expect(res.archive?.leaves.map((l) => l.content)).toEqual(['archive body'])
    expect(res.archive?.notes.map((n) => n.name)).toEqual(['Old'])
    // 同じ tree を 1 回だけ読む（アーカイブのための tree・ref の追加取得は無い）
    expect(mock.callsMatching('GET', '/git/trees/')).toHaveLength(1)
    expect(mock.callsMatching('GET', '/git/ref/')).toHaveLength(1)
    // 本文はすべて同じコミットに固定
    for (const c of mock.callsMatching('GET', '/contents/')) expect(c.url).toMatch(/&ref=commit-C$/)
  })

  it('アーカイブを使っていない端末: アーカイブは読まない（取得量は従来と同じ）', async () => {
    stageRepoRef()
    stageTree(HOME_AND_ARCHIVE)
    mock.on('GET', `/contents/${NOTES}/Work/Memo.md`, { text: 'home body' })

    const res = await pullFromGitHub(makeSettings())

    expect(res.success).toBe(true)
    expect(res.archive).toBeUndefined()
    // アーカイブの本文にも metadata にも触れない
    expect(mock.callsMatching('GET', `/contents/${ARCHIVE}`)).toHaveLength(0)
    expect(mock.callsMatching('GET', '/git/blobs/')).toHaveLength(0)
  })

  it('blob SHA が一致するアーカイブの本文は取得を省く（変わった分だけ読む）', async () => {
    stageRepoRef()
    stageTree(HOME_AND_ARCHIVE)
    mock.on('GET', `/contents/${NOTES}/Work/Memo.md`, { text: 'home body' })
    const cachedLeaf = {
      id: 'l1',
      noteId: 'n1',
      title: 'Done',
      content: 'cached archive body',
      updatedAt: 1,
      order: 0,
    }

    const res = await pullFromGitHub(makeSettings(), {
      archive: { cachedLeaves: new Map([['a1', cachedLeaf as never]]) },
    })

    expect(res.success).toBe(true)
    expect(res.archive?.leaves[0].content).toBe('cached archive body')
    expect(mock.callsMatching('GET', `/contents/${ARCHIVE}`)).toHaveLength(0)
  })

  it('アーカイブが tree に無ければ、空のアーカイブ（アーカイブ用の取得は無い）', async () => {
    stageRepoRef()
    stageTree([{ path: `${NOTES}/Work/Memo.md`, sha: 'h1' }])
    mock.on('GET', `/contents/${NOTES}/Work/Memo.md`, { text: 'home body' })

    const res = await pullFromGitHub(makeSettings(), { archive: {} })

    expect(res.success).toBe(true)
    expect(res.archive).toEqual({
      notes: [],
      leaves: [],
      metadata: { version: 1, notes: {}, leaves: {}, pushCount: 0 },
    })
  })

  it('空のリポジトリ: アーカイブも空の成功', async () => {
    mock.on('GET', REPO, { json: { default_branch: 'main' } })
    mock.on('GET', '/git/ref/heads/main', { status: 409, json: {} })

    const res = await pullFromGitHub(makeSettings(), { archive: {} })

    expect(res.success).toBe(true)
    expect(res.archive?.leaves).toEqual([])
  })

  it('アーカイブの metadata.json が読めなければ Pull は失敗（Home のコールバックも呼ばない）', async () => {
    stageRepoRef()
    stageTree([...HOME_AND_ARCHIVE, { path: `${ARCHIVE}/metadata.json`, sha: 'am' }])
    mock.on('GET', '/git/blobs/am', { status: 500, json: {} })
    const cb = callbacks()

    const res = await pullFromGitHub(makeSettings(), { ...cb, archive: {} })

    expect(res.success).toBe(false)
    expect(res.errorCode).toBe('E-4014')
    expect(res.commitSha).toBeUndefined()
    expect(res.archive).toBeUndefined()
    for (const fn of Object.values(cb)) expect(fn).not.toHaveBeenCalled()
    // Home の本文も取りに行かない
    expect(mock.callsMatching('GET', '/contents/')).toHaveLength(0)
  })

  it('アーカイブの本文が 1 つでも読めなければ Pull は失敗（成功として返さない）', async () => {
    stageRepoRef()
    stageTree(HOME_AND_ARCHIVE)
    mock.on('GET', `/contents/${NOTES}/Work/Memo.md`, { text: 'home body' })
    mock.on('GET', `/contents/${ARCHIVE}/Old/Done.md`, { status: 404, json: {} })

    const res = await pullFromGitHub(makeSettings(), { archive: {} })

    expect(res.success).toBe(false)
    expect(res.message).toBe('github.pullIncomplete')
    expect(res.errorCode).toBe('E-4008')
    expect(res.commitSha).toBeUndefined()
    expect(res.archive).toBeUndefined()
  })
})

describe('アーカイブを開く（最後に同期したコミットで読む）（#332 D）', () => {
  it('commitSha を渡すと ref を読まず、そのコミットの tree と本文を読む（ブランチ先頭が進んでいても）', async () => {
    mock.on('GET', REPO, { json: { default_branch: 'main' } })
    // ブランチ先頭は C2 に進んでいるが、読むのは最後に同期した C1
    stageTree([{ path: `${ARCHIVE}/Old/Done.md`, sha: 'a1' }], 'commit-C1')
    mock.on('GET', `/contents/${ARCHIVE}/Old/Done.md`, { text: 'archive at C1' })

    const res = await pullArchive(makeSettings(), { commitSha: 'commit-C1' })

    expect(res.success).toBe(true)
    expect(res.commitSha).toBe('commit-C1')
    expect(res.leaves.map((l) => l.content)).toEqual(['archive at C1'])
    expect(mock.callsMatching('GET', '/git/ref/')).toHaveLength(0)
    expect(mock.callsMatching('GET', '/contents/')[0].url).toMatch(/&ref=commit-C1$/)
  })

  it('そのコミットの tree が 404 で、空 tree でなければ失敗（空として成功にしない）', async () => {
    mock.on('GET', REPO, { json: { default_branch: 'main' } })
    mock.on('GET', '/git/trees/commit-C1?recursive=1', { status: 404, json: {} })
    mock.on('GET', '/git/commits/commit-C1', { json: { tree: { sha: 'some-tree' } } })

    const res = await pullArchive(makeSettings(), { commitSha: 'commit-C1' })

    expect(res.success).toBe(false)
    expect(res.errorCode).toBe('E-4013')
  })

  it('そのコミットが空 tree なら、空のアーカイブの成功', async () => {
    mock.on('GET', REPO, { json: { default_branch: 'main' } })
    mock.on('GET', '/git/trees/commit-C1?recursive=1', { status: 404, json: {} })
    mock.on('GET', '/git/commits/commit-C1', { json: { tree: { sha: EMPTY_TREE } } })

    const res = await pullArchive(makeSettings(), { commitSha: 'commit-C1' })

    expect(res.success).toBe(true)
    expect(res.leaves).toEqual([])
    expect(res.commitSha).toBe('commit-C1')
  })

  it('本文が読めなければ失敗（キャッシュや別コミットの内容に差し替えない）', async () => {
    mock.on('GET', REPO, { json: { default_branch: 'main' } })
    stageTree([{ path: `${ARCHIVE}/Old/Done.md`, sha: 'a1' }], 'commit-C1')
    mock.on('GET', `/contents/${ARCHIVE}/Old/Done.md`, { status: 500, json: {} })

    const res = await pullArchive(makeSettings(), { commitSha: 'commit-C1' })

    expect(res.success).toBe(false)
    expect(res.errorCode).toBe('E-4008')
  })
})

describe('アーカイブの metadata.json が壊れている（#394）', () => {
  const b64 = (t: string) => Buffer.from(t).toString('base64')

  async function stageBrokenArchiveMetadata(sha = C) {
    const metaSha = await calculateGitBlobSha('not json{{{')
    stageTree(
      [
        { path: `${ARCHIVE}/metadata.json`, sha: metaSha },
        { path: `${ARCHIVE}/Old/Done.md`, sha: 'a1' },
      ],
      sha
    )
    mock.on('GET', `/git/blobs/${metaSha}`, { json: { content: b64('not json{{{') } })
    mock.on('GET', `/contents/${ARCHIVE}/Old/Done.md`, { text: 'archive body' })
  }

  it('通常の Pull: 手元のアーカイブの ID・order・バッジを引き継ぎ、metadataRepaired を返す', async () => {
    stageRepoRef()
    // Home の metadata.json は無い（Home は正常扱い）
    const metaSha = await calculateGitBlobSha('not json{{{')
    stageTree([
      { path: `${NOTES}/Work/Memo.md`, sha: 'h1' },
      { path: `${ARCHIVE}/metadata.json`, sha: metaSha },
      { path: `${ARCHIVE}/Old/Done.md`, sha: 'a1' },
    ])
    mock.on('GET', `/git/blobs/${metaSha}`, { json: { content: b64('not json{{{') } })
    mock.on('GET', `/contents/${NOTES}/Work/Memo.md`, { text: 'home body' })
    mock.on('GET', `/contents/${ARCHIVE}/Old/Done.md`, { text: 'archive body' })

    const res = await pullFromGitHub(makeSettings(), {
      archive: {
        local: {
          notes: [{ id: 'arc-note', name: 'Old', order: 3, badgeIcon: 'star' }],
          leaves: [
            {
              id: 'arc-leaf',
              title: 'Done',
              noteId: 'arc-note',
              content: 'x',
              updatedAt: 1,
              order: 6,
            },
          ],
        },
      },
    })

    expect(res.success).toBe(true)
    expect(res.metadataRepaired).toBe(true)
    expect(res.archive?.notes[0]).toMatchObject({ id: 'arc-note', order: 3, badgeIcon: 'star' })
    expect(res.archive?.leaves[0]).toMatchObject({
      id: 'arc-leaf',
      order: 6,
      content: 'archive body',
    })
  })

  it('遅延ロード（pullArchive。手元のキャッシュが無い）: 初期値で成功し、metadataRepaired を返す', async () => {
    mock.on('GET', REPO, { json: { default_branch: 'main' } })
    await stageBrokenArchiveMetadata('commit-C1')

    const res = await pullArchive(makeSettings(), { commitSha: 'commit-C1' })

    expect(res.success).toBe(true)
    expect(res.metadataRepaired).toBe(true)
    expect(res.leaves.map((l) => l.content)).toEqual(['archive body'])
  })
})
