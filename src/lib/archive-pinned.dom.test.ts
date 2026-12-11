// @vitest-environment jsdom
/**
 * #332 D: アーカイブを開く時の読み方（本物のストア・IndexedDB・API 層。通信は fetch の差し替えだけ）
 *
 * - 端末にキャッシュがあればそれを使い、通信しない（未 Push の移動を含む。再起動をまたいでも）
 * - キャッシュが無いときだけ、最後に同期したコミットで読む。読めなければロードしない（キャッシュへ戻らない）
 * - リポ切替が保留される間（設定が新リポで、開いている DB が旧リポ）は、別リポのキャッシュを読まない
 * - 切替→戻る→開く で、キャッシュの内容が巻き戻らない
 */
import { asRepoKeyForTest } from './sync/sync-target'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { IDBFactory } from 'fake-indexeddb'

const A = 'o/repo-a'
const B = 'o/repo-b'
const noteMoved = { id: 'nm', name: 'Moved here', order: 0 }
const leafMoved = {
  id: 'lm',
  noteId: 'nm',
  title: 'moved-unpushed',
  content: 'unpushed move',
  updatedAt: 1,
  order: 0,
}

const ui = vi.hoisted(() => ({ showPullToast: vi.fn() }))
const appState = vi.hoisted(() => ({
  isArchiveLoading: false,
  isPullCompleted: true,
  pendingRehydrateRepo: null as string | null,
}))

vi.mock('./ui', () => ({ showPullToast: ui.showPullToast }))
vi.mock('./actions/git-pull', () => ({ runPendingRepoSyncIfIdle: vi.fn(async () => false) }))
vi.mock('./app-state.svelte', () => ({ appState }))
vi.mock('./i18n', () => ({
  _: { subscribe: (run: (t: (k: string) => string) => void) => (run((k) => k), () => {}) },
}))

type Mods = {
  storage: typeof import('./data/storage')
  stores: typeof import('./stores')
  load: typeof import('./archive-load.svelte')
}
let m: Mods
let calls: string[]

/** GitHub API の差し替え。archiveAt[コミット SHA] = そのコミットのアーカイブ（ノート名 → リーフ本文） */
function stubGitHub(archiveAt: Record<string, Record<string, string>>, fail = false) {
  calls = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string) => {
      const url = String(input)
      calls.push(url)
      if (fail) return new Response('{}', { status: 500 })
      if (/\/repos\/[^/]+\/[^/]+$/.test(url)) {
        return new Response(JSON.stringify({ default_branch: 'main' }), { status: 200 })
      }
      const tree = url.match(/\/git\/trees\/([^?]+)\?recursive=1/)
      if (tree) {
        const files = archiveAt[tree[1]] ?? {}
        return new Response(
          JSON.stringify({
            truncated: false,
            tree: Object.keys(files).map((p) => ({
              path: `.agasteer/archive/${p}`,
              type: 'blob',
              sha: `sha:${p}`,
            })),
          }),
          { status: 200 }
        )
      }
      const content = url.match(/\/contents\/\.agasteer\/archive\/([^?]+)\?.*&ref=([^&]+)$/)
      if (content) {
        const body = archiveAt[content[2]]?.[decodeURIComponent(content[1])]
        return body === undefined
          ? new Response('{}', { status: 404 })
          : new Response(body, { status: 200 })
      }
      return new Response('{}', { status: 404 })
    })
  )
}

async function boot() {
  vi.resetModules()
  m = {
    storage: await import('./data/storage'),
    stores: await import('./stores'),
    load: await import('./archive-load.svelte'),
  }
}

function useRepo(repo: string, sha: string | null) {
  m.stores.settings.value = { ...m.stores.settings.value, token: 't', repoName: repo }
  m.stores.lastKnownCommitSha.value = sha
}

beforeEach(async () => {
  localStorage.clear()
  vi.stubGlobal('indexedDB', new IDBFactory())
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  ui.showPullToast.mockClear()
  appState.isArchiveLoading = false
  appState.isPullCompleted = true
  appState.pendingRehydrateRepo = null
  stubGitHub({})
  await boot()
})

