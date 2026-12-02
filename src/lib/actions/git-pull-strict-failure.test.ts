// @vitest-environment jsdom
/**
 * 読み込みを厳しくした Pull（#332 A）が失敗したとき、git-pull.ts の本物の失敗経路が
 * store・lastKnownCommitSha・pulledOnce・キャッシュに何も残さないことを守る。
 *
 * - API 層は本物（`executePull` → `pullFromGitHub`）で、GitHub への fetch だけをモックする
 * - git-pull.ts も本物。stores / data / ui などは git-pull-restore-deadlock.test.ts と同じく
 *   フェイクに差し替える（`local-completeness` は本物）
 * - 失敗は 2 通り: metadata.json の取得失敗 / tree だけ 404（コミットの tree は空 tree でない）
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createFetchMock, b64, type FetchMock } from '../api/github/__tests__/fetch-mock'

const stores = vi.hoisted(() => {
  const mk = <T>(value: T) => ({ value })
  return {
    settings: mk({ token: 't', repoName: 'owner/repo' }),
    notes: mk<unknown[]>([]),
    leaves: mk<unknown[]>([]),
    metadata: mk({ version: 1, notes: {}, leaves: {}, pushCount: 1 }),
    isDirty: mk(false),
    isStale: mk(false),
    isPulling: mk(false),
    isPushing: mk(false),
    isPushingBackground: mk(false),
    lastKnownCommitSha: mk<string | null>('local-sha'),
    lastPulledPushCount: mk(0),
    archiveNotes: mk<unknown[]>([]),
    archiveLeaves: mk<unknown[]>([]),
    isArchiveLoaded: mk(false),
    leftNote: mk<unknown>(null),
    rightNote: mk<unknown>(null),
    leftLeaf: mk<unknown>(null),
    rightLeaf: mk<unknown>(null),
    waitForRehydrate: vi.fn(() => Promise.resolve()),
    rehydrateForRepo: vi.fn(async () => {}),
  }
})

const appState = vi.hoisted(() => ({
  isArchiveLoading: false,
  repoChangePending: false,
  isFirstPriorityFetched: false,
  isLoadingUI: false,
  isPullCompleted: false,
  selectedIndexLeft: 0,
  selectedIndexRight: 0,
  loadingLeafIds: new Set<string>(),
  leafSkeletonMap: new Map(),
}))

const mocks = vi.hoisted(() => ({
  executeStaleCheck: vi.fn(),
  setLastPushedSnapshot: vi.fn(),
  refreshDirtyState: vi.fn(),
  showPullToast: vi.fn(),
  clearAllData: vi.fn(async () => {}),
  createBackup: vi.fn(),
  restoreFromBackup: vi.fn(async () => {}),
  saveNotes: vi.fn(async () => {}),
  saveLeaves: vi.fn(async () => {}),
  saveArchiveNotes: vi.fn(async () => {}),
  saveArchiveLeaves: vi.fn(async () => {}),
  setPersistedCacheBroken: vi.fn(),
  setPersistedPulledOnce: vi.fn(),
  getPersistedCacheState: vi.fn(() => ({ pulledOnce: true, cacheBroken: false })),
  restoreStateFromUrl: vi.fn(async () => {}),
}))

vi.mock('../stores', () => ({
  ...stores,
  getPersistedDirtyFlag: () => false,
  executeStaleCheck: mocks.executeStaleCheck,
  setLastPushedSnapshot: mocks.setLastPushedSnapshot,
  addLeafToBaseline: vi.fn(),
  addNotesToBaseline: vi.fn(),
  refreshDirtyState: mocks.refreshDirtyState,
  leafStatsStore: { addLeaf: vi.fn() },
  pullProgressStore: { start: vi.fn(), increment: vi.fn(), reset: vi.fn() },
  flushAllEditors: vi.fn(),
  flushPendingSaves: vi.fn(async () => {}),
  discardPendingCacheSaves: vi.fn(),
}))

vi.mock('../stores/sync-signal', () => ({
  notifySyncActivityChanged: vi.fn(),
  waitForSyncActivityChange: vi.fn(),
}))

vi.mock('../app-state.svelte', () => ({
  appState,
  appActions: {
    restoreStateFromUrl: mocks.restoreStateFromUrl,
    pushToGitHub: vi.fn(),
    resetLeafStats: vi.fn(),
    rebuildLeafStats: vi.fn(),
  },
}))

// API 層は本物（executePull → pullFromGitHub）。translate / canSync だけ差し替える
vi.mock('../api', async () => {
  const sync = await import('../api/sync')
  return {
    executePull: sync.executePull,
    translateGitHubMessage: (m: string) => m,
    canSync: () => ({ canPull: true, canPush: true }),
  }
})

vi.mock('../ui', () => ({
  showPullToast: mocks.showPullToast,
  choiceAsync: vi.fn(),
  confirmAsync: vi.fn(),
  showPushToast: vi.fn(),
}))

vi.mock('../data', () => ({
  // #332 D: アーカイブのキャッシュ（既定は空 = アーカイブを使っていない端末）
  loadArchiveCacheForRepo: vi.fn(async () => ({ notes: [], leaves: [] })),
  getPersistedCacheState: mocks.getPersistedCacheState,
  setPersistedCacheBroken: mocks.setPersistedCacheBroken,
  setPersistedPulledOnce: mocks.setPersistedPulledOnce,
  clearAllData: mocks.clearAllData,
  createBackup: mocks.createBackup,
  restoreFromBackup: mocks.restoreFromBackup,
  saveNotes: mocks.saveNotes,
  saveLeaves: mocks.saveLeaves,
  saveArchiveNotes: mocks.saveArchiveNotes,
  saveArchiveLeaves: mocks.saveArchiveLeaves,
}))

vi.mock('../navigation', () => ({ getPriorityFromUrl: vi.fn(() => null) }))
vi.mock('../sync/repo-sync-queue', () => ({ runPendingRepoSyncIfIdle: vi.fn(async () => false) }))
vi.mock('../i18n', () => ({
  _: { subscribe: (run: (t: (k: string) => string) => void) => (run((k) => k), () => {}) },
}))
vi.mock('svelte', () => ({ tick: vi.fn(async () => {}) }))
vi.mock('svelte/store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('svelte/store')>()),
  get: vi.fn(() => (k: string) => k),
}))

const { pullFromGitHub } = await import('./git-pull')
const { getLocalCompleteness, resetLocalCompleteness } =
  await import('../stores/local-completeness')

const REPO = 'https://api.github.com/repos/owner/repo'
const NOTES = '.agasteer/notes'
const C = 'commit-C'

const backup = {
  notes: [{ id: 'bn', name: 'BackupNote', order: 0 }],
  leaves: [{ id: 'bl', title: 'L', noteId: 'bn', content: 'backup body', updatedAt: 1, order: 0 }],
}

let mock: FetchMock

function stageMetadataFailure() {
  mock.on('GET', REPO, { json: { default_branch: 'main' } })
  mock.on('GET', '/git/ref/heads/main', { json: { object: { sha: C } } })
  mock.on('GET', `/git/trees/${C}?recursive=1`, {
    json: {
      truncated: false,
      tree: [
        { path: `${NOTES}/metadata.json`, type: 'blob', sha: 'meta' },
        { path: `${NOTES}/N/L.md`, type: 'blob', sha: 'leaf' },
      ],
    },
  })
  mock.on('GET', '/git/blobs/meta', { status: 500, json: {} })
}

function stageTreeOnly404() {
  mock.on('GET', REPO, { json: { default_branch: 'main' } })
  mock.on('GET', '/git/ref/heads/main', { json: { object: { sha: C } } })
  mock.on('GET', `/git/trees/${C}?recursive=1`, { status: 404, json: {} })
  mock.on('GET', `/git/commits/${C}`, { json: { tree: { sha: 'a-real-non-empty-tree' } } })
}

beforeEach(() => {
  vi.clearAllMocks()
  mock = createFetchMock()
  vi.stubGlobal('fetch', mock.fn)
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'log').mockImplementation(() => {})
  stores.isPulling.value = false
  stores.isDirty.value = false
  stores.notes.value = backup.notes
  stores.leaves.value = backup.leaves
  stores.lastKnownCommitSha.value = 'local-sha'
  stores.lastPulledPushCount.value = 7
  stores.isStale.value = true
  appState.isPullCompleted = true
  appState.isFirstPriorityFetched = false
  mocks.createBackup.mockResolvedValue(backup)
  mocks.executeStaleCheck.mockResolvedValue({
    status: 'stale',
    localCommitSha: 'local-sha',
    remoteCommitSha: C,
  })
  // 以前の Pull で全件そろった記録がある端末
  resetLocalCompleteness({ pulledOnce: true, cacheBroken: false })
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const failures = [
  { name: 'metadata.json の取得失敗', stage: stageMetadataFailure },
  { name: 'tree だけ 404（コミットの tree は空 tree でない）', stage: stageTreeOnly404 },
]

for (const f of failures) {
  describe(`失敗した Pull（${f.name}）が何も残さない`, () => {
    it('初回（起動時）: store・SHA・pulledOnce・キャッシュに何も残さず、欠けうる印が立ったまま', async () => {
      f.stage()
      await pullFromGitHub(true)

      // 取得は失敗し、読んだものは何も反映されない
      expect(mock.callsMatching('GET', '/contents/')).toHaveLength(0)
      expect(stores.notes.value).toEqual([]) // 初回失敗はメモリを戻さない（UI はロックのまま）
      expect(stores.leaves.value).toEqual([])
      expect(stores.lastKnownCommitSha.value).toBe('local-sha')
      expect(stores.lastPulledPushCount.value).toBe(7)
      expect(appState.isPullCompleted).toBe(false)
      expect(mocks.setPersistedPulledOnce).not.toHaveBeenCalled()
      expect(mocks.saveNotes).not.toHaveBeenCalled()
      expect(mocks.saveLeaves).not.toHaveBeenCalled()
      expect(mocks.setLastPushedSnapshot).not.toHaveBeenCalled()
      // IndexedDB には Pull 前のバックアップだけが戻る（次回の blob キャッシュ用）
      expect(mocks.restoreFromBackup).toHaveBeenCalledWith(backup)
      // 初回は cacheBroken が立ったまま（次に Pull が成功するまで）
      expect(mocks.setPersistedCacheBroken).toHaveBeenCalledTimes(1)
      expect(mocks.setPersistedCacheBroken).toHaveBeenLastCalledWith('owner/repo', true)
      expect(getLocalCompleteness()).toBe('incomplete')
      expect(stores.isPulling.value).toBe(false)
    })

    it('2 回目以降: Pull 前のバックアップに戻り、記録も Pull 前の状態に戻る', async () => {
      f.stage()
      await pullFromGitHub(false)

      expect(stores.lastKnownCommitSha.value).toBe('local-sha')
      expect(stores.lastPulledPushCount.value).toBe(7)
      expect(appState.isPullCompleted).toBe(false)
      expect(mocks.setPersistedPulledOnce).not.toHaveBeenCalled()
      expect(mocks.saveNotes).not.toHaveBeenCalled()
      expect(mocks.saveLeaves).not.toHaveBeenCalled()
      expect(mocks.setLastPushedSnapshot).not.toHaveBeenCalled()
      // バックアップへ戻る（IndexedDB もメモリも）
      expect(mocks.restoreFromBackup).toHaveBeenCalledWith(backup)
      expect(stores.notes.value).toEqual(backup.notes)
      expect(stores.leaves.value).toEqual(backup.leaves)
      // Pull 開始で立てた cacheBroken は、Pull 前の値（false）に戻る。pulledOnce は変わらない
      expect(mocks.setPersistedCacheBroken).toHaveBeenNthCalledWith(1, 'owner/repo', true)
      expect(mocks.setPersistedCacheBroken).toHaveBeenLastCalledWith('owner/repo', false)
      expect(getLocalCompleteness()).toBe('complete')
      expect(stores.isPulling.value).toBe(false)
    })
  })
}