afterEach(() => {
  m.storage.closeCurrentRepoDb()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('アーカイブを開く: 端末のキャッシュ', () => {
  it('キャッシュがあれば、それを使い、通信しない（最新は次の Pull で入る）', async () => {
    useRepo(A, 'sha-1')
    await m.storage.setCurrentRepo(asRepoKeyForTest(A))
    await m.storage.saveArchiveNotes([noteMoved] as never)
    await m.storage.saveArchiveLeaves([leafMoved] as never)

    expect(await m.load.loadArchiveIntoStores()).toBe(true)

    expect(calls).toEqual([])
    expect(m.stores.isArchiveLoaded.value).toBe(true)
    expect(m.stores.archiveLeaves.value.map((l) => l.id)).toEqual(['lm'])
    // キャッシュから読んだベースラインは、コミットの内容そのものではない
    expect(m.stores.getArchiveBaseline().exact).toBe(false)
  })

  it('未 Push の移動 → 再起動 → 開く: 移動先がキャッシュから出てくる（リモートの内容で上書きしない）', async () => {
    useRepo(A, 'sha-1')
    await m.storage.setCurrentRepo(asRepoKeyForTest(A))
    // リモートのアーカイブ（最後に同期したコミット）には移動したものが無い
    stubGitHub({ 'sha-1': { 'Other/Old.md': 'old' } })
    // 移動の保存（move.ts の saveArchiveCache 相当）
    await m.storage.saveArchiveNotes([noteMoved] as never)
    await m.storage.saveArchiveLeaves([leafMoved] as never)
    m.storage.closeCurrentRepoDb()

    // 再起動（モジュールを読み直す。IndexedDB は残る）
    await boot()
    useRepo(A, 'sha-1')
    await m.storage.setCurrentRepo(asRepoKeyForTest(A))
    expect(await m.load.loadArchiveIntoStores()).toBe(true)

    expect(calls).toEqual([])
    expect(m.stores.archiveLeaves.value.map((l) => l.title)).toEqual(['moved-unpushed'])
  })
})

describe('アーカイブを開く: キャッシュが無い', () => {
  it('最後に同期したコミットで読む（ブランチ先頭の ref は読まない）。キャッシュにも保存する', async () => {
    stubGitHub({
      'sha-1': { 'Old/Done.md': 'archived at sha-1' },
      'sha-2': { 'Old/Done.md': 'newer, not synced here' },
    })
    useRepo(A, 'sha-1')
    await m.storage.setCurrentRepo(asRepoKeyForTest(A))

    expect(await m.load.loadArchiveIntoStores()).toBe(true)

    expect(m.stores.archiveLeaves.value.map((l) => l.content)).toEqual(['archived at sha-1'])
    expect(calls.some((u) => u.includes('/git/ref/'))).toBe(false)
    expect(calls.some((u) => u.includes('/git/trees/sha-1'))).toBe(true)
    expect(m.stores.getArchiveBaseline().exact).toBe(true)
    await new Promise((r) => setTimeout(r, 20))
    expect((await m.storage.loadArchiveLeaves()).map((l) => l.content)).toEqual([
      'archived at sha-1',
    ])
  })

  it('読めなければロードしない。失敗を知らせ、何も保存しない（キャッシュへ黙って戻らない）', async () => {
    useRepo(A, 'sha-1')
    await m.storage.setCurrentRepo(asRepoKeyForTest(A))
    stubGitHub({}, true)

    expect(await m.load.loadArchiveIntoStores()).toBe(false)

    expect(m.stores.isArchiveLoaded.value).toBe(false)
    expect(m.stores.archiveLeaves.value).toEqual([])
    expect(ui.showPullToast).toHaveBeenCalledWith(expect.any(String), 'error')
    expect(await m.storage.loadArchiveLeaves()).toEqual([])
  })

  it('本文が 1 つでも読めなければ失敗（一部だけをロードしない）', async () => {
    stubGitHub({ 'sha-1': { 'Old/A.md': 'a', 'Old/B.md': 'b' } })
    // B だけ読めない
    const base = globalThis.fetch as unknown as (u: string) => Promise<Response>
    vi.stubGlobal('fetch', async (u: string) =>
      String(u).includes('B.md') ? new Response('{}', { status: 500 }) : base(u)
    )
    useRepo(A, 'sha-1')
    await m.storage.setCurrentRepo(asRepoKeyForTest(A))

    expect(await m.load.loadArchiveIntoStores()).toBe(false)
    expect(m.stores.isArchiveLoaded.value).toBe(false)
    expect(await m.storage.loadArchiveLeaves()).toEqual([])
  })

  it('最後に同期したコミットが無い: 同期が完了した空のリポジトリなら空のアーカイブ（通信しない）', async () => {
    useRepo(A, null)
    await m.storage.setCurrentRepo(asRepoKeyForTest(A))
    appState.isPullCompleted = true

    expect(await m.load.loadArchiveIntoStores()).toBe(true)
    expect(calls).toEqual([])
    expect(m.stores.isArchiveLoaded.value).toBe(true)
    expect(m.stores.archiveLeaves.value).toEqual([])
  })

  it('最後に同期したコミットが無く、同期が完了していなければ失敗（空として開かない）', async () => {
    useRepo(A, null)
    await m.storage.setCurrentRepo(asRepoKeyForTest(A))
    appState.isPullCompleted = false

    expect(await m.load.loadArchiveIntoStores()).toBe(false)
    expect(m.stores.isArchiveLoaded.value).toBe(false)
    expect(ui.showPullToast).toHaveBeenCalledWith(expect.any(String), 'error')
  })

  it('読んでいる間にリポが切り替わったら、結果を載せず・保存しない', async () => {
    stubGitHub({ 'sha-1': { 'Old/Done.md': 'x' } })
    useRepo(A, 'sha-1')
    await m.storage.setCurrentRepo(asRepoKeyForTest(A))
    const base = globalThis.fetch as unknown as (u: string) => Promise<Response>
    vi.stubGlobal('fetch', async (u: string) => {
      if (String(u).includes('/contents/'))
        m.stores.settings.value = { ...m.stores.settings.value, repoName: B }
      return base(u)
    })

    expect(await m.load.loadArchiveIntoStores()).toBe(false)

    expect(m.stores.isArchiveLoaded.value).toBe(false)
    expect(m.stores.archiveLeaves.value).toEqual([])
    await new Promise((r) => setTimeout(r, 20))
    expect(await m.storage.loadArchiveLeaves()).toEqual([])
  })
})

describe('リポ切替とアーカイブのキャッシュ（別リポが混ざらない）', () => {
  it('リポ切替が保留される間（設定は新リポ、DB は旧リポ）は、旧リポのキャッシュを読まない', async () => {
    useRepo(A, 'sha-1')
    await m.storage.setCurrentRepo(asRepoKeyForTest(A))
    await m.storage.saveArchiveNotes([noteMoved] as never)
    await m.storage.saveArchiveLeaves([leafMoved] as never)
    // 設定だけが B になった（rehydrate が保留されている）
    m.stores.settings.value = { ...m.stores.settings.value, repoName: B }

    expect(await m.load.loadArchiveIntoStores()).toBe(false)

    expect(calls).toEqual([])
    expect(m.stores.isArchiveLoaded.value).toBe(false)
    expect(m.stores.archiveLeaves.value).toEqual([])
    expect(ui.showPullToast).toHaveBeenCalledWith('toast.archiveOpenBlocked', 'error')
  })

  it('保留中（pendingRehydrateRepo）も読まない', async () => {
    useRepo(A, 'sha-1')
    await m.storage.setCurrentRepo(asRepoKeyForTest(A))
    await m.storage.saveArchiveLeaves([leafMoved] as never)
    appState.pendingRehydrateRepo = B

    const cache = await (await import('./archive-cache')).readArchiveCache()
    expect(cache).toBeNull()
  })

  it('切替 → 戻る → 開く: 別リポの内容は混ざらず、戻ったキャッシュは巻き戻らない', async () => {
    // A: 未 Push の移動がある。リモートの A のアーカイブは別の内容
    stubGitHub({ 'sha-a': { 'Remote/Only.md': 'remote A' }, 'sha-b': { 'B/Own.md': 'remote B' } })
    useRepo(A, 'sha-a')
    await m.storage.setCurrentRepo(asRepoKeyForTest(A))
    await m.storage.saveArchiveNotes([noteMoved] as never)
    await m.storage.saveArchiveLeaves([leafMoved] as never)
    expect(await m.load.loadArchiveIntoStores()).toBe(true)

    // B へ切替（メモリのリセット → rehydrate）。B を開く: B のキャッシュは無いので B のコミットで読む
    m.stores.resetForRepoSwitch()
    await m.storage.setCurrentRepo(asRepoKeyForTest(B))
    useRepo(B, 'sha-b')
    expect(await m.load.loadArchiveIntoStores()).toBe(true)
    expect(m.stores.archiveLeaves.value.map((l) => l.content)).toEqual(['remote B'])

    // A へ戻る: A のキャッシュ（未 Push の移動）は消えておらず、B の内容も混ざらない。通信しない
    m.stores.resetForRepoSwitch()
    await m.storage.setCurrentRepo(asRepoKeyForTest(A))
    useRepo(A, 'sha-a')
    calls.length = 0
    expect(await m.load.loadArchiveIntoStores()).toBe(true)
    expect(calls).toEqual([])
    expect(m.stores.archiveLeaves.value.map((l) => l.title)).toEqual(['moved-unpushed'])
  })
})

describe('読んでいる間の設定の変化（#332 D）', () => {
  it('読み始めたリポのキャッシュでも、読む間に設定のリポが変わったら捨てる', async () => {
    useRepo(A, 'sha-1')
    await m.storage.setCurrentRepo(asRepoKeyForTest(A))
    await m.storage.saveArchiveLeaves([leafMoved] as never)
    const { readArchiveCache } = await import('./archive-cache')

    const reading = readArchiveCache()
    // DB のリポ名の確認（読み始めたリポ A との一致）は通るが、設定は読む間に B へ変わった
    m.stores.settings.value = { ...m.stores.settings.value, repoName: B }

    expect(await reading).toBeNull()
  })

  it('設定が元のリポへ戻っていても（A→B→A）、rehydrate の保留中は読まない', async () => {
    useRepo(A, 'sha-1')
    await m.storage.setCurrentRepo(asRepoKeyForTest(A))
    await m.storage.saveArchiveLeaves([leafMoved] as never)
    appState.pendingRehydrateRepo = A
    const { readArchiveCache } = await import('./archive-cache')

    expect(await readArchiveCache()).toBeNull()
    appState.pendingRehydrateRepo = null
    expect((await readArchiveCache())?.leaves.map((l) => l.id)).toEqual(['lm'])
  })
})
