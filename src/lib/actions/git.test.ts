// @vitest-environment jsdom
// #147 綻び2 のスクロールリセットは document.querySelectorAll と実 scrollTop を
// 触るため jsdom が要る。既存 50 件は node でも jsdom でも全パスすることを確認済み
// （setImmediate 等の Node グローバルは jsdom 環境でも利用可能）。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AUTO_PUSH_INTERVAL_MIN_SEC, PUSH_TIMEOUT_MS } from '../sync/constants'

type ValueStore<T> = { value: T }

function createStore<T>(value: T): ValueStore<T> {
  return { value }
}

const stores = vi.hoisted(() => ({
  settings: createStore({ token: 'token', repoName: 'owner/repo', branch: 'main' }),
  notes: createStore([{ id: 'note-1', name: 'Note', parentId: null, order: 0 }]),
  leaves: createStore([{ id: 'leaf-1', noteId: 'note-1', content: 'content', order: 0 }]),
  // #293: pushCount 以外のフィールド（version/notes/leaves）も実 Metadata 型に揃えておく。
  // {pushCount:number} のみだと #293 テストで他フィールドの非破壊性を検証する際に
  // excess property error（svelte-check）になるため。
  metadata: createStore({ version: 1, notes: {}, leaves: {}, pushCount: 1 }),
  isDirty: createStore(true),
  isPulling: createStore(false),
  isPushing: createStore(false),
  isPushingBackground: createStore(false),
  isStale: createStore(false),
  lastPushTime: createStore(0),
  lastKnownCommitSha: createStore<string | null>('local-sha'),
  lastPulledPushCount: createStore(0),
  isArchiveLoaded: createStore(false),
  archiveNotes: createStore([]),
  archiveLeaves: createStore([]),
  archiveMetadata: createStore({ pushCount: 0 }),
  leftNote: createStore(null),
  leftLeaf: createStore(null),
  rightNote: createStore(null),
  rightLeaf: createStore(null),
  leftView: createStore('tree'),
  leftWorld: createStore('home'),
  focusedPane: createStore('left'),
}))

const appState = vi.hoisted(() => ({
  isArchiveLoading: false,
  pendingRepoSync: false,
  isFirstPriorityFetched: true,
  isPullCompleted: true,
  isLoadingUI: false,
  selectedIndexLeft: 0,
  selectedIndexRight: 0,
  loadingLeafIds: new Set<string>(),
  leafSkeletonMap: new Map(),
  // #147 綻び2: リポ切替起因 Pull かの判定に使う（既定は通常 pull=false）
  repoChangePending: false,
  // #297 S-c: 同期中にリポ切替された場合の保留 rehydrate 先
  pendingRehydrateRepo: null as string | null,
}))

const diagnostics = vi.hoisted(() => ({ recordDiag: vi.fn() }))
vi.mock('../diagnostics/record', () => ({ recordDiag: diagnostics.recordDiag }))

const mocks = vi.hoisted(() => ({
  choiceAsync: vi.fn(),
  confirmAsync: vi.fn(),
  showPullToast: vi.fn(),
  showPushToast: vi.fn(),
  // #238: Push 完了トースト専用入口（通常完了・タイムアウト・orphan 遅延成功）
  showPushCompletionToast: vi.fn(),
  showStickyPushToast: vi.fn(),
  setPushToastAction: vi.fn(),
  clearPushToast: vi.fn(),
  // #238: Push 進捗カウントダウン
  setPushToastCountdown: vi.fn(),
  // #238: canSync を差し替え可能に（既定は許可。vi.fn(impl) の既定実装は
  // clearAllMocks で消えないため、テスト側は mockReturnValueOnce で上書きする）
  canSync: vi.fn(() => ({ canPull: true, canPush: true })),
  focusEditor: vi.fn(),
  executePush: vi.fn(),
  executePull: vi.fn(),
  executeStaleCheck: vi.fn(),
  fetchRemotePushCount: vi.fn(),
  testGitHubConnection: vi.fn(),
  translateGitHubMessage: vi.fn((message: string, ..._rest: unknown[]) => message),
  clearAllChanges: vi.fn(),
  flushPendingSaves: vi.fn(),
  flushAllEditors: vi.fn(),
  getActiveEditorPane: vi.fn(() => null),
  getPersistedDirtyFlag: vi.fn(() => false),
  setLastPushedSnapshot: vi.fn(),
  refreshDirtyState: vi.fn(),
  setPushInFlightAt: vi.fn(),
  // #235: 既定「フラグなし」。orphan 継続処理の guarded clear は no-op になる
  getPushInFlightAt: vi.fn((): number | undefined => undefined),
  // #235: 既定は「救済しない」（従来の stale ダイアログ経路を維持）
  tryRescueStalePush: vi.fn(() => false),
  pushToGitHub: vi.fn(),
  saveNotes: vi.fn(),
  saveLeaves: vi.fn(),
  createBackup: vi.fn(async () => ({ notes: [], leaves: [] })),
  restoreFromBackup: vi.fn(),
  clearAllData: vi.fn(),
  // #297: 既定は「rehydrate 実行中でない」＝即解決。個別テストで
  // mockReturnValueOnce により制御可能な Promise に差し替える。
  waitForRehydrate: vi.fn(() => Promise.resolve()),
  // #297 S-c: 同期中にリポ切替された場合、予約 pull 開始前に呼ばれる
  rehydrateForRepo: vi.fn(async () => {}),
  restoreStateFromUrl: vi.fn(async () => {}),
  getPersistedCacheState: vi.fn((_repo: string) => ({ pulledOnce: true, cacheBroken: false })),
  setPersistedCacheBroken: vi.fn((_repo: string, _value: boolean) => {}),
  setPersistedPulledOnce: vi.fn((_repo: string) => {}),
  saveArchiveNotes: vi.fn(),
  saveArchiveLeaves: vi.fn(),
  // #332 D: 端末のアーカイブのキャッシュ。既定は空（アーカイブを使っていない）
  loadArchiveCacheForRepo: vi.fn(
    async (): Promise<{ notes: unknown[]; leaves: unknown[] } | null> => ({
      notes: [],
      leaves: [],
    })
  ),
}))

vi.mock('../stores', () => ({
  ...stores,
  clearAllChanges: mocks.clearAllChanges,
  getPersistedDirtyFlag: mocks.getPersistedDirtyFlag,
  executeStaleCheck: mocks.executeStaleCheck,
  setLastPushedSnapshot: mocks.setLastPushedSnapshot,
  addLeafToBaseline: vi.fn(),
  addNotesToBaseline: vi.fn(),
  refreshDirtyState: mocks.refreshDirtyState,
  flushPendingSaves: mocks.flushPendingSaves,
  leafStatsStore: { addLeaf: vi.fn() },
  archiveLeafStatsStore: { rebuild: vi.fn(), reset: vi.fn() },
  setArchiveBaseline: vi.fn(),
  pullProgressStore: { start: vi.fn(), increment: vi.fn(), reset: vi.fn() },
  flushAllEditors: mocks.flushAllEditors,
  discardPendingCacheSaves: vi.fn(),
  getActiveEditorPane: mocks.getActiveEditorPane,
  tryRescueStalePush: mocks.tryRescueStalePush,
  waitForRehydrate: mocks.waitForRehydrate,
  rehydrateForRepo: mocks.rehydrateForRepo,
}))

vi.mock('../api', () => ({
  executePush: mocks.executePush,
  executePull: mocks.executePull,
  testGitHubConnection: mocks.testGitHubConnection,
  translateGitHubMessage: mocks.translateGitHubMessage,
  canSync: mocks.canSync,
  fetchRemotePushCount: mocks.fetchRemotePushCount,
}))

vi.mock('../ui', () => ({
  choiceAsync: mocks.choiceAsync,
  confirmAsync: mocks.confirmAsync,
  showPullToast: mocks.showPullToast,
  showPushToast: mocks.showPushToast,
  showPushCompletionToast: mocks.showPushCompletionToast,
  showStickyPushToast: mocks.showStickyPushToast,
  setPushToastAction: mocks.setPushToastAction,
  clearPushToast: mocks.clearPushToast,
  setPushToastCountdown: mocks.setPushToastCountdown,
}))

vi.mock('../data', () => ({
  loadArchiveCacheForRepo: mocks.loadArchiveCacheForRepo,
  clearAllData: mocks.clearAllData,
  createBackup: mocks.createBackup,
  restoreFromBackup: mocks.restoreFromBackup,
  saveNotes: mocks.saveNotes,
  saveLeaves: mocks.saveLeaves,
  getPushInFlightAt: mocks.getPushInFlightAt,
  setPushInFlightAt: mocks.setPushInFlightAt,
  getPersistedCacheState: mocks.getPersistedCacheState,
  setPersistedCacheBroken: mocks.setPersistedCacheBroken,
  setPersistedPulledOnce: mocks.setPersistedPulledOnce,
  saveArchiveNotes: mocks.saveArchiveNotes,
  saveArchiveLeaves: mocks.saveArchiveLeaves,
}))

vi.mock('../utils', () => ({
  isNoteSaveable: () => true,
  isLeafSaveable: () => true,
}))

vi.mock('../app-state.svelte', () => ({
  appState,
  appActions: {
    pushToGitHub: mocks.pushToGitHub,
    resetLeafStats: vi.fn(),
    rebuildLeafStats: vi.fn(),
    restoreStateFromUrl: mocks.restoreStateFromUrl,
    getEditorView: vi.fn(() => ({ focusEditor: mocks.focusEditor })),
  },
}))

// #321: 3方向マージの比較・反映。既定は「判定できない」（従来の3択だけが出る）
const mergeMocks = vi.hoisted(() => ({
  analyzeConflictMerge: vi.fn(
    async (
      _stale?: unknown,
      _settings?: unknown,
      _options?: { preferRemote?: boolean }
    ): Promise<unknown> => ({ status: 'unavailable', reason: 'remoteStateUnknown' })
  ),
  applyConflictMerge: vi.fn(
    async (_plan?: unknown, _settings?: unknown): Promise<unknown> => ({
      status: 'applied',
    })
  ),
}))
vi.mock('./conflict-merge', () => mergeMocks)

vi.mock('../navigation', () => ({
  getPriorityFromUrl: vi.fn(() => null),
}))

vi.mock('../i18n', () => ({
  _: {
    subscribe(run: (translate: (key: string) => string) => void) {
      run((key: string) => key)
      return () => {}
    },
  },
}))

vi.mock('svelte', () => ({
  get: () => (key: string) => key,
  tick: vi.fn(async () => {}),
}))

const { pushToGitHub, pullFromGitHub } = await import('./git')
const { resetLocalCompleteness } = await import('../stores/local-completeness')
const { getLastKnownContext, resetLastKnownContext } = await import('../sync/last-known-origin')
// #332 B: 手動 Push は、端末の内容が完全でないと確認が出る。既存のテストは「完全」な端末を前提にする
beforeEach(() => {
  resetLocalCompleteness({ pulledOnce: true, cacheBroken: false })
})
// #297 S-c: runPendingRepoSyncIfIdle は git.ts バレルには re-export されていない
// （正本は git-pull.ts）ため、単体テストのために直接 import する。
const { runPendingRepoSyncIfIdle } = await import('./git-pull')
// #254: insert-phase はモックせず実物を使う（push/pull preflight が待つことの結合検証）
const { beginMediaInsertPhase } = await import('../api/media/insert-phase')

/** マイクロタスク＋直近のマクロタスクを流しきる（preflight が進まないことの観測用） */
function flushTasks(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

describe('pushToGitHub stale handling', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    stores.isPulling.value = false
    stores.isPushing.value = false
    stores.isPushingBackground.value = false
    stores.isStale.value = false
    stores.lastKnownCommitSha.value = 'local-sha'
    stores.focusedPane.value = 'left'
    stores.lastPushTime.value = 0
    appState.isArchiveLoading = false
    appState.isFirstPriorityFetched = true
    appState.pendingRepoSync = false
    mocks.getActiveEditorPane.mockReturnValue(null)

    mocks.flushPendingSaves.mockResolvedValue(undefined)
    mocks.fetchRemotePushCount.mockResolvedValue({ status: 'success', pushCount: 2 })
    mocks.executeStaleCheck.mockResolvedValue({
      status: 'stale',
      localCommitSha: 'local-sha',
      remoteCommitSha: 'remote-sha',
    })
  })

  it('keeps the pull badge after a stale manual push is cancelled', async () => {
    mocks.choiceAsync.mockResolvedValue('cancel')

    await pushToGitHub()

    expect(stores.isStale.value).toBe(true)
    expect(mocks.executePush).not.toHaveBeenCalled()
    expect(stores.isPushing.value).toBe(false)
  })

  it('clears the pull badge when stale overwrite succeeds without app-data changes', async () => {
    stores.isStale.value = true
    mocks.choiceAsync.mockResolvedValue('push')
    mocks.executePush.mockResolvedValue({
      success: true,
      message: 'github.noChanges',
      variant: 'success',
      commitSha: 'remote-sha',
    })

    await pushToGitHub()

    expect(stores.lastKnownCommitSha.value).toBe('remote-sha')
    expect(stores.isStale.value).toBe(false)
    expect(mocks.clearAllChanges).not.toHaveBeenCalled()
    // #400: noChanges も固定 snapshot でベースラインを揃える（live state ではない）
    expect(mocks.setLastPushedSnapshot).toHaveBeenCalledTimes(1)
    expect(mocks.refreshDirtyState).toHaveBeenCalledTimes(1)
  })

  it('flushAllEditors is invoked before flushPendingSaves on push (#186)', async () => {
    // staleではなくup_to_dateにして通常の push パスを通す
    mocks.executeStaleCheck.mockResolvedValue({ status: 'up_to_date' })
    mocks.executePush.mockResolvedValue({
      success: true,
      message: 'github.pushSuccess',
      variant: 'success',
      commitSha: 'remote-sha',
    })

    const callOrder: string[] = []
    mocks.flushAllEditors.mockImplementation(() => callOrder.push('flushAllEditors'))
    mocks.flushPendingSaves.mockImplementation(async () => {
      callOrder.push('flushPendingSaves')
    })

    await pushToGitHub()

    expect(mocks.flushAllEditors).toHaveBeenCalledTimes(1)
    expect(callOrder).toEqual(['flushAllEditors', 'flushPendingSaves'])
  })

  it('does not call flushAllEditors when push is blocked at the entry guard (#186 lock invariant)', async () => {
    // canSync は常に true を返すモックなので、archive loading 経路で entry guard を発動させる
    appState.isArchiveLoading = true

    await pushToGitHub()

    expect(mocks.flushAllEditors).not.toHaveBeenCalled()
    expect(mocks.flushPendingSaves).not.toHaveBeenCalled()
  })

  it('restores editor focus to the active editor pane even if focusedPane is stale (#222)', async () => {
    const { appActions } = await import('../app-state.svelte')
    stores.focusedPane.value = 'left'
    mocks.getActiveEditorPane.mockReturnValue('right')
    mocks.executeStaleCheck.mockResolvedValue({ status: 'up_to_date' })
    mocks.executePush.mockResolvedValue({
      success: true,
      message: 'github.pushSuccess',
      variant: 'success',
      commitSha: 'remote-sha',
    })

    await pushToGitHub()

    expect(appActions.getEditorView).toHaveBeenCalledWith('right')
    expect(mocks.focusEditor).toHaveBeenCalledTimes(1)
  })

  it('releases isPushing lock when executePush hangs past PUSH_TIMEOUT_MS (#204)', async () => {
    // #204: executePush が永遠に pending のままになるケースを fake timers で再現する。
    // Promise.race 内のタイムアウト Promise が reject → finally で isPushing=false → UI ロック解除。
    // pushInFlightAt はクリアされず、orphan の遅延結果は observeOrphanPush が settle 時に
    // 観測する設計（#235。リロードで continuation ごと消えた場合の保険として
    // 次回 stale-check の tryRescueStalePush 救済も残る）のため、
    // setPushInFlightAt(undefined) はタイムアウト経路では呼ばれないことを確認する。
    mocks.executeStaleCheck.mockResolvedValue({ status: 'up_to_date' })
    let resolveExecute: ((v: unknown) => void) | undefined
    mocks.executePush.mockImplementation(
      () =>
        new Promise((res) => {
          resolveExecute = res
        })
    )

    vi.useFakeTimers()
    try {
      const pushPromise = pushToGitHub()
      // 30 秒進めてタイムアウトを発火
      await vi.advanceTimersByTimeAsync(30_000)
      await pushPromise

      expect(stores.isPushing.value).toBe(false)
      // タイムアウト経路では setPushInFlightAt(undefined) は呼ばない（救済機構のためフラグを残す）
      expect(mocks.setPushInFlightAt).toHaveBeenCalledWith(expect.any(Number)) // start 時の 1 回のみ
      expect(mocks.setPushInFlightAt).not.toHaveBeenCalledWith(undefined)
      // タイムアウト時の警告トーストが出ている（完了トースト入口・error は即時表示）
      expect(mocks.showPushCompletionToast).toHaveBeenCalledWith(expect.any(String), 'error')
      // #224: timeout 経路は sticky を error トーストで差し替える設計のため clearPushToast は呼ばない
      expect(mocks.clearPushToast).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
      // ぶらさがった executePush を resolve してメモリリークを避ける
      resolveExecute?.({ success: false, message: 'github.cancelled', variant: 'error' })
    }
  })
})

describe('pushToGitHub background phase (#206)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    stores.isPulling.value = false
    stores.isPushing.value = false
    stores.isPushingBackground.value = false
    stores.isStale.value = false
    stores.lastKnownCommitSha.value = 'local-sha'
    stores.lastPushTime.value = 0
    stores.notes.value = [{ id: 'note-1', name: 'Note', parentId: null, order: 0 }]
    stores.leaves.value = [{ id: 'leaf-1', noteId: 'note-1', content: 'orig', order: 0 }]
    appState.isArchiveLoading = false
    appState.isFirstPriorityFetched = true

    mocks.flushPendingSaves.mockResolvedValue(undefined)
    mocks.fetchRemotePushCount.mockResolvedValue({ status: 'success', pushCount: 2 })
    mocks.executeStaleCheck.mockResolvedValue({ status: 'up_to_date' })
  })

  it('switches isPushing→false and isPushingBackground→true after stale check passes (#206)', async () => {
    // executePush の中でフラグの状態を観測する
    let isPushingDuringPush: boolean | undefined
    let isPushingBackgroundDuringPush: boolean | undefined
    mocks.executePush.mockImplementation(async () => {
      isPushingDuringPush = stores.isPushing.value
      isPushingBackgroundDuringPush = stores.isPushingBackground.value
      return {
        success: true,
        message: 'github.pushSuccess',
        variant: 'success',
        commitSha: 'remote-sha',
      }
    })

    await pushToGitHub()

    expect(isPushingDuringPush).toBe(false)
    expect(isPushingBackgroundDuringPush).toBe(true)
    // 完了後は両方 false に戻る
    expect(stores.isPushing.value).toBe(false)
    expect(stores.isPushingBackground.value).toBe(false)
  })

  it('passes a fixed snapshot to executePush, immune to live-state mutation during background push (#206)', async () => {
    // executePush に渡された notes/leaves が live state と独立した snapshot であることを検証する
    let capturedNotes: unknown
    let capturedLeaves: unknown
    mocks.executePush.mockImplementation(async (args: { notes: unknown; leaves: unknown }) => {
      // Push 中に live state を破壊的に変更しても snapshot は不変であるべき
      stores.notes.value = []
      stores.leaves.value = [{ id: 'leaf-2', noteId: 'note-1', content: 'mutated', order: 0 }]
      capturedNotes = args.notes
      capturedLeaves = args.leaves
      return {
        success: true,
        message: 'github.pushSuccess',
        variant: 'success',
        commitSha: 'remote-sha',
      }
    })

    await pushToGitHub()

    expect(capturedNotes).toEqual([{ id: 'note-1', name: 'Note', parentId: null, order: 0 }])
    expect(capturedLeaves).toEqual([{ id: 'leaf-1', noteId: 'note-1', content: 'orig', order: 0 }])
  })

  it('updates the baseline with the snapshot (not live state) and refreshes dirty state (#206)', async () => {
    // Push 中に追記された変更は dirty として残るべきなので、setLastPushedSnapshot は固定 snapshot を、
    // refreshDirtyState は呼ばれて clearAllChanges は呼ばれないことを検証する。
    mocks.executePush.mockImplementation(async () => {
      // Push 中に live state を変更（追記）
      stores.leaves.value = [{ id: 'leaf-1', noteId: 'note-1', content: 'orig + new', order: 0 }]
      return {
        success: true,
        message: 'github.pushSuccess',
        variant: 'success',
        commitSha: 'remote-sha',
      }
    })

    await pushToGitHub()

    // setLastPushedSnapshot は live state ではなく snapshot で呼ばれる
    expect(mocks.setLastPushedSnapshot).toHaveBeenCalledTimes(1)
    const [snapNotes, snapLeaves] = mocks.setLastPushedSnapshot.mock.calls[0]
    expect(snapLeaves).toEqual([{ id: 'leaf-1', noteId: 'note-1', content: 'orig', order: 0 }])
    expect(snapNotes).toEqual([{ id: 'note-1', name: 'Note', parentId: null, order: 0 }])
    // clearAllChanges は使わず refreshDirtyState を使う
    expect(mocks.clearAllChanges).not.toHaveBeenCalled()
    expect(mocks.refreshDirtyState).toHaveBeenCalledTimes(1)
  })

  it('バックグラウンドフェーズ突入で sticky トーストを表示する (#224)', async () => {
    mocks.executePush.mockResolvedValue({
      success: true,
      message: 'github.pushSuccess',
      variant: 'success',
      commitSha: 'remote-sha',
    })

    await pushToGitHub()

    expect(mocks.showStickyPushToast).toHaveBeenCalledWith('toast.pushInProgress')
  })

  it('push 成功で sticky を成功トーストに差し替える (#224)', async () => {
    mocks.executePush.mockResolvedValue({
      success: true,
      message: 'github.pushSuccess',
      variant: 'success',
      commitSha: 'remote-sha',
    })

    await pushToGitHub()

    // 送信中は sticky、完了で success variant の完了トースト
    expect(mocks.showStickyPushToast).toHaveBeenCalledWith('toast.pushInProgress')
    expect(mocks.showPushCompletionToast).toHaveBeenCalledWith('github.pushSuccess', 'success')
    // 順序: sticky → success
    const stickyOrder = mocks.showStickyPushToast.mock.invocationCallOrder[0]
    const successCall = mocks.showPushCompletionToast.mock.calls.findIndex(
      ([, variant]) => variant === 'success'
    )
    const successOrder = mocks.showPushCompletionToast.mock.invocationCallOrder[successCall]
    expect(stickyOrder).toBeLessThan(successOrder)
  })

  it('想定外 push エラーで sticky を消して rethrow する (#224)', async () => {
    mocks.executePush.mockRejectedValueOnce(new Error('500'))

    await expect(pushToGitHub()).rejects.toThrow()

    expect(mocks.clearPushToast).toHaveBeenCalledTimes(1)
    expect(mocks.setPushInFlightAt).toHaveBeenCalledWith(undefined)
  })

  it('preflight で loading.pushing トーストを出す（①無変更の回帰確認）', async () => {
    mocks.executePush.mockResolvedValue({
      success: true,
      message: 'github.pushSuccess',
      variant: 'success',
      commitSha: 'remote-sha',
    })

    await pushToGitHub()

    expect(mocks.showPushToast).toHaveBeenCalledWith('loading.pushing')
  })
})

describe('pushToGitHub Phase 2成功時のmetadata.pushCount追従 (#293)', () => {
  // pushCount 以外のフィールド（notes/leaves/version）を非破壊性検証に使うため、
  // metadata の初期値は pushCount 以外にも意味のある内容を入れておく。
  // 初期値 9 は「更新後の新しい値（5）」「falsy値（0）」どちらとも区別できるよう選ぶ。
  const initialMetadata = () => ({
    version: 7,
    notes: { 'note-1': { id: 'note-1', order: 0 } },
    leaves: { 'leaf-1': { id: 'leaf-1', updatedAt: 123, order: 0 } },
    pushCount: 9,
  })
  const pushSuccessResult = {
    success: true,
    message: 'github.pushSuccess',
    variant: 'success' as const,
    commitSha: 'remote-sha',
  }
  const pushNoChangesResult = {
    success: true,
    message: 'github.noChanges',
    variant: 'success' as const,
    commitSha: 'remote-sha',
  }

  beforeEach(() => {
    vi.clearAllMocks()
    stores.isPulling.value = false
    stores.isPushing.value = false
    stores.isPushingBackground.value = false
    stores.isStale.value = false
    stores.lastKnownCommitSha.value = 'local-sha'
    stores.lastPushTime.value = 0
    stores.lastPulledPushCount.value = 9
    stores.notes.value = [{ id: 'note-1', name: 'Note', parentId: null, order: 0 }]
    stores.leaves.value = [{ id: 'leaf-1', noteId: 'note-1', content: 'orig', order: 0 }]
    stores.metadata.value = initialMetadata()
    stores.archiveMetadata.value = { pushCount: 3 }
    appState.isArchiveLoading = false
    appState.isFirstPriorityFetched = true

    mocks.flushPendingSaves.mockResolvedValue(undefined)
    mocks.executeStaleCheck.mockResolvedValue({ status: 'up_to_date' })
  })

  afterEach(() => {
    // このdescribeブロックのテストはstores.metadata.value（vi.hoistedの共有オブジェクト）を
    // 書き換えるため、後続の他describeブロックに漏れ出さないよう既定値に戻す。
    stores.metadata.value = { version: 1, notes: {}, leaves: {}, pushCount: 1 }
  })

  it('push成功（noChanges以外）でmetadata.value.pushCountがリモート最新値に更新され、lastPulledPushCountと揃う（デシジョンテーブル行2・主シナリオ）', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      mocks.fetchRemotePushCount.mockResolvedValue({ status: 'success', pushCount: 5 })
      mocks.executePush.mockResolvedValue(pushSuccessResult)

      await pushToGitHub()

      expect(stores.metadata.value.pushCount).toBe(5)
      expect(stores.lastPulledPushCount.value).toBe(5)
      // 整合性: 両者は常に同じ値に揃う
      expect(stores.metadata.value.pushCount).toBe(stores.lastPulledPushCount.value)
      // ついでにログ汚染がないことも確認（軽微）
      expect(errorSpy).not.toHaveBeenCalled()
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('push成功だが message==="github.noChanges" の場合、fetchRemotePushCount自体が呼ばれずmetadata.value.pushCountも変化しない（デシジョンテーブル行1）', async () => {
    mocks.executePush.mockResolvedValue(pushNoChangesResult)

    await pushToGitHub()

    expect(mocks.fetchRemotePushCount).not.toHaveBeenCalled()
    expect(stores.metadata.value.pushCount).toBe(9)
  })

  it('fetchRemotePushCountがnetwork_errorを返す場合、metadata.value.pushCount/lastPulledPushCountとも更新されず、push完了処理自体は正常に終わり成功トーストのままになる（デシジョンテーブル行3-6代表・異常系）', async () => {
    mocks.fetchRemotePushCount.mockResolvedValue({ status: 'network_error' })
    mocks.executePush.mockResolvedValue(pushSuccessResult)

    await expect(pushToGitHub()).resolves.toBeUndefined()

    expect(stores.metadata.value.pushCount).toBe(9)
    expect(stores.lastPulledPushCount.value).toBe(9)
    expect(mocks.showPushCompletionToast).toHaveBeenCalledWith('github.pushSuccess', 'success')
  })

  it.each([
    { status: 'auth_error' },
    { status: 'settings_invalid' },
    { status: 'empty_repository' },
  ])(
    'fetchRemotePushCountが$statusを返す場合もmetadata.value.pushCountは更新されない（同値分割の裏取り）',
    async ({ status }) => {
      mocks.fetchRemotePushCount.mockResolvedValue({ status })
      mocks.executePush.mockResolvedValue(pushSuccessResult)

      await pushToGitHub()

      expect(stores.metadata.value.pushCount).toBe(9)
      expect(stores.lastPulledPushCount.value).toBe(9)
    }
  )

  it('fetchRemotePushCount成功時のpushCountが0（falsy値）でも正しく反映される（||等の誤ったfalsyガードがないことの回帰防止）', async () => {
    mocks.fetchRemotePushCount.mockResolvedValue({ status: 'success', pushCount: 0 })
    mocks.executePush.mockResolvedValue(pushSuccessResult)

    await pushToGitHub()

    expect(stores.metadata.value.pushCount).toBe(0)
    expect(stores.lastPulledPushCount.value).toBe(0)
  })

  it('metadata.value.pushCount更新時に他フィールド（version/notes/leaves）は失われない（非破壊性）', async () => {
    mocks.fetchRemotePushCount.mockResolvedValue({ status: 'success', pushCount: 5 })
    mocks.executePush.mockResolvedValue(pushSuccessResult)

    await pushToGitHub()

    expect(stores.metadata.value.pushCount).toBe(5)
    expect(stores.metadata.value.version).toBe(7)
    expect(stores.metadata.value.notes).toEqual({ 'note-1': { id: 'note-1', order: 0 } })
    expect(stores.metadata.value.leaves).toEqual({
      'leaf-1': { id: 'leaf-1', updatedAt: 123, order: 0 },
    })
  })

  it('fetchRemotePushCount待機中に別処理がmetadata.valueの他フィールドを書き換えても、pushCount反映時に上書き消失しない（並行実行/race）', async () => {
    mocks.executePush.mockResolvedValue(pushSuccessResult)
    mocks.fetchRemotePushCount.mockImplementation(async () => {
      // await 中に他処理が metadata.value の別フィールドを書き換える。
      // 更新後の metadata.value = {...metadata.value, pushCount} が await 解決後の
      // 最新値を読んでいなければ、この version:42 は上書きで消える。
      stores.metadata.value = { ...stores.metadata.value, version: 42 }
      return { status: 'success', pushCount: 5 }
    })

    await pushToGitHub()

    expect(stores.metadata.value.pushCount).toBe(5)
    expect(stores.metadata.value.version).toBe(42)
  })

  it('noChanges（リモートと同じ内容）なら固定 snapshot でベースラインを揃えて dirty を解除する（#400）', async () => {
    // orphan の遅延成功などでリモートは既に手元と同じ内容。ベースラインが古いままだと dirty が残る
    stores.isDirty.value = true
    mocks.refreshDirtyState.mockImplementationOnce(() => {
      stores.isDirty.value = false
    })
    mocks.executePush.mockResolvedValue(pushNoChangesResult)

    await pushToGitHub()

    expect(mocks.setLastPushedSnapshot).toHaveBeenCalledTimes(1)
    const [snapNotes, snapLeaves] = mocks.setLastPushedSnapshot.mock.calls[0]
    expect(snapNotes).toEqual([{ id: 'note-1', name: 'Note', parentId: null, order: 0 }])
    expect(snapLeaves).toEqual([{ id: 'leaf-1', noteId: 'note-1', content: 'orig', order: 0 }])
    expect(mocks.refreshDirtyState).toHaveBeenCalledTimes(1)
    expect(stores.isDirty.value).toBe(false)
    expect(mocks.clearAllChanges).not.toHaveBeenCalled()
    // pushCount は変わっていないので取得しない
    expect(mocks.fetchRemotePushCount).not.toHaveBeenCalled()
  })

  it('noChanges の await 中に追記した編集は snapshot に吸収されず dirty として残る（#400）', async () => {
    mocks.executePush.mockImplementationOnce(async () => {
      stores.leaves.value = [{ id: 'leaf-1', noteId: 'note-1', content: 'orig + new', order: 0 }]
      return pushNoChangesResult
    })
    mocks.refreshDirtyState.mockImplementationOnce(() => {
      stores.isDirty.value = true
    })

    await pushToGitHub()

    const [, snapLeaves] = mocks.setLastPushedSnapshot.mock.calls[0]
    expect(snapLeaves).toEqual([{ id: 'leaf-1', noteId: 'note-1', content: 'orig', order: 0 }])
    expect(stores.isDirty.value).toBe(true)
  })

  it('noChangesでもlastKnownCommitSha/isStaleは従来どおり更新されるが、metadata.value.pushCountはそれとは独立して不変（回帰確認）', async () => {
    stores.isStale.value = true
    mocks.executePush.mockResolvedValue(pushNoChangesResult)

    await pushToGitHub()

    expect(stores.lastKnownCommitSha.value).toBe('remote-sha')
    expect(stores.isStale.value).toBe(false)
    expect(mocks.fetchRemotePushCount).not.toHaveBeenCalled()
    expect(stores.metadata.value.pushCount).toBe(9)
  })

  it('noChanges の HEAD は Push 成功由来にしない（他端末のコミットかもしれないため Pull 由来で記録。#316）', async () => {
    resetLastKnownContext()
    mocks.executePush.mockResolvedValue(pushNoChangesResult)

    await pushToGitHub()

    expect(getLastKnownContext('remote-sha')).toEqual({
      origin: 'pull',
      pushSha: null,
      pushParentSha: null,
    })
  })

  it('通常の Push 成功は Push 成功由来（親 SHA つき）で記録する（#316）', async () => {
    resetLastKnownContext()
    mocks.fetchRemotePushCount.mockResolvedValue({ status: 'success', pushCount: 5 })
    mocks.executePush.mockResolvedValue({ ...pushSuccessResult, parentSha: 'parent-sha' })

    await pushToGitHub()

    expect(getLastKnownContext('remote-sha')).toEqual({
      origin: 'push',
      pushSha: 'remote-sha',
      pushParentSha: 'parent-sha',
    })
  })

  it('archiveMetadata.value.pushCountは本Push成功処理で変化しない（home/archiveの非対称性の回帰確認）', async () => {
    mocks.fetchRemotePushCount.mockResolvedValue({ status: 'success', pushCount: 5 })
    mocks.executePush.mockResolvedValue(pushSuccessResult)

    await pushToGitHub()

    expect(stores.metadata.value.pushCount).toBe(5)
    expect(stores.archiveMetadata.value.pushCount).toBe(3)
  })
})

describe('手動 Push の ref 追従遅れ再確認: 進行表示とキャンセル (#316)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    stores.isPulling.value = false
    stores.isPushing.value = false
    stores.isPushingBackground.value = false
    stores.isStale.value = false
    stores.lastKnownCommitSha.value = 'local-sha'
    stores.lastPushTime.value = 0
    stores.notes.value = [{ id: 'note-1', name: 'Note', parentId: null, order: 0 }]
    stores.leaves.value = [{ id: 'leaf-1', noteId: 'note-1', content: 'orig', order: 0 }]
    appState.isArchiveLoading = false
    appState.isFirstPriorityFetched = true
    mocks.flushPendingSaves.mockResolvedValue(undefined)
    mocks.fetchRemotePushCount.mockResolvedValue({ status: 'success', pushCount: 2 })
  })

  it('再確認に入ると進行表示（トースト）とキャンセルボタンを出し、終われば片付ける', async () => {
    mocks.executeStaleCheck.mockImplementation(
      async (_s: unknown, _sha: unknown, opts?: { onLagRecheck?: () => void }) => {
        opts?.onLagRecheck?.()
        return { status: 'up_to_date' }
      }
    )
    mocks.executePush.mockResolvedValue({
      success: true,
      message: 'github.pushSuccess',
      variant: 'success',
      commitSha: 'new-sha',
      parentSha: 'local-sha',
    })

    await pushToGitHub()

    expect(mocks.showStickyPushToast).toHaveBeenCalledWith('loading.staleRechecking')
    const action = mocks.setPushToastAction.mock.calls.find((c) => c[0] !== null)?.[0]
    expect(action?.label).toBe('common.cancel')
    expect(action?.run).toBeTypeOf('function')
    // 再確認が終わったらアクションは下ろされる
    expect(mocks.setPushToastAction).toHaveBeenLastCalledWith(null)
    expect(mocks.executePush).toHaveBeenCalled()
  })

  it('キャンセルすると signal が貫通先で切れ、Push は送らず静かに中止する', async () => {
    let seenSignal: AbortSignal | undefined
    mocks.executeStaleCheck.mockImplementation(
      async (
        _s: unknown,
        _sha: unknown,
        opts?: { onLagRecheck?: () => void; signal?: AbortSignal }
      ) => {
        seenSignal = opts?.signal
        opts?.onLagRecheck?.()
        // ユーザーがトーストのキャンセルを押した状況を再現する
        const action = mocks.setPushToastAction.mock.calls.find((c) => c[0] !== null)?.[0]
        action?.run()
        return {
          status: 'check_failed',
          reason: { status: 'network_error', error: new Error('aborted') },
        }
      }
    )

    await pushToGitHub()

    expect(seenSignal?.aborted).toBe(true)
    expect(mocks.executePush).not.toHaveBeenCalled()
    // キャンセルはエラーではないので、失敗トーストは出さない
    expect(mocks.showPushCompletionToast).not.toHaveBeenCalled()
    expect(stores.isPushing.value).toBe(false)
  })

  it('無人の自動 Push では再確認の表示もキャンセルも出さない（signal も渡さない）', async () => {
    mocks.executeStaleCheck.mockImplementation(
      async (_s: unknown, _sha: unknown, opts?: { onLagRecheck?: () => void }) => {
        expect(opts?.onLagRecheck).toBeUndefined()
        return { status: 'up_to_date' }
      }
    )
    mocks.executePush.mockResolvedValue({
      success: true,
      message: 'github.pushSuccess',
      variant: 'success',
      commitSha: 'new-sha',
      parentSha: 'local-sha',
    })

    await pushToGitHub({ unattended: true })

    expect(mocks.showStickyPushToast).not.toHaveBeenCalledWith('loading.staleRechecking')
    expect(mocks.executePush).toHaveBeenCalled()
  })

  it('executeStaleCheck が例外を投げたら、再確認トーストとキャンセルボタンを片付けて例外を投げ直す', async () => {
    mocks.executeStaleCheck.mockImplementation(
      async (_s: unknown, _sha: unknown, opts?: { onLagRecheck?: () => void }) => {
        opts?.onLagRecheck?.()
        throw new Error('stale check exploded')
      }
    )

    await expect(pushToGitHub()).rejects.toThrow('stale check exploded')

    // 再確認の表示は出たが、例外経路でもアクションを下ろしトーストを消す
    expect(mocks.showStickyPushToast).toHaveBeenCalledWith('loading.staleRechecking')
    expect(mocks.setPushToastAction).toHaveBeenLastCalledWith(null)
    expect(mocks.clearPushToast).toHaveBeenCalled()
    expect(mocks.executePush).not.toHaveBeenCalled()
    expect(stores.isPushing.value).toBe(false)
  })
})

describe('メディア挿入フェーズの待ち合わせ (#254)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    stores.isPulling.value = false
    stores.isPushing.value = false
    stores.isPushingBackground.value = false
    stores.isStale.value = false
    stores.lastKnownCommitSha.value = 'local-sha'
    stores.lastPushTime.value = 0
    stores.notes.value = [{ id: 'note-1', name: 'Note', parentId: null, order: 0 }]
    stores.leaves.value = [{ id: 'leaf-1', noteId: 'note-1', content: 'orig', order: 0 }]
    appState.isArchiveLoading = false
    appState.isFirstPriorityFetched = true
    appState.isPullCompleted = true

    mocks.flushPendingSaves.mockResolvedValue(undefined)
    mocks.fetchRemotePushCount.mockResolvedValue({ status: 'success', pushCount: 2 })
    mocks.executeStaleCheck.mockResolvedValue({ status: 'up_to_date' })
    mocks.executePush.mockResolvedValue({
      success: true,
      message: 'github.pushSuccess',
      variant: 'success',
      commitSha: 'remote-sha',
    })
  })

  it('Push preflight は挿入フェーズ着地を待ち、着地後の内容をスナップショットする（添付直後 Push の no-op 防止）', async () => {
    const end = beginMediaInsertPhase()
    try {
      const pushDone = pushToGitHub()
      await flushTasks()
      // 挿入フェーズが開いている間は preflight が進まない（ロックだけ取得済み）
      expect(stores.isPushing.value).toBe(true)
      expect(mocks.flushAllEditors).not.toHaveBeenCalled()
      expect(mocks.executePush).not.toHaveBeenCalled()

      // 挿入着地（attachMediaFiles の deps.insert → store 反映）を模擬してからフェーズ終了
      stores.leaves.value = [
        {
          id: 'leaf-1',
          noteId: 'note-1',
          content: 'orig\n![a](https://example.com/a.png)',
          order: 0,
        },
      ]
      end()
      await pushDone
    } finally {
      end()
    }

    // 挿入後の内容が送信スナップショットに入っている＝「変更なし」no-op にならない
    expect(mocks.executePush).toHaveBeenCalledTimes(1)
    const args = mocks.executePush.mock.calls[0][0]
    expect(args.leaves).toEqual([
      {
        id: 'leaf-1',
        noteId: 'note-1',
        content: 'orig\n![a](https://example.com/a.png)',
        order: 0,
      },
    ])
  })

  it('Pull preflight も挿入フェーズ着地を待つ（挿入前の clean 誤認による上書き防止）', async () => {
    const end = beginMediaInsertPhase()
    try {
      const pullDone = pullFromGitHub(false)
      await flushTasks()
      // 挿入フェーズが開いている間は flush にも stale check にも進まない
      expect(stores.isPulling.value).toBe(true)
      expect(mocks.flushAllEditors).not.toHaveBeenCalled()
      expect(mocks.executeStaleCheck).not.toHaveBeenCalled()

      end()
      await pullDone
    } finally {
      end()
    }
    // 挿入着地後に composition flush（IME 中の着地を store へ反映）→ stale check の順で進む。
    // up_to_date + isPullCompleted なので実 Pull なしで終了
    expect(mocks.flushAllEditors).toHaveBeenCalledTimes(1)
    expect(mocks.executeStaleCheck).toHaveBeenCalledTimes(1)
    expect(stores.isPulling.value).toBe(false)
  })

  it('挿入フェーズが開いていなければ Push は従来どおり即進む（回帰確認）', async () => {
    await pushToGitHub()
    expect(mocks.executePush).toHaveBeenCalledTimes(1)
  })
})

describe('pushToGitHub preflight rescue / unattended (#235)', () => {
  const staleResult = {
    status: 'stale',
    localCommitSha: 'local-sha',
    remoteCommitSha: 'remote-sha',
  }
  const checkFailedResult = {
    status: 'check_failed',
    reason: { status: 'network_error' },
  }
  const pushSuccessResult = {
    success: true,
    message: 'github.pushSuccess',
    variant: 'success',
    commitSha: 'remote-sha',
  }

  beforeEach(() => {
    vi.clearAllMocks()
    stores.isPulling.value = false
    stores.isPushing.value = false
    stores.isPushingBackground.value = false
    stores.isStale.value = false
    stores.lastKnownCommitSha.value = 'local-sha'
    stores.lastPushTime.value = 0
    appState.isArchiveLoading = false
    appState.isFirstPriorityFetched = true
    mocks.getActiveEditorPane.mockReturnValue(null)

    mocks.flushPendingSaves.mockResolvedValue(undefined)
    mocks.fetchRemotePushCount.mockResolvedValue({ status: 'success', pushCount: 2 })
    // clearAllMocks は mockReturnValue を消さないため、#235 の既定値を明示的に再設定する
    mocks.tryRescueStalePush.mockReturnValue(false)
    mocks.getPushInFlightAt.mockReturnValue(undefined)
  })

  it('stale でも tryRescueStalePush が true なら、ダイアログなしで Push を続行する（#235 主シナリオの土台）', async () => {
    mocks.executeStaleCheck.mockResolvedValue(staleResult)
    mocks.tryRescueStalePush.mockReturnValue(true)
    mocks.executePush.mockResolvedValue(pushSuccessResult)

    await pushToGitHub()

    expect(mocks.tryRescueStalePush).toHaveBeenCalledExactlyOnceWith(staleResult, 'Push preflight')
    expect(mocks.choiceAsync).not.toHaveBeenCalled()
    expect(mocks.executePush).toHaveBeenCalledTimes(1)
  })

  it('stale で救済不成立のとき、救済判定がダイアログ表示より先に走り、cancel の3択フローは従来どおり', async () => {
    mocks.executeStaleCheck.mockResolvedValue(staleResult)
    mocks.tryRescueStalePush.mockReturnValue(false)
    mocks.choiceAsync.mockResolvedValue('cancel')

    await pushToGitHub()

    expect(mocks.tryRescueStalePush).toHaveBeenCalledTimes(1)
    expect(mocks.choiceAsync).toHaveBeenCalledTimes(1)
    expect(mocks.tryRescueStalePush.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.choiceAsync.mock.invocationCallOrder[0]
    )
    // 従来の cancel 挙動維持（Push しない・赤バッジ維持）
    expect(mocks.executePush).not.toHaveBeenCalled()
    expect(stores.isStale.value).toBe(true)
  })

  it('unattended: check_failed なら Push を静かに中止する（auto-push の無人スキップ）', async () => {
    mocks.executeStaleCheck.mockResolvedValue(checkFailedResult)

    await pushToGitHub({ unattended: true })

    expect(mocks.executePush).not.toHaveBeenCalled()
    expect(mocks.choiceAsync).not.toHaveBeenCalled()
    // loading.pushing を含めトーストは一切出さない（静かにスキップ）
    expect(mocks.showPushToast).not.toHaveBeenCalled()
    expect(mocks.showPushCompletionToast).not.toHaveBeenCalled()
    expect(stores.isPushing.value).toBe(false)
  })

  // #360 T37: 手動 Push も、リモートの状態が取れなければ中止してエラーにする
  it('手動 Push は check_failed なら中止し、エラーを 1 回出して、ロックを戻す', async () => {
    mocks.executeStaleCheck.mockResolvedValue(checkFailedResult)

    await pushToGitHub()

    expect(mocks.executePush).not.toHaveBeenCalled()
    expect(mocks.choiceAsync).not.toHaveBeenCalled()
    expect(mocks.showPushCompletionToast).toHaveBeenCalledExactlyOnceWith(
      'github.networkError',
      'error'
    )
    expect(stores.isPushing.value).toBe(false)
    expect(stores.isPushingBackground.value).toBe(false)
  })

  it.each([
    [
      'リポ取得 401',
      { status: 'auth_error', httpStatus: 401, stage: 'repo' },
      'github.repoFetchFailed (E-1002/401)',
    ],
    [
      'リポ取得 404',
      { status: 'network_error', httpStatus: 404, stage: 'repo' },
      'github.repoFetchFailed (E-1002/404)',
    ],
    [
      'ブランチ取得 403',
      { status: 'auth_error', httpStatus: 403, stage: 'ref' },
      'github.branchFetchFailed (E-1005/403)',
    ],
    ['トークン未設定', { status: 'settings_invalid' }, 'github.tokenNotSet (E-1018)'],
    ['通信例外', { status: 'network_error' }, 'github.networkError (E-1017)'],
    ['想定外の形', 'x', 'toast.pushAbortedCheckFailed (E-5003)'],
  ])('手動 Push の中止の文言（旧送信側と同じ割り当て）: %s', async (_n, reason, text) => {
    const actual =
      await vi.importActual<typeof import('../api/sync-handlers')>('../api/sync-handlers')
    mocks.translateGitHubMessage.mockImplementationOnce(actual.translateGitHubMessage)
    stores.settings.value = {
      ...stores.settings.value,
      token: (reason as { status?: string }).status === 'settings_invalid' ? '' : 'token',
    }
    mocks.executeStaleCheck.mockResolvedValue({ status: 'check_failed', reason })
    await pushToGitHub()
    expect(mocks.executePush).not.toHaveBeenCalled()
    expect(mocks.showPushCompletionToast).toHaveBeenCalledExactlyOnceWith(text, 'error')
  })

  it('手動 Push の中止の文言: レート制限（403＋制限ヘッダ・429）は github.rateLimited 系', async () => {
    const actual =
      await vi.importActual<typeof import('../api/sync-handlers')>('../api/sync-handlers')
    const rateLimitInfo = { isRateLimited: true }
    for (const reason of [
      { status: 'auth_error', httpStatus: 403, stage: 'repo', rateLimitInfo },
      { status: 'network_error', httpStatus: 429, stage: 'ref', rateLimitInfo },
    ]) {
      mocks.showPushCompletionToast.mockClear()
      mocks.translateGitHubMessage.mockClear()
      mocks.translateGitHubMessage.mockImplementationOnce(actual.translateGitHubMessage)
      mocks.executeStaleCheck.mockResolvedValue({ status: 'check_failed', reason })
      await pushToGitHub()
      expect(mocks.translateGitHubMessage).toHaveBeenCalledWith(
        'github.rateLimited',
        expect.anything(),
        rateLimitInfo,
        undefined,
        reason.stage === 'ref' ? 'E-1003' : 'E-1001',
        reason.httpStatus
      )
      // 最終文言: 文言のキー（テストの翻訳は恒等）に「(コード/HTTP ステータス)」が付く
      expect(mocks.showPushCompletionToast).toHaveBeenCalledExactlyOnceWith(
        `github.rateLimitedNoTime (${reason.stage === 'ref' ? 'E-1003' : 'E-1001'}/${reason.httpStatus})`,
        'error'
      )
      expect(mocks.executePush).not.toHaveBeenCalled()
    }
  })

  it('空のリポ（empty_repository → up_to_date）は中止せず初回 Push できる', async () => {
    mocks.executeStaleCheck.mockResolvedValue({ status: 'up_to_date' })
    mocks.executePush.mockResolvedValue(pushSuccessResult)
    await pushToGitHub()
    expect(mocks.executePush).toHaveBeenCalledTimes(1)
  })

  it('unattended 指定でも up_to_date なら通常どおり Push する', async () => {
    mocks.executeStaleCheck.mockResolvedValue({ status: 'up_to_date' })
    mocks.executePush.mockResolvedValue(pushSuccessResult)

    await pushToGitHub({ unattended: true })

    expect(mocks.executePush).toHaveBeenCalledTimes(1)
    expect(mocks.choiceAsync).not.toHaveBeenCalled()
  })

  it('unattended + stale + 救済成立で、ダイアログなしに Push する（#235 主シナリオ）', async () => {
    mocks.executeStaleCheck.mockResolvedValue(staleResult)
    mocks.tryRescueStalePush.mockReturnValue(true)
    mocks.executePush.mockResolvedValue(pushSuccessResult)

    await pushToGitHub({ unattended: true })

    expect(mocks.choiceAsync).not.toHaveBeenCalled()
    expect(mocks.executePush).toHaveBeenCalledTimes(1)
  })
})

describe('observeOrphanPush: タイムアウト後の遅延結果観測 (#235)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    // リポ一致ガードのテストで書き換えるため毎回リセット
    stores.settings.value = { token: 'token', repoName: 'owner/repo', branch: 'main' }
    stores.isPulling.value = false
    stores.isPushing.value = false
    stores.isPushingBackground.value = false
    stores.isStale.value = false
    stores.lastKnownCommitSha.value = 'local-sha'
    stores.lastPushTime.value = 0
    appState.isArchiveLoading = false
    appState.isFirstPriorityFetched = true
    mocks.getActiveEditorPane.mockReturnValue(null)

    mocks.flushPendingSaves.mockResolvedValue(undefined)
    mocks.fetchRemotePushCount.mockResolvedValue({ status: 'success', pushCount: 2 })
    mocks.executeStaleCheck.mockResolvedValue({ status: 'up_to_date' })
    mocks.tryRescueStalePush.mockReturnValue(false)
    mocks.getPushInFlightAt.mockReturnValue(undefined)
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  /**
   * executePush を pending のまま PUSH_TIMEOUT_MS を経過させ、タイムアウト経路で
   * pushToGitHub を return させる（#204 テストの fake timers パターン踏襲）。
   * 戻り値の resolvePush / rejectPush で orphan の遅延 settle を再現できる。
   * stamp は pushToGitHub が setPushInFlightAt に設定した飛行中マーカー。
   */
  async function runTimeoutPush(): Promise<{
    resolvePush: (v: unknown) => void
    rejectPush: (e: unknown) => void
    stamp: number
  }> {
    let resolvePush: ((v: unknown) => void) | undefined
    let rejectPush: ((e: unknown) => void) | undefined
    // 着地の手順に入ったあとで応答が途切れた Push（orphan）。着地前は #433 で打ち切られ orphan にならない
    mocks.executePush.mockImplementation((opts: { onLandingStart?: () => void }) => {
      opts.onLandingStart?.()
      return new Promise((res, rej) => {
        resolvePush = res
        rejectPush = rej
      })
    })

    vi.useFakeTimers()
    const pushPromise = pushToGitHub()
    await vi.advanceTimersByTimeAsync(30_000)
    await pushPromise
    // settle 後の then チェーンを実時間で flush するため real timers に戻す
    vi.useRealTimers()

    const stampCall = mocks.setPushInFlightAt.mock.calls.find(([v]) => typeof v === 'number')
    expect(stampCall).toBeDefined()
    return { resolvePush: resolvePush!, rejectPush: rejectPush!, stamp: stampCall![0] as number }
  }

  /** observeOrphanPush の then チェーンを flush する */
  const flushThenChain = () => new Promise((r) => setTimeout(r, 0))

  it('遅延成功: SHA を追従・stale 解消・pushLateSuccess トースト・自分の飛行中フラグをクリアする', async () => {
    const { resolvePush, stamp } = await runTimeoutPush()
    stores.isStale.value = true
    // 飛行中フラグは自分の stamp のまま（後続 Push なし）
    mocks.getPushInFlightAt.mockReturnValue(stamp)

    resolvePush({
      success: true,
      message: 'github.pushSuccess',
      variant: 'success',
      commitSha: 'late-sha',
    })
    await flushThenChain()

    expect(stores.lastKnownCommitSha.value).toBe('late-sha')
    expect(stores.isStale.value).toBe(false)
    expect(mocks.showPushCompletionToast).toHaveBeenCalledWith('toast.pushLateSuccess', 'success')
    expect(mocks.setPushInFlightAt).toHaveBeenCalledWith(undefined)
  })

  it('settle 時に飛行中フラグが後続 Push の値（不一致）なら、盲目追従せず stale check で実リモート HEAD に揃える', async () => {
    // 後続 Push が挟まった兆候。settle 順 ≠ ref 更新順があり得るため
    // 戻り値の commitSha には盲目追従せず、実リモート HEAD を確認する。
    // align するのは「リモート HEAD = 自分の orphan コミット」と確認できた
    // 場合のみ（このテストでは remoteCommitSha === late-sha）。
    // guarded clear は「自分が設定した値のときだけ」クリアする
    // （後続 Push の救済マーカーを壊さない）ためフラグにも触らない。
    const { resolvePush, stamp } = await runTimeoutPush()
    mocks.getPushInFlightAt.mockReturnValue(stamp + 999)
    mocks.executeStaleCheck.mockResolvedValue({
      status: 'stale',
      localCommitSha: 'local-sha',
      remoteCommitSha: 'late-sha',
    })

    resolvePush({
      success: true,
      message: 'github.pushSuccess',
      variant: 'success',
      commitSha: 'late-sha',
    })
    await flushThenChain()

    expect(mocks.setPushInFlightAt).not.toHaveBeenCalledWith(undefined)
    // 検証（stale check）を経て、実リモート HEAD = orphan コミットに揃う
    expect(stores.lastKnownCommitSha.value).toBe('late-sha')
    expect(mocks.executeStaleCheck).toHaveBeenLastCalledWith(stores.settings.value, 'local-sha')
    expect(mocks.showPushCompletionToast).not.toHaveBeenCalledWith(
      'toast.pushLateSuccess',
      'success'
    )
  })

  it('不一致 + stale だがリモート HEAD が第三者のコミット: align せず通常の stale フローに委ねる', async () => {
    // 第三者（別デバイス）のコミットに揃えると真正な divergence を隠し、
    // 次の Push が無警告上書きになるため、何もしない
    const { resolvePush, stamp } = await runTimeoutPush()
    mocks.getPushInFlightAt.mockReturnValue(stamp + 999)
    mocks.executeStaleCheck.mockResolvedValue({
      status: 'stale',
      localCommitSha: 'local-sha',
      remoteCommitSha: 'third-party-sha',
    })

    resolvePush({
      success: true,
      message: 'github.pushSuccess',
      variant: 'success',
      commitSha: 'late-sha',
    })
    await flushThenChain()

    expect(stores.lastKnownCommitSha.value).toBe('local-sha')
    expect(mocks.showPushCompletionToast).not.toHaveBeenCalledWith(
      'toast.pushLateSuccess',
      'success'
    )
    expect(mocks.setPushInFlightAt).not.toHaveBeenCalledWith(undefined)
  })

  it('不一致 + 検証の stale check await 中にリポが切り替わった: align せず全書き込みをスキップする', async () => {
    // M1 のリポ一致ガードは continuation 冒頭だけでなく、検証 await 後にも
    // 再チェックされる（await 中の切替窓を塞ぐ）
    const { resolvePush, stamp } = await runTimeoutPush()
    mocks.getPushInFlightAt.mockReturnValue(stamp + 999)
    mocks.executeStaleCheck.mockImplementation(async () => {
      // stale check の応答待ちの間にユーザーがリポを切り替えた状況を再現
      stores.settings.value = { ...stores.settings.value, repoName: 'owner/other-repo' }
      return {
        status: 'stale',
        localCommitSha: 'local-sha',
        remoteCommitSha: 'late-sha',
      }
    })

    resolvePush({
      success: true,
      message: 'github.pushSuccess',
      variant: 'success',
      commitSha: 'late-sha',
    })
    await flushThenChain()

    // remoteCommitSha === late-sha（align 条件は満たす）でもリポ再チェックで止まる
    expect(stores.lastKnownCommitSha.value).toBe('local-sha')
    expect(mocks.showPushCompletionToast).not.toHaveBeenCalledWith(
      'toast.pushLateSuccess',
      'success'
    )
    expect(mocks.setPushInFlightAt).not.toHaveBeenCalledWith(undefined)
  })

  it('不一致 + stale check が up_to_date: 既に整合しているので何もしない', async () => {
    const { resolvePush, stamp } = await runTimeoutPush()
    mocks.getPushInFlightAt.mockReturnValue(stamp + 999)
    mocks.executeStaleCheck.mockResolvedValue({ status: 'up_to_date' })

    resolvePush({
      success: true,
      message: 'github.pushSuccess',
      variant: 'success',
      commitSha: 'late-sha',
    })
    await flushThenChain()

    expect(stores.lastKnownCommitSha.value).toBe('local-sha')
    expect(mocks.showPushCompletionToast).not.toHaveBeenCalledWith(
      'toast.pushLateSuccess',
      'success'
    )
    expect(mocks.setPushInFlightAt).not.toHaveBeenCalledWith(undefined)
  })

  it('不一致 + stale check が check_failed: 何もせず次回の定期チェックに委ねる', async () => {
    const { resolvePush, stamp } = await runTimeoutPush()
    mocks.getPushInFlightAt.mockReturnValue(stamp + 999)
    mocks.executeStaleCheck.mockResolvedValue({ status: 'check_failed', reason: 'network' })

    resolvePush({
      success: true,
      message: 'github.pushSuccess',
      variant: 'success',
      commitSha: 'late-sha',
    })
    await flushThenChain()

    expect(stores.lastKnownCommitSha.value).toBe('local-sha')
    expect(mocks.showPushCompletionToast).not.toHaveBeenCalledWith(
      'toast.pushLateSuccess',
      'success'
    )
  })

  it('不一致 + stale check が例外: unhandledrejection にせず何もしない', async () => {
    const { resolvePush, stamp } = await runTimeoutPush()
    mocks.getPushInFlightAt.mockReturnValue(stamp + 999)
    mocks.executeStaleCheck.mockRejectedValue(new Error('network down'))

    resolvePush({
      success: true,
      message: 'github.pushSuccess',
      variant: 'success',
      commitSha: 'late-sha',
    })
    await flushThenChain()

    expect(stores.lastKnownCommitSha.value).toBe('local-sha')
    expect(mocks.showPushCompletionToast).not.toHaveBeenCalledWith(
      'toast.pushLateSuccess',
      'success'
    )
  })

  it('リポ切替後の settle（遅延成功）: 別リポの状態を汚さないよう全書き込みをスキップする', async () => {
    // M1: lastKnownCommitSha / isStale / pushInFlightAt は「現在リポ」スロット
    // 対象のため、settle 前にリポが切り替わっていたら一切書き込まない。
    // 旧リポの pushInFlightAt は残り、戻ったとき tryRescueStalePush が拾う。
    const { resolvePush, stamp } = await runTimeoutPush()
    stores.isStale.value = true
    mocks.getPushInFlightAt.mockReturnValue(stamp)
    stores.settings.value = { ...stores.settings.value, repoName: 'owner/other-repo' }

    resolvePush({
      success: true,
      message: 'github.pushSuccess',
      variant: 'success',
      commitSha: 'late-sha',
    })
    await flushThenChain()

    expect(stores.lastKnownCommitSha.value).toBe('local-sha')
    expect(stores.isStale.value).toBe(true)
    expect(mocks.showPushCompletionToast).not.toHaveBeenCalledWith(
      'toast.pushLateSuccess',
      'success'
    )
    expect(mocks.setPushInFlightAt).not.toHaveBeenCalledWith(undefined)
    // stale check 経由の検証も走らせない（preflight の 1 回だけ）
    expect(mocks.executeStaleCheck).toHaveBeenCalledTimes(1)
  })

  it('リポ切替後の settle（遅延 reject）: フラグにも触らず握りつぶす', async () => {
    const { rejectPush, stamp } = await runTimeoutPush()
    mocks.getPushInFlightAt.mockReturnValue(stamp)
    stores.settings.value = { ...stores.settings.value, repoName: 'owner/other-repo' }

    rejectPush(new Error('network down'))
    await flushThenChain()

    expect(stores.lastKnownCommitSha.value).toBe('local-sha')
    expect(mocks.setPushInFlightAt).not.toHaveBeenCalledWith(undefined)
  })

  it('別 Push 進行中の遅延成功（スロット一致）: SHA は反映するがトーストは出さない', async () => {
    // N2: 進行中 Push の sticky トースト（toast.pushInProgress）を
    // 成功トーストで消してしまわないため、通知はログに留める
    const { resolvePush, stamp } = await runTimeoutPush()
    stores.isStale.value = true
    stores.isPushingBackground.value = true
    mocks.getPushInFlightAt.mockReturnValue(stamp)

    resolvePush({
      success: true,
      message: 'github.pushSuccess',
      variant: 'success',
      commitSha: 'late-sha',
    })
    await flushThenChain()

    expect(stores.lastKnownCommitSha.value).toBe('late-sha')
    expect(stores.isStale.value).toBe(false)
    expect(mocks.showPushCompletionToast).not.toHaveBeenCalledWith(
      'toast.pushLateSuccess',
      'success'
    )
    expect(mocks.setPushInFlightAt).toHaveBeenCalledWith(undefined)
  })

  it('遅延失敗（success:false で resolve）: SHA は触らず、成功トーストも出さず、フラグだけクリアする', async () => {
    // フラグを残すと次の stale check が「Push 成功」と誤認して SHA を救済してしまう
    const { resolvePush, stamp } = await runTimeoutPush()
    mocks.getPushInFlightAt.mockReturnValue(stamp)

    resolvePush({ success: false, message: 'github.error', variant: 'error' })
    await flushThenChain()

    expect(stores.lastKnownCommitSha.value).toBe('local-sha')
    expect(mocks.showPushCompletionToast).not.toHaveBeenCalledWith(
      'toast.pushLateSuccess',
      'success'
    )
    expect(mocks.setPushInFlightAt).toHaveBeenCalledWith(undefined)
  })

  it('遅延 reject: unhandledrejection にせず、フラグだけクリアする', async () => {
    const { rejectPush, stamp } = await runTimeoutPush()
    mocks.getPushInFlightAt.mockReturnValue(stamp)

    // reject が観測されないと vitest が unhandled rejection としてテストを落とすため、
    // このテストが正常終了すること自体が「握りつぶし済み」の検証になる
    rejectPush(new Error('network down'))
    await flushThenChain()

    expect(stores.lastKnownCommitSha.value).toBe('local-sha')
    expect(mocks.setPushInFlightAt).toHaveBeenCalledWith(undefined)
  })

  it('success:true でも commitSha がなければ失敗側の分岐（SHA 追従もトーストもしない）', async () => {
    // observeOrphanPush の AND 条件（success && commitSha）の狙い撃ち
    const { resolvePush, stamp } = await runTimeoutPush()
    mocks.getPushInFlightAt.mockReturnValue(stamp)

    resolvePush({
      success: true,
      message: 'github.pushSuccess',
      variant: 'success',
      commitSha: undefined,
    })
    await flushThenChain()

    expect(stores.lastKnownCommitSha.value).toBe('local-sha')
    expect(mocks.showPushCompletionToast).not.toHaveBeenCalledWith(
      'toast.pushLateSuccess',
      'success'
    )
    expect(mocks.setPushInFlightAt).toHaveBeenCalledWith(undefined)
  })

  // #346: 自動 Push の間隔を最短の 15 秒にすると、PUSH_TIMEOUT_MS（30 秒）で UI ロックが外れた
  // 直後（元の Push の開始から 30 秒、最後の操作から 15 秒を過ぎている）に次の自動 Push が
  // 発火しうる。孤立した前回 Push（orphan）がまだ settle していない状態で次の無人 Push が来ても、
  // 既存の保護（pushInFlightAt の救済・preflight の stale 判定・orphan 観測の SHA 逆流ガード）で
  // 破綻しないことを縛る。
  describe('孤立した前回 Push が残ったまま次の自動 Push が来る（自動 Push 15 秒設定, #346）', () => {
    const secondResult = {
      success: true,
      message: 'github.pushSuccess',
      variant: 'success' as const,
      commitSha: 'second-sha',
    }

    it('orphan がリモートに届いていた場合: preflight が救済して次の Push は聞かずに進み、遅れて届いた orphan の結果で SHA が逆流しない', async () => {
      const { resolvePush, stamp } = await runTimeoutPush()
      // タイムアウトで UI ロックは外れている（次の自動 Push が入れる）
      expect(stores.isPushing.value).toBe(false)
      expect(stores.isPushingBackground.value).toBe(false)
      mocks.getPushInFlightAt.mockReturnValue(stamp)
      // orphan は実はリモートに届いていて、リモート HEAD は orphan のコミット → stale に見える
      mocks.executeStaleCheck.mockResolvedValue({
        status: 'stale',
        localCommitSha: 'local-sha',
        remoteCommitSha: 'orphan-sha',
      })
      mocks.tryRescueStalePush.mockReturnValue(true)
      mocks.executePush.mockResolvedValue(secondResult)

      await pushToGitHub({ unattended: true })

      // 聞かずに（ダイアログなしで）救済して 2 本目を送れた。ロックは外れている
      expect(mocks.tryRescueStalePush).toHaveBeenCalled()
      expect(mocks.choiceAsync).not.toHaveBeenCalled()
      expect(mocks.executePush).toHaveBeenCalledTimes(2)
      expect(stores.isPushing.value).toBe(false)
      expect(stores.isPushingBackground.value).toBe(false)
      expect(stores.lastKnownCommitSha.value).toBe('second-sha')

      // その後で orphan の応答が遅れて届く。2 本目の飛行中フラグが立っている（スロット不一致）想定。
      // 実リモート HEAD は 2 本目のコミットなので、orphan のコミットには揃えない
      mocks.getPushInFlightAt.mockReturnValue(stamp + 999)
      mocks.executeStaleCheck.mockResolvedValue({
        status: 'up_to_date',
      })
      resolvePush({
        success: true,
        message: 'github.pushSuccess',
        variant: 'success',
        commitSha: 'orphan-sha',
      })
      await flushThenChain()
      expect(stores.lastKnownCommitSha.value).toBe('second-sha')
      expect(mocks.showPushCompletionToast).not.toHaveBeenCalledWith(
        'toast.pushLateSuccess',
        'success'
      )
    })

    it('orphan がまだリモートに届いていない場合: 通常どおり 2 本目が進み、遅れて失敗した orphan は 2 本目のフラグに触らない', async () => {
      const { rejectPush, stamp } = await runTimeoutPush()
      mocks.getPushInFlightAt.mockReturnValue(stamp)
      mocks.executeStaleCheck.mockResolvedValue({ status: 'up_to_date' })
      mocks.executePush.mockResolvedValue(secondResult)

      await pushToGitHub({ unattended: true })

      expect(mocks.choiceAsync).not.toHaveBeenCalled()
      expect(mocks.executePush).toHaveBeenCalledTimes(2)
      expect(stores.isPushing.value).toBe(false)
      expect(stores.isPushingBackground.value).toBe(false)
      expect(stores.lastKnownCommitSha.value).toBe('second-sha')

      mocks.setPushInFlightAt.mockClear()
      mocks.getPushInFlightAt.mockReturnValue(stamp + 999)
      rejectPush(new Error('network down'))
      await flushThenChain()
      // 2 本目の飛行中フラグ（スロット不一致）は消さない
      expect(mocks.setPushInFlightAt).not.toHaveBeenCalledWith(undefined)
      expect(stores.lastKnownCommitSha.value).toBe('second-sha')
    })

    it('前提: 自動 Push の最小間隔は Push のタイムアウトより短い（だから上の 2 経路を縛る）', () => {
      expect(AUTO_PUSH_INTERVAL_MIN_SEC * 1000).toBeLessThan(PUSH_TIMEOUT_MS)
    })
  })
})

describe('Push 進捗カウントダウンの世代ガード (#238)', () => {
  const pushSuccessResult = {
    success: true,
    message: 'github.pushSuccess',
    variant: 'success',
    commitSha: 'remote-sha',
  }

  beforeEach(() => {
    vi.clearAllMocks()
    stores.settings.value = { token: 'token', repoName: 'owner/repo', branch: 'main' }
    stores.isPulling.value = false
    stores.isPushing.value = false
    stores.isPushingBackground.value = false
    stores.isStale.value = false
    stores.lastKnownCommitSha.value = 'local-sha'
    stores.lastPushTime.value = 0
    appState.isArchiveLoading = false
    appState.isFirstPriorityFetched = true
    mocks.getActiveEditorPane.mockReturnValue(null)

    mocks.flushPendingSaves.mockResolvedValue(undefined)
    mocks.fetchRemotePushCount.mockResolvedValue({ status: 'success', pushCount: 2 })
    mocks.executeStaleCheck.mockResolvedValue({ status: 'up_to_date' })
    mocks.tryRescueStalePush.mockReturnValue(false)
    mocks.getPushInFlightAt.mockReturnValue(undefined)
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  /**
   * executePush を pending のまま PUSH_TIMEOUT_MS を経過させ、タイムアウト経路で
   * pushToGitHub を return させる（#235 テストの fake timers パターン踏襲）。
   * 戻り値の onProgress はタイムアウトした Push（orphan）に渡されたコールバック。
   */
  async function runTimeoutPush(): Promise<{
    onProgress: (remainingStages: number) => void
    resolvePush: (v: unknown) => void
    stamp: number
  }> {
    let resolvePush: ((v: unknown) => void) | undefined
    mocks.executePush.mockImplementation(
      () =>
        new Promise((res) => {
          resolvePush = res
        })
    )

    vi.useFakeTimers()
    const pushPromise = pushToGitHub()
    await vi.advanceTimersByTimeAsync(30_000)
    await pushPromise
    vi.useRealTimers()

    const onProgress = mocks.executePush.mock.calls[0][0].onProgress
    expect(onProgress).toEqual(expect.any(Function))
    const stampCall = mocks.setPushInFlightAt.mock.calls.find(([v]) => typeof v === 'number')
    expect(stampCall).toBeDefined()
    return { onProgress, resolvePush: resolvePush!, stamp: stampCall![0] as number }
  }

  /** observeOrphanPush の then チェーンを flush する */
  const flushThenChain = () => new Promise((r) => setTimeout(r, 0))

  it('正常 Push: executePush に渡った onProgress が setPushToastCountdown に同値で素通しされる', async () => {
    mocks.executePush.mockImplementation(async (args: { onProgress?: (n: number) => void }) => {
      args.onProgress?.(5)
      args.onProgress?.(4)
      return pushSuccessResult
    })

    await pushToGitHub()

    expect(mocks.setPushToastCountdown.mock.calls).toEqual([[5], [4]])
  })

  it('タイムアウト後は同じ Push の onProgress を棄却する（世代 bump）', async () => {
    const { onProgress, resolvePush } = await runTimeoutPush()
    mocks.setPushToastCountdown.mockClear()

    // タイムアウトのエラートースト表示後に orphan の遅延進捗が届いても描かない
    onProgress(3)
    expect(mocks.setPushToastCountdown).not.toHaveBeenCalled()

    resolvePush({ success: false, message: 'github.cancelled', variant: 'error' })
    await flushThenChain()
  })

  it('orphan A の遅延 onProgress は新 Push B の進行を殺さない（低値でも棄却・本機能の核）', async () => {
    // 最悪シナリオ: orphan A の低値（2）が B の 5 を単調ガードで殺すと、
    // B のカウントダウンが 2 から始まったように見える。世代ガードで遮断する。
    const { onProgress: orphanProgress, resolvePush } = await runTimeoutPush()

    // 新 Push B（正常完走）。B 自身の onProgress(5) は反映される
    mocks.executePush.mockImplementation(async (args: { onProgress?: (n: number) => void }) => {
      args.onProgress?.(5)
      return pushSuccessResult
    })
    await pushToGitHub()
    expect(mocks.setPushToastCountdown).toHaveBeenCalledWith(5)

    // orphan A の遅延 onProgress(2) は棄却される
    mocks.setPushToastCountdown.mockClear()
    orphanProgress(2)
    expect(mocks.setPushToastCountdown).not.toHaveBeenCalled()

    resolvePush({ success: false, message: 'github.cancelled', variant: 'error' })
    await flushThenChain()
  })

  it('Push 開始時、showStickyPushToast（カウントダウンリセット）が executePush 呼び出しより先に走る', async () => {
    // リセット（sticky 再表示）→ 世代確定 → 送信の順序が崩れると、
    // 新 Push の初回進捗がリセットで消される
    mocks.executePush.mockResolvedValue(pushSuccessResult)

    await pushToGitHub()

    expect(mocks.showStickyPushToast).toHaveBeenCalledTimes(1)
    expect(mocks.showStickyPushToast.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.executePush.mock.invocationCallOrder[0]
    )
  })

  it('orphan の遅延成功が別 Push 進行中に settle しても showPushToast を呼ばない（B のカウントダウンを null 化しない）', async () => {
    // showPushToast はカウントダウンを null 化するため、B の進行中に呼ばれると
    // B の表示が消える。既存 #235 テストの「トースト抑止」を countdown 観点で固定する
    const { resolvePush, stamp } = await runTimeoutPush()
    stores.isPushingBackground.value = true
    mocks.getPushInFlightAt.mockReturnValue(stamp)
    const callsBefore = mocks.showPushToast.mock.calls.length

    resolvePush(pushSuccessResult)
    await flushThenChain()

    expect(mocks.showPushToast.mock.calls.length).toBe(callsBefore)
  })

  it('Push 進行中の再入（canSync 拒否）では sticky も executePush も呼ばれずカウントダウンがリセットされない', async () => {
    mocks.canSync.mockReturnValueOnce({ canPull: false, canPush: false })

    await pushToGitHub()

    expect(mocks.showStickyPushToast).not.toHaveBeenCalled()
    expect(mocks.executePush).not.toHaveBeenCalled()
    expect(mocks.setPushToastCountdown).not.toHaveBeenCalled()
  })

  it('世代不一致の棄却は console.warn / console.error を出さない（ログ汚染防止）', async () => {
    const { onProgress, resolvePush } = await runTimeoutPush()
    // タイムアウト経路自身の warn を数えないよう、棄却の直前から観測する
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      onProgress(3)
      expect(warnSpy).not.toHaveBeenCalled()
      expect(errorSpy).not.toHaveBeenCalled()

      resolvePush({ success: false, message: 'github.cancelled', variant: 'error' })
      await flushThenChain()
    } finally {
      warnSpy.mockRestore()
      errorSpy.mockRestore()
    }
  })
})

describe('i18n locales (#235)', () => {
  it('toast.pushLateSuccess が ja / en 両方に定義されている', async () => {
    const ja = (await import('../i18n/locales/ja.json')).default
    const en = (await import('../i18n/locales/en.json')).default

    expect(ja.toast.pushLateSuccess).toEqual(expect.any(String))
    expect(ja.toast.pushLateSuccess).not.toBe('')
    expect(en.toast.pushLateSuccess).toEqual(expect.any(String))
    expect(en.toast.pushLateSuccess).not.toBe('')
  })
})

describe('pullFromGitHub dirty-check order (#152)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    stores.isPulling.value = false
    stores.isPushing.value = false
    stores.isPushingBackground.value = false
    stores.isStale.value = false
    stores.isDirty.value = true
    stores.lastKnownCommitSha.value = 'local-sha'
    stores.lastPushTime.value = 0
    appState.isArchiveLoading = false
    appState.isFirstPriorityFetched = true
    appState.isPullCompleted = true

    mocks.flushPendingSaves.mockResolvedValue(undefined)
    mocks.getPersistedDirtyFlag.mockReturnValue(false)
  })

  it('skips the overwrite confirmation when remote is up_to_date and pull is already completed', async () => {
    // #152: インポート直後など「ローカル先行＆リモート差分なし」の状態で
    // 誤った「Pullすると上書きされます」警告を出さない。
    mocks.executeStaleCheck.mockResolvedValue({ status: 'up_to_date' })

    await pullFromGitHub(false)

    expect(mocks.choiceAsync).not.toHaveBeenCalled()
    expect(mocks.confirmAsync).not.toHaveBeenCalled()
    expect(mocks.executePull).not.toHaveBeenCalled()
    expect(mocks.showPullToast).toHaveBeenCalledWith('github.noRemoteChanges', 'success')
    expect(stores.isPulling.value).toBe(false)
  })

  // #360 T37: Push だけが check_failed で中止する。Pull は従来どおり続行する（意図の固定）
  it('check_failed でも Pull は中止せず続行する（Push の中止は Pull に及ばない）', async () => {
    stores.isDirty.value = false
    mocks.executeStaleCheck.mockResolvedValue({
      status: 'check_failed',
      reason: { status: 'network_error' },
    })
    mocks.executePull.mockResolvedValue({
      success: true,
      message: 'github.pullOk',
      variant: 'success',
      notes: [],
      leaves: [],
      metadata: { version: 1, notes: {}, leaves: {}, pushCount: 0 },
      commitSha: 'new-sha',
    })

    await pullFromGitHub(false)

    expect(mocks.executePull).toHaveBeenCalledTimes(1)
  })

  it('still prompts on initial startup when dirty even if remote is up_to_date', async () => {
    // 初回Pull（isPullCompleted=false）では up_to_date でも早期リターンせず
    // ダーティ確認が走る（従来挙動を維持）。#201 で confirmAsync 2択から
    // showConflictDialog ('startup-dirty', disablePush:true) の choiceAsync 2択に統一。
    appState.isPullCompleted = false
    mocks.executeStaleCheck.mockResolvedValue({ status: 'up_to_date' })
    mocks.fetchRemotePushCount.mockResolvedValue({ status: 'success', pushCount: 2 })
    mocks.choiceAsync.mockResolvedValue('cancel')

    await pullFromGitHub(true)

    // body 文字列は modal.unsavedChangesOnStartup + diagnostic で、key 連結のためマッチを部分一致で
    expect(mocks.choiceAsync).toHaveBeenCalled()
    const [body, options] = mocks.choiceAsync.mock.calls[0]
    expect(body).toContain('modal.unsavedChangesOnStartup')
    // disablePush:true のためボタンは pull / cancel の 2 択
    expect(options).toHaveLength(2)
    expect(options.map((o: { value: string }) => o.value)).toEqual(['pull', 'cancel'])
    expect(mocks.executePull).not.toHaveBeenCalled()
  })

  it('prompts overwrite confirmation when remote is stale and local is dirty', async () => {
    // stale かつ dirty の場合は従来どおり3択モーダル。
    mocks.executeStaleCheck.mockResolvedValue({
      status: 'stale',
      localCommitSha: 'local-sha',
      remoteCommitSha: 'remote-sha',
    })
    mocks.choiceAsync.mockResolvedValue('cancel')

    await pullFromGitHub(false)

    expect(mocks.choiceAsync).toHaveBeenCalled()
    expect(mocks.executePull).not.toHaveBeenCalled()
  })

  it('reuses precomputedStale and does not execute a second stale check', async () => {
    appState.isPullCompleted = false
    mocks.fetchRemotePushCount.mockResolvedValue({ status: 'success', pushCount: 2 })
    mocks.choiceAsync.mockResolvedValue('cancel')

    await pullFromGitHub(true, undefined, { status: 'up_to_date' })

    expect(mocks.executeStaleCheck).not.toHaveBeenCalled()
    expect(mocks.choiceAsync).toHaveBeenCalled()
    const [body] = mocks.choiceAsync.mock.calls[0]
    expect(body).toContain('modal.unsavedChangesOnStartup')
  })
})

describe('pullFromGitHub pullIncomplete partial cache (#207)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    stores.isPulling.value = false
    stores.isPushing.value = false
    stores.isPushingBackground.value = false
    stores.isStale.value = false
    stores.isDirty.value = false
    stores.lastKnownCommitSha.value = null
    stores.lastPushTime.value = 0
    stores.notes.value = []
    stores.leaves.value = []
    appState.isArchiveLoading = false
    appState.isFirstPriorityFetched = false
    appState.isPullCompleted = false

    mocks.flushPendingSaves.mockResolvedValue(undefined)
    mocks.getPersistedDirtyFlag.mockReturnValue(false)
    mocks.executeStaleCheck.mockResolvedValue({ status: 'up_to_date' })
    mocks.fetchRemotePushCount.mockResolvedValue({ status: 'success', pushCount: 1 })
  })

  it('awaits saveLeaves/saveNotes before closing the pull cycle so next pull can use blobSha cache', async () => {
    // #207: partial save が fire-and-forget だと、次回 Pull の createBackup() が
    // 空の IndexedDB を読んでしまい blobSha キャッシュが効かない。
    // ここでは saveLeaves が遅延 Promise でも、関数戻り値前に解決していることを確認する。

    const partialLeaf = { id: 'leaf-A', noteId: 'note-A', content: 'partial', order: 0 }
    const partialNote = { id: 'note-A', name: 'NoteA', parentId: null, order: 0 }

    let saveLeavesResolved = false
    let saveNotesResolved = false

    mocks.saveLeaves.mockImplementation(async () => {
      // 遅延を入れて await されているか検出
      await new Promise((r) => setTimeout(r, 10))
      saveLeavesResolved = true
    })
    mocks.saveNotes.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 10))
      saveNotesResolved = true
    })

    mocks.executePull.mockImplementation(async (_settings, options) => {
      // 部分的に取得：onLeaf を1件呼んでから pullIncomplete を返す
      options.onStructure?.([partialNote], { pushCount: 1 }, [
        { id: partialLeaf.id, noteId: 'note-A' },
      ])
      options.onLeaf?.(partialLeaf)
      return {
        success: false,
        message: 'github.pullIncomplete',
        leaves: [],
        notes: [],
        metadata: { pushCount: 1 },
        variant: 'error',
      }
    })

    await pullFromGitHub(true)

    // partial save が await された結果、戻り時点で必ず resolve されている
    expect(saveLeavesResolved).toBe(true)
    expect(saveNotesResolved).toBe(true)
    expect(mocks.saveLeaves).toHaveBeenCalledWith([partialLeaf])
    expect(mocks.saveNotes).toHaveBeenCalledWith([partialNote])
  })

  it('does not throw when saveLeaves rejects (graceful degradation)', async () => {
    // partial save が失敗しても次回 Pull に再試行されるので、ここで throw せず続行する
    mocks.saveLeaves.mockRejectedValue(new Error('IndexedDB quota exceeded'))
    mocks.saveNotes.mockResolvedValue(undefined)

    mocks.executePull.mockImplementation(async (_settings, options) => {
      options.onStructure?.([{ id: 'n1', name: 'N', parentId: null, order: 0 }], { pushCount: 1 }, [
        { id: 'l1', noteId: 'n1' },
      ])
      options.onLeaf?.({ id: 'l1', noteId: 'n1', content: 'x', order: 0 })
      return {
        success: false,
        message: 'github.pullIncomplete',
        leaves: [],
        notes: [],
        metadata: { pushCount: 1 },
        variant: 'error',
      }
    })

    await expect(pullFromGitHub(true)).resolves.toBeUndefined()
    expect(stores.isPulling.value).toBe(false)
  })

  it('skips partial save calls when no partial data was received', async () => {
    // 取得 0 件で pullIncomplete になった場合、saveLeaves/saveNotes は呼ばない
    mocks.executePull.mockImplementation(async () => ({
      success: false,
      message: 'github.pullIncomplete',
      leaves: [],
      notes: [],
      metadata: { pushCount: 1 },
      variant: 'error',
    }))

    await pullFromGitHub(true)

    expect(mocks.saveLeaves).not.toHaveBeenCalled()
    expect(mocks.saveNotes).not.toHaveBeenCalled()
  })
})

describe('pullFromGitHub リポ切替時のスクロールリセット (#147 綻び2)', () => {
  // Pull 成功分岐まで到達させるための最小成功結果
  const pullSuccessResult = {
    success: true,
    message: 'github.pullSuccess',
    variant: 'success' as const,
    notes: [{ id: 'note-1', name: 'Note', parentId: null, order: 0 }],
    leaves: [{ id: 'leaf-1', noteId: 'note-1', content: 'remote', order: 0 }],
    metadata: { pushCount: 2 },
    commitSha: 'remote-sha',
  }

  /**
   * app-state.svelte.ts の PWA 復帰修復と同じ .left-column/.right-column 配下に
   * .main-pane を用意し、初期 scrollTop（非0）を入れて残骸を再現する。
   */
  function setupPanes(leftTop: number, rightTop: number) {
    document.body.innerHTML =
      '<div class="left-column"><div class="main-pane"></div></div>' +
      '<div class="right-column"><div class="main-pane"></div></div>'
    const left = document.querySelector('.left-column .main-pane') as HTMLElement
    const right = document.querySelector('.right-column .main-pane') as HTMLElement
    left.scrollTop = leftTop
    right.scrollTop = rightTop
    return { left, right }
  }

  beforeEach(() => {
    vi.clearAllMocks()
    stores.settings.value = { token: 'token', repoName: 'owner/repo', branch: 'main' }
    stores.isPulling.value = false
    stores.isPushing.value = false
    stores.isPushingBackground.value = false
    stores.isStale.value = false
    stores.isDirty.value = false
    stores.lastKnownCommitSha.value = 'local-sha'
    stores.lastPushTime.value = 0
    stores.notes.value = []
    stores.leaves.value = []
    appState.isArchiveLoading = false
    appState.isFirstPriorityFetched = false
    appState.isPullCompleted = false
    // #147: このフラグの真偽で scroll reset の発火が決まる（既定は通常 pull=false）
    appState.repoChangePending = false

    mocks.getPersistedDirtyFlag.mockReturnValue(false)
    // up_to_date + isPullCompleted の早期 return を避け、実 Pull（success 分岐）へ進める
    mocks.executeStaleCheck.mockResolvedValue({
      status: 'stale',
      localCommitSha: 'local-sha',
      remoteCommitSha: 'remote-sha',
    })
    mocks.saveNotes.mockResolvedValue(undefined)
    mocks.saveLeaves.mockResolvedValue(undefined)
    mocks.executePull.mockResolvedValue(pullSuccessResult)
  })

  afterEach(() => {
    document.body.innerHTML = ''
  })

  it('リポ切替起因（repoChangePending=true）の Pull 成功で両 .main-pane の scrollTop が 0 になる', async () => {
    appState.repoChangePending = true
    const { left, right } = setupPanes(300, 150)

    await pullFromGitHub(false)

    expect(mocks.executePull).toHaveBeenCalledTimes(1)
    expect(left.scrollTop).toBe(0)
    expect(right.scrollTop).toBe(0)
  })

  it('不発火（デグレ防止の核心）: 通常 Pull（repoChangePending=false）成功では .main-pane の scrollTop に触れない', async () => {
    // deep-link 復元でスクロールが飛ばないことを縛る。成功しても scroll は残す。
    appState.repoChangePending = false
    const { left, right } = setupPanes(300, 150)

    await pullFromGitHub(false)

    expect(mocks.executePull).toHaveBeenCalledTimes(1)
    expect(left.scrollTop).toBe(300)
    expect(right.scrollTop).toBe(150)
  })

  it('入口で控えた isRepoSwitchPull は Pull 中に repoChangePending が false 化されても保持され、成功時に scroll reset が走る', async () => {
    // repoChangePending は pullFromGitHub 入口直後で false 化される（進捗%へ交代）。
    // scroll reset が「成功時点の live フラグ」でなく「入口で控えた const」で
    // 判定されることを縛る（＝false 化後でも reset が走る）。
    appState.repoChangePending = true
    const { left, right } = setupPanes(300, 150)

    let pendingAtExecutePull: boolean | undefined
    mocks.executePull.mockImplementation(async () => {
      // executePull 到達時点では repoChangePending は既に落ちている
      pendingAtExecutePull = appState.repoChangePending
      return pullSuccessResult
    })

    await pullFromGitHub(false)

    expect(pendingAtExecutePull).toBe(false)
    // それでも入口 const 由来で scroll reset は走る
    expect(left.scrollTop).toBe(0)
    expect(right.scrollTop).toBe(0)
  })

  it('リポ切替起因でも Pull が失敗（success:false）なら scroll には触れない（reset は success 分岐内）', async () => {
    appState.repoChangePending = true
    const { left, right } = setupPanes(300, 150)
    mocks.executePull.mockResolvedValue({
      success: false,
      message: 'github.pullFailed',
      variant: 'error' as const,
      notes: [],
      leaves: [],
      metadata: { pushCount: 2 },
    })

    await pullFromGitHub(false)

    expect(left.scrollTop).toBe(300)
    expect(right.scrollTop).toBe(150)
  })
})

describe('pullFromGitHub / pushToGitHub は rehydrate 完了を待つ (#297)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    stores.isPulling.value = false
    stores.isPushing.value = false
    stores.isPushingBackground.value = false
    appState.isArchiveLoading = false
  })

  it('pullFromGitHub は rehydrate 完了まで canSync 判定・ロック取得を開始しない', async () => {
    let resolveRehydrate!: () => void
    mocks.waitForRehydrate.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        resolveRehydrate = resolve
      })
    )
    // canSync 判定に到達した時点で早期returnさせ、以降の本処理には踏み込ませない
    mocks.canSync.mockReturnValueOnce({ canPull: false, canPush: false })

    const pullPromise = pullFromGitHub(false)
    await flushTasks()

    expect(mocks.canSync).not.toHaveBeenCalled()
    expect(stores.isPulling.value).toBe(false)

    resolveRehydrate()
    await pullPromise

    expect(mocks.canSync).toHaveBeenCalledTimes(1)
    expect(stores.isPulling.value).toBe(false)
  })

  it('pushToGitHub は rehydrate 完了まで canSync 判定・ロック取得を開始しない', async () => {
    let resolveRehydrate!: () => void
    mocks.waitForRehydrate.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        resolveRehydrate = resolve
      })
    )
    mocks.canSync.mockReturnValueOnce({ canPull: false, canPush: false })

    const pushPromise = pushToGitHub()
    await flushTasks()

    expect(mocks.canSync).not.toHaveBeenCalled()
    expect(stores.isPushing.value).toBe(false)

    resolveRehydrate()
    await pushPromise

    expect(mocks.canSync).toHaveBeenCalledTimes(1)
    expect(stores.isPushing.value).toBe(false)
  })
})

// #297 T8 は削除済み（2巡目レビュー S3）。waitForRehydrate をモックした状態で
// 「reject を握って resolve する」ことをシミュレートしても、pullFromGitHub/
// pushToGitHub 側から見れば「ただ resolve した Promise を await した」場合と
// 区別がつかず、正常系（既定の mocks.waitForRehydrate = 即 resolve）の他テストと
// 同じ経路しか踏めていなかった（無意味）。
// 「reject を握って resolve する」という実装契約そのものは、waitForRehydrate の
// 実体を使う rehydrate-serialize.test.ts の must2 で既に検証済み。git.test.ts
// 側で実体の waitForRehydrate を使って区別可能なテストを組むには、
// applyRehydrateForRepo が依存する ../data/storage・../data/metadata-storage・
// ./auto-save.svelte・./stores/leaf-stats.svelte・../api/media/insert-phase を
// 追加でモックし、real ../stores.svelte（929行の god file）まで読み込む必要が
// あり、この観点（「呼び出し元が reject を意識しない」）のためだけに導入するには
// 見合わないと判断し削除する。

describe('rehydrate idle 時の pullFromGitHub/pushToGitHub 二重起動 (#297 T9)', () => {
  const defaultCanSyncImpl = () => ({ canPull: true, canPush: true })

  beforeEach(() => {
    vi.clearAllMocks()
    stores.isPulling.value = false
    stores.isPushing.value = false
    stores.isPushingBackground.value = false
    stores.isStale.value = false
    stores.lastKnownCommitSha.value = 'local-sha'
    appState.isArchiveLoading = false
    appState.isFirstPriorityFetched = true
    appState.isPullCompleted = true
    mocks.getActiveEditorPane.mockReturnValue(null)
    mocks.waitForRehydrate.mockImplementation(() => Promise.resolve())
    mocks.flushPendingSaves.mockResolvedValue(undefined)
    mocks.executeStaleCheck.mockResolvedValue({ status: 'up_to_date' })
    mocks.fetchRemotePushCount.mockResolvedValue({ status: 'network_error' })
    // #297 T9: 既定の canSync モックは常時許可の静的値のため、この describe では
    // 実ロック状態（isPulling/isPushing/isPushingBackground）に応じた判定に差し替える。
    // 1本目が同期的にロックを確定してから2本目のcanSyncが評価される順序を検証したい。
    // #297 T9: mocks.canSync は `vi.fn(() => ({...}))`（0引数）で宣言されているため、
    // mockImplementation の型はその0引数シグネチャに縛られる。実引数は optional にして
    // 型エラーを避けつつ、実際の呼び出し（常に3引数）では通常どおり値を受け取る。
    mocks.canSync.mockImplementation(
      (isPulling?: boolean, isPushing?: boolean, isPushingBackground?: boolean) => ({
        canPull: !isPulling && !isPushing && !isPushingBackground,
        canPush: !isPulling && !isPushing && !isPushingBackground,
      })
    )
  })

  afterEach(() => {
    // 他のdescribeブロックへ差し替えた実装を持ち越さない
    mocks.canSync.mockImplementation(defaultCanSyncImpl)
  })

  it('pullFromGitHubを同時に2回呼ぶと1本目がisPullingロックを確定し、2本目はcanSyncで弾かれる', async () => {
    const p1 = pullFromGitHub(false)
    const p2 = pullFromGitHub(false)

    await Promise.all([p1, p2])

    expect(mocks.canSync).toHaveBeenCalledTimes(2)
    expect(mocks.canSync).toHaveBeenNthCalledWith(1, false, false, false)
    // 2本目の呼び出し時点では1本目が既にisPulling=trueを確定済み
    expect(mocks.canSync).toHaveBeenNthCalledWith(2, true, false, false)
    expect(stores.isPulling.value).toBe(false)
  })

  it('pushToGitHubを同時に2回呼ぶと1本目がisPushingロックを確定し、2本目はcanSyncで弾かれる', async () => {
    mocks.executePush.mockResolvedValue({
      success: true,
      message: 'github.pushSuccess',
      variant: 'success',
      commitSha: 'remote-sha',
    })

    const p1 = pushToGitHub()
    const p2 = pushToGitHub()

    await Promise.all([p1, p2])

    expect(mocks.canSync).toHaveBeenCalledTimes(2)
    expect(mocks.canSync).toHaveBeenNthCalledWith(1, false, false, false)
    // 2本目の呼び出し時点では1本目が既にisPushing=trueを確定済み
    expect(mocks.canSync).toHaveBeenNthCalledWith(2, false, true, false)
    expect(mocks.executePush).toHaveBeenCalledTimes(1)
    expect(stores.isPushing.value).toBe(false)
    expect(stores.isPushingBackground.value).toBe(false)
  })
})

/**
 * runPendingRepoSyncIfIdle（git-pull.ts の正本）は、予約 pull を開始する前に
 * appState.pendingRehydrateRepo が立っていればそれを rehydrate してから pull する
 * （#297 S-c）。
 *
 * 以前は move.ts / pane-navigation.svelte.ts にこのロジックを持たない複製
 * （waitForRehydrate も pendingRehydrateRepo の rehydrate もせず pullFromGitHub を
 * 直接呼ぶだけの簡略版）があり、AL 完了後の予約 pull で旧リポの DB に新リポの
 * pull 結果を書いてしまう窓があった。一本化後は AL 完了経路も含めて全て
 * このロジックを通る。
 */
describe('runPendingRepoSyncIfIdle は保留中の rehydrate を先に行ってから予約 pull する (#297 S-c)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    stores.settings.value = { token: 'token', repoName: 'owner/repo', branch: 'main' }
    stores.isPulling.value = false
    stores.isPushing.value = false
    stores.isPushingBackground.value = false
    appState.isArchiveLoading = false
    appState.pendingRepoSync = true
    appState.pendingRehydrateRepo = 'owner/other-repo'
    mocks.waitForRehydrate.mockImplementation(() => Promise.resolve())
    // 予約 pull（pullFromGitHub 内部）が canSync に到達したことを、rehydrate との
    // 呼び出し順を観測するためだけの目印として使う。以降の本処理には踏み込ませない
    // （このテストの関心は rehydrate→pull の順序と消費後のクリアだけ）。
    mocks.canSync.mockReturnValueOnce({ canPull: false, canPush: false })
  })

  it('pendingRehydrateRepo があれば、予約 pull（canSync 到達）より前に rehydrateForRepo が呼ばれ、消費後は null にクリアされる', async () => {
    await runPendingRepoSyncIfIdle()

    expect(mocks.rehydrateForRepo).toHaveBeenCalledWith('owner/other-repo')
    expect(mocks.canSync).toHaveBeenCalledTimes(1)
    expect(mocks.rehydrateForRepo.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.canSync.mock.invocationCallOrder[0]
    )
    expect(appState.pendingRehydrateRepo).toBeNull()
    expect(appState.pendingRepoSync).toBe(false)
  })

  it('pendingRehydrateRepo がなければ rehydrateForRepo を呼ばずに予約 pull する（回帰確認）', async () => {
    appState.pendingRehydrateRepo = null

    await runPendingRepoSyncIfIdle()

    expect(mocks.rehydrateForRepo).not.toHaveBeenCalled()
    expect(mocks.canSync).toHaveBeenCalledTimes(1)
  })
})

const { getLocalCompleteness, isLocalIncomplete, setLocalCacheBroken } =
  await import('../stores/local-completeness')

/** このタブ・永続の状態の組（pulledOnce, cacheBroken） */
const COMPLETE = { pulledOnce: true, cacheBroken: false }
const UNKNOWN = { pulledOnce: false, cacheBroken: false }
const BROKEN = { pulledOnce: true, cacheBroken: true }
const BROKEN_NEVER_PULLED = { pulledOnce: false, cacheBroken: true }

describe('競合時の自動マージ (#321)', () => {
  const stale = {
    status: 'stale' as const,
    localCommitSha: 'local-sha',
    remoteCommitSha: 'remote-sha',
  }
  const plan = { baseSha: 'local-sha', remoteSha: 'remote-sha', changesLocal: true }
  const mergeable = { status: 'mergeable', plan }
  const conflicts = { status: 'conflicts', conflicts: [] }

  /**
   * 再 Push を実物につなぐ。回数の引き継ぎが壊れると再帰が止まらないので、
   * テスト側でも打ち切り、ハングでなく呼び出し回数の失敗にする
   */
  function chainPushes() {
    let depth = 0
    mocks.pushToGitHub.mockImplementation(async (options) => {
      if (++depth > 8) return
      await pushToGitHub(options)
    })
  }

  beforeEach(() => {
    vi.clearAllMocks()
    resetLocalCompleteness(COMPLETE)
    stores.isPulling.value = false
    stores.isPushing.value = false
    stores.isPushingBackground.value = false
    stores.isStale.value = false
    stores.isDirty.value = true
    stores.lastKnownCommitSha.value = 'local-sha'
    appState.isArchiveLoading = false
    appState.isFirstPriorityFetched = true
    appState.isPullCompleted = true
    appState.pendingRepoSync = false
    mocks.flushPendingSaves.mockResolvedValue(undefined)
    mocks.getPersistedDirtyFlag.mockReturnValue(false)
    mocks.fetchRemotePushCount.mockResolvedValue({ status: 'success', pushCount: 2 })
    mocks.executeStaleCheck.mockResolvedValue(stale)
    mergeMocks.analyzeConflictMerge.mockResolvedValue(mergeable)
    mergeMocks.applyConflictMerge.mockResolvedValue({ status: 'applied' })
  })

  it('Push: マージ可能なら聞かずに反映してから Push をやり直す', async () => {
    await pushToGitHub()

    expect(mergeMocks.analyzeConflictMerge).toHaveBeenCalledWith(stale, stores.settings.value)
    expect(mocks.choiceAsync).not.toHaveBeenCalled()
    expect(mergeMocks.applyConflictMerge).toHaveBeenCalledWith(plan, stores.settings.value)
    // Push の進捗トーストに上書きされないスロットで知らせる
    expect(mocks.showPullToast).toHaveBeenCalledWith('modal.mergeDone', 'success')
    // この呼び出しでは送信せず、反映後の再 Push（stale 判定から）に委ねる
    expect(mocks.executePush).not.toHaveBeenCalled()
    expect(mocks.pushToGitHub).toHaveBeenCalledExactlyOnceWith({
      unattended: undefined,
      autoMergeCount: 1,
    })
    expect(stores.isPushing.value).toBe(false)
  })

  it('Push: 自動 Push の再実行は無人の扱いと回数を引き継ぐ', async () => {
    await pushToGitHub({ unattended: true, autoMergeCount: 1 })

    expect(mocks.pushToGitHub).toHaveBeenCalledExactlyOnceWith({
      unattended: true,
      autoMergeCount: 2,
    })
  })

  it('Push: 反映後もリモートと競合し続けても、再 Push は上限で止まりダイアログに戻る', async () => {
    chainPushes()
    mocks.choiceAsync.mockResolvedValue('cancel')

    await pushToGitHub()
    await vi.waitFor(() => expect(mocks.choiceAsync).toHaveBeenCalled())

    expect(mergeMocks.applyConflictMerge).toHaveBeenCalledTimes(3)
    expect(mocks.pushToGitHub).toHaveBeenCalledTimes(3)
    expect(mocks.executePush).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(stores.isPushing.value).toBe(false))
    mocks.pushToGitHub.mockReset()
  })

  it('Push: 比較のやり直しで使った回数も再 Push に引き継ぎ、合わせて 3 回で止まる', async () => {
    chainPushes()
    mocks.choiceAsync.mockResolvedValue('cancel')
    // 1回目の Push: 変化 → 変化 → 反映。以降の Push でも競合し続ける
    mergeMocks.applyConflictMerge
      .mockResolvedValueOnce({ status: 'changed', side: 'remote' })
      .mockResolvedValueOnce({ status: 'changed', side: 'remote' })

    await pushToGitHub()
    await vi.waitFor(() => expect(mocks.choiceAsync).toHaveBeenCalled())

    expect(mergeMocks.applyConflictMerge).toHaveBeenCalledTimes(3)
    expect(mocks.pushToGitHub).toHaveBeenCalledExactlyOnceWith({
      unattended: undefined,
      autoMergeCount: 3,
    })
    expect(mocks.choiceAsync).toHaveBeenCalledTimes(1)
    await vi.waitFor(() => expect(stores.isPushing.value).toBe(false))
    mocks.pushToGitHub.mockReset()
  })

  it.each([
    [
      'Pull',
      async () => {
        mocks.getPersistedDirtyFlag.mockReturnValue(false)
        stores.isDirty.value = false
        appState.isPullCompleted = false
        mocks.executePull.mockResolvedValue({
          success: true,
          message: 'github.pullOk',
          variant: 'success',
          notes: [],
          leaves: [],
          metadata: { version: 1, notes: {}, leaves: {}, pushCount: 0 },
        })
        await pullFromGitHub(false)
        stores.isDirty.value = true
      },
    ],
    [
      'Push',
      async () => {
        mocks.executeStaleCheck.mockResolvedValueOnce({ status: 'up_to_date' })
        mocks.executePush.mockResolvedValue({
          success: true,
          message: 'github.pushOk',
          variant: 'success',
          commitSha: 'pushed-sha',
        })
        await pushToGitHub()
      },
    ],
  ])('別の経路の %s が成功したら、反映失敗の通知の記憶を忘れる', async (_label, succeed) => {
    mergeMocks.applyConflictMerge.mockResolvedValue({ status: 'failed', reason: 'save' })
    const notified = () =>
      mocks.showPullToast.mock.calls.filter((c) => c[0] === 'modal.mergeSaveFailed').length
    await pushToGitHub({ unattended: true })
    await pushToGitHub({ unattended: true })
    const before = notified()

    await succeed()
    await pushToGitHub({ unattended: true })

    expect(notified()).toBe(before + 1)
  })

  it('Push: 比較後に変化していたら、ロックを持ったまま stale 判定からやり直して反映する', async () => {
    const lockedAt: boolean[] = []
    mergeMocks.applyConflictMerge.mockImplementation(async () => {
      lockedAt.push(stores.isPushing.value)
      return lockedAt.length === 1 ? { status: 'changed', side: 'remote' } : { status: 'applied' }
    })

    await pushToGitHub()

    expect(lockedAt).toEqual([true, true])
    expect(mocks.executeStaleCheck).toHaveBeenCalledTimes(2)
    expect(mocks.choiceAsync).not.toHaveBeenCalled()
    expect(mocks.pushToGitHub).toHaveBeenCalledTimes(1)
  })

  it('Push: 反映前のリモート確認に失敗したら何もせず終える（再 Push もしない）', async () => {
    mergeMocks.applyConflictMerge.mockResolvedValue({ status: 'failed', reason: 'remote' })

    await pushToGitHub()

    expect(mocks.showPullToast).toHaveBeenCalledWith('modal.mergeApplyFailed', 'error')
    expect(mocks.choiceAsync).not.toHaveBeenCalled()
    expect(mocks.pushToGitHub).not.toHaveBeenCalled()
    expect(mocks.executePush).not.toHaveBeenCalled()
    expect(stores.isPushing.value).toBe(false)
  })

  it('Push: マージ不可（競合あり）なら従来の3択のまま、マージは選べない', async () => {
    mergeMocks.analyzeConflictMerge.mockResolvedValue({ status: 'conflicts', conflicts: [] })
    mocks.choiceAsync.mockResolvedValue('cancel')

    await pushToGitHub()

    const [, options] = mocks.choiceAsync.mock.calls[0]
    expect(options.map((o: { value: string }) => o.value)).toEqual(['pull', 'push', 'cancel'])
    expect(mergeMocks.applyConflictMerge).not.toHaveBeenCalled()
    expect(stores.isStale.value).toBe(true)
  })

  // #399: pull-dirty で「Push」を選んだ Push は、入口の stale-push をもう一度聞かない
  it('pull-dirty で「Push」を選ぶと、そのときのリモート HEAD を渡して Push を呼ぶ（#399）', async () => {
    mergeMocks.analyzeConflictMerge.mockResolvedValue(conflicts)
    // 1 回目が pull-dirty の「Push」。Push 後の Pull のやり直しで出る確認はキャンセルする
    mocks.choiceAsync.mockResolvedValueOnce('push').mockResolvedValueOnce('cancel')
    mocks.pushToGitHub.mockResolvedValue(undefined)
    mocks.getPersistedDirtyFlag.mockReturnValue(false)

    await pullFromGitHub(false, undefined, stale)

    expect(mocks.choiceAsync.mock.calls[0][0]).toContain('modal.unsavedChangesChoice')
    expect(mocks.pushToGitHub).toHaveBeenCalledWith({ confirmedPushRemoteSha: 'remote-sha' })
    mocks.pushToGitHub.mockReset()
  })

  it('Push: 選択済み（confirmedPushRemoteSha）で同じリモート HEAD・競合なら、聞き直さず送る（#399）', async () => {
    mergeMocks.analyzeConflictMerge.mockResolvedValue(conflicts)

    await pushToGitHub({ confirmedPushRemoteSha: 'remote-sha' })

    expect(mocks.choiceAsync).not.toHaveBeenCalled()
    expect(mocks.executePush).toHaveBeenCalledTimes(1)
  })

  it('Push: 選択済みでも、リモートがさらに進んでいたら従来どおり聞く（#399）', async () => {
    mergeMocks.analyzeConflictMerge.mockResolvedValue(conflicts)
    mocks.choiceAsync.mockResolvedValue('cancel')

    await pushToGitHub({ confirmedPushRemoteSha: 'older-remote-sha' })

    expect(mocks.choiceAsync).toHaveBeenCalledTimes(1)
    expect(mocks.executePush).not.toHaveBeenCalled()
  })

  it('Push: 選択済みでも、自動マージできるなら従来どおり自動マージの流れに乗る（#399）', async () => {
    await pushToGitHub({ confirmedPushRemoteSha: 'remote-sha' })

    expect(mergeMocks.applyConflictMerge).toHaveBeenCalledWith(plan, stores.settings.value)
    expect(mocks.choiceAsync).not.toHaveBeenCalled()
    expect(mocks.pushToGitHub).toHaveBeenCalledTimes(1)
  })

  it('Push: 手動 Push（選択済みの印なし）は従来どおり聞く（#399）', async () => {
    mergeMocks.analyzeConflictMerge.mockResolvedValue(conflicts)
    mocks.choiceAsync.mockResolvedValue('cancel')

    await pushToGitHub()

    expect(mocks.choiceAsync).toHaveBeenCalledTimes(1)
  })

  it('Pull: 聞かずに反映して Pull を完了する（全件の取り直しはしない）', async () => {
    appState.isPullCompleted = false

    await pullFromGitHub(false)

    expect(mocks.choiceAsync).not.toHaveBeenCalled()
    expect(mergeMocks.applyConflictMerge).toHaveBeenCalledWith(plan, stores.settings.value)
    expect(mocks.showPullToast).toHaveBeenCalledWith('modal.mergeDone', 'success')
    // S1: 通常の Pull 成功と同じく完了扱いになる
    expect(appState.isPullCompleted).toBe(true)
    expect(mocks.executePull).not.toHaveBeenCalled()
    expect(mocks.clearAllData).not.toHaveBeenCalled()
    expect(stores.isPulling.value).toBe(false)
  })

  it('Pull: 内容が変化し続けたら上限でダイアログに戻り、キャンセルで何も消さない', async () => {
    // 上限が壊れたときに無限ループでなく回数の失敗になるよう、10 回で打ち切る
    let calls = 0
    mergeMocks.applyConflictMerge.mockImplementation(async () =>
      ++calls > 10 ? { status: 'applied' } : { status: 'changed', side: 'local' }
    )
    mocks.choiceAsync.mockResolvedValue('cancel')

    await pullFromGitHub(false)

    expect(mergeMocks.applyConflictMerge).toHaveBeenCalledTimes(3)
    expect(mocks.choiceAsync).toHaveBeenCalledTimes(1)
    expect(mocks.executePull).not.toHaveBeenCalled()
    expect(mocks.clearAllData).not.toHaveBeenCalled()
    expect(stores.isPulling.value).toBe(false)
  })

  it('Pull: 初回 Pull 前（up_to_date）でも同じ比較を通す（判定は比較側に任せる）', async () => {
    appState.isPullCompleted = false
    mocks.executeStaleCheck.mockResolvedValue({ status: 'up_to_date' })

    await pullFromGitHub(false)

    expect(mergeMocks.analyzeConflictMerge).toHaveBeenCalledWith(
      { status: 'up_to_date' },
      stores.settings.value
    )
  })

  it('startup-dirty: マージ可能なら聞かずに反映し、Push せず Pull 完了', async () => {
    appState.isPullCompleted = false
    const onCancel = vi.fn()

    await pullFromGitHub(true, onCancel, stale)

    expect(mocks.choiceAsync).not.toHaveBeenCalled()
    expect(mergeMocks.applyConflictMerge).toHaveBeenCalledWith(plan, stores.settings.value)
    expect(appState.isPullCompleted).toBe(true)
    expect(mocks.pushToGitHub).not.toHaveBeenCalled()
    expect(mocks.executePull).not.toHaveBeenCalled()
    expect(onCancel).not.toHaveBeenCalled()
    expect(stores.isPulling.value).toBe(false)
    // N1: 起動時の先読み込みで省いた URL 復元を、Pull 成功と同じくマージ後に行う
    await vi.waitFor(() => expect(mocks.restoreStateFromUrl).toHaveBeenCalled())
  })

  it('startup-dirty: 判定不能（全部上書きと伝えた）で Pull 上書きを選ぶとローカルは従来どおり消え、Pull が走る', async () => {
    appState.isPullCompleted = false
    mergeMocks.analyzeConflictMerge.mockResolvedValue({
      status: 'unavailable',
      reason: 'baseUnavailable',
    })
    mocks.choiceAsync.mockResolvedValue('pull')
    mocks.executePull.mockResolvedValue({
      success: false,
      message: 'github.networkError',
      variant: 'error',
      notes: [],
      leaves: [],
      metadata: { version: 1, notes: {}, leaves: {}, pushCount: 0 },
    })
    const onCancel = vi.fn()

    await pullFromGitHub(true, onCancel, stale)

    expect(mergeMocks.applyConflictMerge).not.toHaveBeenCalled()
    expect(mocks.clearAllData).toHaveBeenCalled()
    expect(mocks.executePull).toHaveBeenCalled()
    expect(onCancel).not.toHaveBeenCalled()
  })

  describe('pull-dirty で「Pull で上書き」: 比較できないときは従来どおり全部上書き（#360 T27 特性化）', () => {
    const pullFailed = {
      success: false,
      message: 'github.networkError',
      variant: 'error' as const,
      notes: [],
      leaves: [],
      metadata: { version: 1, notes: {}, leaves: {}, pushCount: 0 },
    }

    it('キャッシュを消してリモートから取り直す（反映のための applyConflictMerge は呼ばない）', async () => {
      mergeMocks.analyzeConflictMerge.mockResolvedValue({
        status: 'unavailable',
        reason: 'baseUnavailable',
      })
      mocks.choiceAsync.mockResolvedValue('pull')
      mocks.createBackup.mockResolvedValue({ notes: [{ id: 'n' }], leaves: [] } as never)
      mocks.executePull.mockResolvedValue(pullFailed)

      await pullFromGitHub(false)

      expect(mergeMocks.applyConflictMerge).not.toHaveBeenCalled()
      expect(mocks.createBackup).toHaveBeenCalled()
      expect(mocks.clearAllData).toHaveBeenCalled()
      expect(mocks.executePull).toHaveBeenCalled()
    })

    it('比較できるときは衝突した範囲だけ反映し、キャッシュを消さず・取り直さない（pull-dirty / startup-dirty）', async () => {
      for (const startup of [false, true]) {
        vi.clearAllMocks()
        appState.isPullCompleted = !startup
        mergeMocks.analyzeConflictMerge.mockImplementation(
          async (_s?: unknown, _set?: unknown, opts?: { preferRemote?: boolean }) =>
            opts?.preferRemote
              ? { status: 'mergeable', plan: { ...plan, overwritten: 1 } }
              : conflicts
        )
        mergeMocks.applyConflictMerge.mockResolvedValue({ status: 'applied' })
        mocks.choiceAsync.mockResolvedValue('pull')

        await pullFromGitHub(startup, vi.fn(), stale)

        expect(mergeMocks.applyConflictMerge).toHaveBeenCalledExactlyOnceWith(
          { ...plan, overwritten: 1 },
          stores.settings.value
        )
        expect(mocks.clearAllData).not.toHaveBeenCalled()
        expect(mocks.executePull).not.toHaveBeenCalled()
        expect(appState.isPullCompleted).toBe(true)
        expect(mocks.showPullToast).toHaveBeenCalledWith('modal.pullOverwriteDone', 'success')
      }
    })

    it('実際の mergeWorldPreferRemote の収束まで通す: 衝突分と連動した項目だけがリモートになり、他の手元の変更は残る', async () => {
      const { mergeWorldPreferRemote } = await import('../sync/three-way-merge')
      const n = (id: string, name: string) => ({ id, name, order: 0 })
      const l = (id: string, noteId: string, title: string, content: string, order = 0) => ({
        id,
        noteId,
        title,
        content,
        updatedAt: 1,
        order,
      })
      const base = {
        notes: [n('n1', 'Work')],
        leaves: [l('x', 'n1', 'X', 'a', 0), l('y', 'n1', 'Y', 'y0', 1), l('z', 'n1', 'Z', 'z0', 2)],
      }
      const local = JSON.parse(JSON.stringify(base))
      local.leaves[0].content = 'L' // x: 双方が編集（衝突）
      local.leaves[1].content = 'y local' // y: 手元だけの編集（残る）
      local.leaves.push(l('mine', 'n1', 'Same', 'mine', 3)) // リモートの追加と同名（連動して消える）
      const remote = JSON.parse(JSON.stringify(base))
      remote.leaves[0].content = 'R'
      remote.leaves.push(l('theirs', 'n1', 'Same', 'theirs', 3))

      let applied: { merged: typeof base; overwritten: number } | undefined
      mergeMocks.analyzeConflictMerge.mockImplementation(
        async (_s?: unknown, _set?: unknown, opts?: { preferRemote?: boolean }) => {
          if (!opts?.preferRemote) return conflicts
          const r = mergeWorldPreferRemote(base, local, remote)
          return {
            status: 'mergeable',
            plan: { ...plan, merged: r.merged, overwritten: r.conflicts.length },
          }
        }
      )
      mergeMocks.applyConflictMerge.mockImplementation(async (p: unknown) => {
        const pl = p as { merged: typeof base; overwritten: number }
        applied = { merged: pl.merged, overwritten: pl.overwritten }
        return { status: 'applied' }
      })
      mocks.choiceAsync.mockResolvedValue('pull')

      await pullFromGitHub(false)

      const byId = new Map(applied?.merged.leaves.map((x) => [x.id, x]))
      expect(byId.get('x')?.content).toBe('R')
      expect(byId.get('y')?.content).toBe('y local')
      expect(byId.get('theirs')?.content).toBe('theirs')
      expect(byId.has('mine')).toBe(false)
      expect(applied?.overwritten).toBe(2)
      expect(mocks.clearAllData).not.toHaveBeenCalled()
      expect(mocks.executePull).not.toHaveBeenCalled()
    })

    it('Pull が失敗したらバックアップ（Pull 前の手元）に戻す', async () => {
      mergeMocks.analyzeConflictMerge.mockResolvedValue({
        status: 'unavailable',
        reason: 'baseUnavailable',
      })
      mocks.choiceAsync.mockResolvedValue('pull')
      const backup = { notes: [{ id: 'n' }], leaves: [] }
      mocks.createBackup.mockResolvedValue(backup as never)
      mocks.restoreFromBackup.mockResolvedValue(undefined)
      mocks.executePull.mockResolvedValue(pullFailed)

      await pullFromGitHub(false)

      expect(mocks.restoreFromBackup).toHaveBeenCalledWith(backup)
    })
  })

  it('startup-dirty: 判定不能なら理由を出して従来の2択、キャンセルで onCancel', async () => {
    mergeMocks.analyzeConflictMerge.mockResolvedValue({
      status: 'unavailable',
      reason: 'baseUnavailable',
    })
    mocks.choiceAsync.mockResolvedValue('cancel')
    const onCancel = vi.fn()

    await pullFromGitHub(true, onCancel, stale)

    const [, options] = mocks.choiceAsync.mock.calls[0]
    expect(options.map((o: { value: string }) => o.value)).toEqual(['pull', 'cancel'])
    expect(onCancel).toHaveBeenCalledTimes(1)
  })

  it('Push / Pull: 保存に失敗したら保存失敗の文言で知らせ、続きの Push はしない', async () => {
    mergeMocks.applyConflictMerge.mockResolvedValue({ status: 'failed', reason: 'save' })

    await pushToGitHub()
    expect(mocks.showPullToast).toHaveBeenCalledWith('modal.mergeSaveFailed', 'error')
    expect(mocks.pushToGitHub).not.toHaveBeenCalled()

    mocks.showPullToast.mockClear()
    await pullFromGitHub(false)
    expect(mocks.showPullToast).toHaveBeenCalledWith('modal.mergeSaveFailed', 'error')
    expect(mocks.executePull).not.toHaveBeenCalled()
    expect(stores.isPulling.value).toBe(false)
  })
})

// Pull はキャッシュを消してから取り直す。途中で終わった内容を、このタブと次の起動の両方で区別する (#321)
describe('Pull 中の「手元が欠けうる」の記録 (#321)', () => {
  const meta = { version: 1, notes: {}, leaves: {}, pushCount: 0 }
  const ok = {
    success: true,
    message: 'github.pullOk',
    variant: 'success',
    notes: [],
    leaves: [],
    metadata: meta,
    commitSha: 'new-sha',
  }
  const failed = (message: string) => ({
    success: false,
    message,
    variant: 'error',
    notes: [],
    leaves: [],
    metadata: meta,
  })
  const records = () => mocks.setPersistedCacheBroken.mock.calls.map((c) => c[1])
  const pulled = () => mocks.setPersistedPulledOnce.mock.calls.length
  /** 永続の状態とこのタブの状態を同じにする */
  function load(state: { pulledOnce: boolean; cacheBroken: boolean }) {
    mocks.getPersistedCacheState.mockReturnValue(state)
    resetLocalCompleteness(state)
  }
  const pushed = () => mocks.executePush.mock.calls.length
  const pausedToasts = () =>
    mocks.showPushCompletionToast.mock.calls.filter((c) =>
      String(c[0]).startsWith('toast.autoPushPaused')
    ).length

  beforeEach(() => {
    vi.clearAllMocks()
    stores.isPulling.value = false
    stores.isPushing.value = false
    stores.isPushingBackground.value = false
    stores.isDirty.value = false
    appState.isArchiveLoading = false
    appState.isFirstPriorityFetched = true
    appState.isPullCompleted = false
    appState.pendingRepoSync = false
    mocks.getPersistedDirtyFlag.mockReturnValue(false)
    load(COMPLETE)
    mocks.executeStaleCheck.mockResolvedValue({ status: 'up_to_date' })
    // 比較は欠けうる端末では使えない（実物と同じ）。前のテストの設定を引き継がない
    mergeMocks.analyzeConflictMerge.mockResolvedValue({
      status: 'unavailable',
      reason: 'localIncomplete',
    })
    mocks.createBackup.mockResolvedValue({
      notes: [{ id: 'n' }] as never[],
      leaves: [] as never[],
    })
    mocks.saveNotes.mockResolvedValue(undefined)
    mocks.saveLeaves.mockResolvedValue(undefined)
    mocks.restoreFromBackup.mockResolvedValue(undefined)
    mocks.flushPendingSaves.mockResolvedValue(undefined)
    mocks.fetchRemotePushCount.mockResolvedValue({ status: 'success', pushCount: 1 })
    mocks.executePush.mockResolvedValue({
      success: true,
      message: 'github.pushOk',
      variant: 'success',
      commitSha: 'pushed-sha',
    })
  })

  it('キャッシュを消す前に「欠けうる」と記録し、全件を保存できたら解く', async () => {
    mocks.executePull.mockImplementation(async () => {
      expect(records()).toEqual([true])
      expect(isLocalIncomplete()).toBe(true)
      return ok
    })
    await pullFromGitHub(false)
    expect(records()).toEqual([true, false])
    expect(isLocalIncomplete()).toBe(false)
    expect(mocks.setPersistedCacheBroken.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.clearAllData.mock.invocationCallOrder[0]
    )
    expect(mocks.setPersistedCacheBroken.mock.invocationCallOrder[1]).toBeGreaterThan(
      mocks.saveLeaves.mock.invocationCallOrder[0]
    )
  })

  it('S2: 保存に失敗しても手元は完全なので自動 Push は止めない。次の起動向けの記録は残す', async () => {
    mocks.executePull.mockResolvedValue(ok)
    mocks.saveLeaves.mockRejectedValue(new Error('quota'))
    await pullFromGitHub(false)
    expect(records()).toEqual([true])
    expect(isLocalIncomplete()).toBe(false)

    await pushToGitHub({ unattended: true })
    expect(pushed()).toBe(1)
  })

  it.each([
    ['pullIncomplete', () => mocks.executePull.mockResolvedValue(failed('github.pullIncomplete'))],
    [
      '取得中の例外（アプリ終了と同じく後処理が走らない）',
      () => mocks.executePull.mockRejectedValue(new Error('x')),
    ],
  ])('%sなら、記録も手元も「欠けうる」のまま', async (_label, arrange) => {
    arrange()
    await pullFromGitHub(false).catch(() => {})
    expect(records()).toEqual([true])
    expect(isLocalIncomplete()).toBe(true)
  })

  it('Pull の成功だけが pulledOnce を立てる（保存に失敗しても全件はそろっている）', async () => {
    load(UNKNOWN)
    mocks.executePull.mockResolvedValue(ok)
    mocks.saveLeaves.mockRejectedValue(new Error('quota'))
    await pullFromGitHub(false)
    expect(pulled()).toBe(1)
    expect(getLocalCompleteness()).toBe('complete')
  })

  it.each(['github.pullIncomplete', 'github.networkError'])(
    '失敗した Pull（%s）は pulledOnce を立てない',
    async (message) => {
      load(UNKNOWN)
      mocks.executePull.mockResolvedValue(failed(message))
      await pullFromGitHub(false)
      expect(pulled()).toBe(0)
    }
  )

  // 書き戻した内容は、Pull 前の IndexedDB のキャッシュ。このタブか永続のどちらかが
  // 欠けうるとしていたら、欠けうるのまま（片方の値で上書きして解かない）
  it.each([
    ['どちらも欠けていない', COMPLETE, COMPLETE, false, 'complete'],
    ['記録なし', UNKNOWN, UNKNOWN, false, 'unknown'],
    ['保存の失敗が永続にだけ残る', BROKEN, COMPLETE, true, 'incomplete'],
    ['このタブだけが欠けうる（metadata が無かった起動）', COMPLETE, BROKEN, true, 'incomplete'],
    ['記録なしで、このタブだけが欠けうる', UNKNOWN, BROKEN_NEVER_PULLED, true, 'incomplete'],
  ])(
    '非初回の失敗でバックアップを手元に戻したら: %s',
    async (_label, persisted, memory, broken, state) => {
      mocks.getPersistedCacheState.mockReturnValue(persisted)
      resetLocalCompleteness(memory)
      mocks.executePull.mockResolvedValue(failed('github.networkError'))
      await pullFromGitHub(false)
      expect(records()).toEqual([true, broken])
      expect(getLocalCompleteness()).toBe(state)
    }
  )

  // 起動時の失敗は IndexedDB にだけバックアップを書き戻し、メモリは取得できた分のまま。
  // そこで編集すると自動保存が部分的な内容で上書きするので、記録を戻してはいけない
  it('起動時の失敗はバックアップを書き戻しても「欠けうる」のまま、次の起動でも解けない', async () => {
    mocks.executePull.mockResolvedValue(failed('github.networkError'))
    await pullFromGitHub(true)
    expect(mocks.restoreFromBackup).toHaveBeenCalled()
    expect(records()).toEqual([true])
    expect(isLocalIncomplete()).toBe(true)
  })

  it('非初回の失敗でバックアップを戻せなければ「欠けうる」のまま', async () => {
    mocks.executePull.mockResolvedValue(failed('github.networkError'))
    mocks.restoreFromBackup.mockRejectedValue(new Error('x'))
    await pullFromGitHub(false)
    expect(records()).toEqual([true])
    expect(isLocalIncomplete()).toBe(true)
  })

  it('欠けうる内容では無人の自動 Push をせず、画面と診断ログに一度だけ知らせる', async () => {
    setLocalCacheBroken(true)
    for (let i = 0; i < 3; i++) await pushToGitHub({ unattended: true })

    expect(mocks.executeStaleCheck).not.toHaveBeenCalled()
    expect(pushed()).toBe(0)
    expect(stores.isPushing.value).toBe(false)
    expect(pausedToasts()).toBe(1)
    expect(diagnostics.recordDiag.mock.calls.filter((c) => c[0] === 'auto-push-paused')).toEqual([
      ['auto-push-paused', { unknown: false }],
    ])
  })

  // #332 D: 旧版が作ったキャッシュ（記録なし）のアーカイブは最後に同期したコミットより古いことがあり、
  // 無人で送るとリモートのアーカイブを巻き戻す。Pull の成功か手動 Push の確認まで止める
  it('そろっている記録の無いキャッシュは、無人の自動 Push をせず、unknown 用の文言で一度だけ知らせる (#332 D)', async () => {
    load(UNKNOWN)
    // アーカイブのキャッシュがある端末（旧キャッシュ）
    mocks.loadArchiveCacheForRepo.mockResolvedValue({
      notes: [{ id: 'on', name: 'Old', order: 0 }],
      leaves: [
        { id: 'ol', noteId: 'on', title: 'Doc', content: 'v0 stale', updatedAt: 1, order: 0 },
      ],
    })

    for (let i = 0; i < 3; i++) await pushToGitHub({ unattended: true })
    mocks.loadArchiveCacheForRepo.mockResolvedValue({ notes: [], leaves: [] })

    expect(pushed()).toBe(0)
    expect(mocks.executeStaleCheck).not.toHaveBeenCalled()
    expect(stores.isArchiveLoaded.value).toBe(false)
    const toasts = mocks.showPushCompletionToast.mock.calls.map((c) => String(c[0]))
    expect(toasts.filter((t) => t.startsWith('toast.autoPushPausedUnknown'))).toHaveLength(1)
    expect(toasts.filter((t) => t === 'toast.autoPushPaused')).toHaveLength(0)
    expect(getLocalCompleteness()).toBe('unknown')
  })

  it('旧キャッシュ（記録なし＋アーカイブのキャッシュあり）の手動 Push は、確認が出てキャンセルすれば何も送らない (#332 D)', async () => {
    load(UNKNOWN)
    mocks.loadArchiveCacheForRepo.mockResolvedValue({
      notes: [{ id: 'on', name: 'Old', order: 0 }],
      leaves: [
        { id: 'ol', noteId: 'on', title: 'Doc', content: 'v0 stale', updatedAt: 1, order: 0 },
      ],
    })
    mocks.choiceAsync.mockResolvedValue('cancel')

    await pushToGitHub()
    mocks.loadArchiveCacheForRepo.mockResolvedValue({ notes: [], leaves: [] })
    stores.isArchiveLoaded.value = false

    expect(mocks.choiceAsync).toHaveBeenCalledTimes(1)
    expect(pushed()).toBe(0)
  })

  it('記録なしで止まった端末は、手動 Push（確認で上書き）の成功で解ける。その後は自動 Push も動く', async () => {
    load(UNKNOWN)
    await pushToGitHub({ unattended: true })
    expect(pushed()).toBe(0)

    mocks.choiceAsync.mockResolvedValue('push')
    await pushToGitHub()
    expect(pushed()).toBe(1)
    expect(getLocalCompleteness()).toBe('complete')

    await pushToGitHub({ unattended: true })
    expect(pushed()).toBe(2)
  })

  // 記録の無い端末が欠けうる状態になった（保存の失敗・metadata の無い起動）後の Push の成功
  it('記録の無い欠けうるキャッシュは止め、手動 Push で上書きして成功すれば complete になる (#332 B)', async () => {
    load(BROKEN_NEVER_PULLED)
    await pushToGitHub({ unattended: true })
    expect(pushed()).toBe(0)

    // 手動 Push は確認が出る（#332 B）。Push で上書きを選ぶ
    mocks.choiceAsync.mockResolvedValue('push')
    await pushToGitHub()

    expect(records()).toEqual([false])
    expect(pulled()).toBe(1)
    expect(getLocalCompleteness()).toBe('complete')
  })

  it.each([
    ['保存し直せたら解く', false, [false]],
    ['アーカイブの保存に失敗したら解かない', true, []],
  ])('Push の後の保存し直しは読み込み済みのアーカイブも含み、%s', async (_l, fails, expected) => {
    load(BROKEN)
    mocks.choiceAsync.mockResolvedValue('push')
    stores.isArchiveLoaded.value = true
    mocks.saveArchiveNotes.mockResolvedValue(undefined)
    mocks.saveArchiveLeaves.mockImplementation(async () => {
      if (fails) throw new Error('quota')
    })

    await pushToGitHub()
    stores.isArchiveLoaded.value = false

    expect(mocks.saveArchiveNotes).toHaveBeenCalled()
    expect(records()).toEqual(expected)
  })

  // アーカイブの保存に失敗した記録を、home だけの保存で解かない
  it.each([
    ['保存できたら解く', false, [true, false]],
    ['保存に失敗したら解かない', true, [true]],
  ])('Pull の成功は、読み込み済みのアーカイブも%s', async (_label, fails, expected) => {
    stores.isArchiveLoaded.value = true
    mocks.saveArchiveNotes.mockResolvedValue(undefined)
    mocks.saveArchiveLeaves.mockImplementation(async () => {
      if (fails) throw new Error('quota')
    })
    // #332 D: アーカイブを使っている端末の Pull は、アーカイブも同じコミットから読み直した内容を返す
    mocks.executePull.mockResolvedValue({
      ...ok,
      archive: { notes: [], leaves: [], metadata: ok.metadata },
    })

    await pullFromGitHub(false)
    stores.isArchiveLoaded.value = false

    expect(mocks.saveArchiveNotes).toHaveBeenCalled()
    expect(records()).toEqual(expected)
  })

  it('記録の無いキャッシュは、Pull が成功すると記録ができる', async () => {
    load(UNKNOWN)
    mocks.executePull.mockResolvedValue(ok)

    await pullFromGitHub(false)

    expect(records()).toEqual([true, false])
    expect(mocks.setPersistedPulledOnce).toHaveBeenCalledExactlyOnceWith('owner/repo')
    expect(getLocalCompleteness()).toBe('complete')
  })

  it('背景の Push 中にリポ切替が保留になっても、記録は Push を始めたリポに行う', async () => {
    const original = stores.settings.value
    mocks.getPersistedCacheState.mockImplementation((repo: string) =>
      repo === original.repoName ? BROKEN : COMPLETE
    )
    mocks.executePush.mockImplementation(async () => {
      // 設定のリポ名だけが先に切り替わる（ストアと現在の DB は rehydrate まで元のリポ）
      stores.settings.value = { ...original, repoName: 'owner/other' }
      return { success: true, message: 'github.pushOk', variant: 'success', commitSha: 'sha' }
    })

    await pushToGitHub()
    stores.settings.value = original

    expect(mocks.setPersistedCacheBroken.mock.calls).toEqual([[original.repoName, false]])
  })

  it.each([
    ['手動の Push の成功', async () => pushToGitHub()],
    [
      'Pull の成功',
      async () => {
        mocks.executePull.mockResolvedValue(ok)
        await pullFromGitHub(false)
      },
    ],
  ])('%sで自動 Push の停止が解ける', async (_label, recover) => {
    load(BROKEN)
    // 手動 Push は確認が出る（#332 B）。Push で上書きを選ぶ
    mocks.choiceAsync.mockResolvedValue('push')

    await recover()

    expect(records().at(-1)).toBe(false)
    mocks.executePush.mockClear()
    await pushToGitHub({ unattended: true })
    expect(pushed()).toBe(1)
  })
})

// #332 D: アーカイブを使っている端末の Pull は、アーカイブも同じコミットから読み直す
describe('Pull・Push とアーカイブ (#332 D)', () => {
  const meta = { version: 1, notes: {}, leaves: {}, pushCount: 0 }
  const archiveMeta = { version: 1, notes: {}, leaves: {}, pushCount: 0 }
  const note = (id: string) => ({ id, name: id, order: 0 })
  const leaf = (id: string, content: string) => ({
    id,
    noteId: 'n',
    title: id,
    content,
    updatedAt: 1,
    order: 0,
    blobSha: `sha:${id}`,
  })
  const remoteArchive = {
    notes: [note('r')],
    leaves: [leaf('r1', 'remote')],
    metadata: archiveMeta,
  }
  const ok = {
    success: true,
    message: 'github.pullOk',
    variant: 'success',
    notes: [],
    leaves: [],
    metadata: meta,
    commitSha: 'new-sha',
    archive: remoteArchive,
  }
  const failedPull = {
    success: false,
    message: 'github.pullIncomplete',
    variant: 'error',
    notes: [],
    leaves: [],
    metadata: meta,
    errorCode: 'E-4008',
  }
  const pullOptions = () => mocks.executePull.mock.calls[0][1] as { archive?: unknown } | undefined

  beforeEach(() => {
    vi.clearAllMocks()
    stores.isPulling.value = false
    stores.isPushing.value = false
    stores.isPushingBackground.value = false
    stores.isDirty.value = false
    stores.isArchiveLoaded.value = false
    stores.archiveNotes.value = []
    stores.archiveLeaves.value = []
    appState.isArchiveLoading = false
    appState.isFirstPriorityFetched = true
    appState.isPullCompleted = false
    appState.pendingRepoSync = false
    mocks.getPersistedDirtyFlag.mockReturnValue(false)
    resetLocalCompleteness({ pulledOnce: true, cacheBroken: false })
    mocks.getPersistedCacheState.mockReturnValue({ pulledOnce: true, cacheBroken: false })
    mocks.executeStaleCheck.mockResolvedValue({
      status: 'stale',
      localCommitSha: 'a',
      remoteCommitSha: 'b',
    })
    mocks.createBackup.mockResolvedValue({ notes: [{ id: 'n' }] as never[], leaves: [] as never[] })
    mocks.saveNotes.mockResolvedValue(undefined)
    mocks.saveLeaves.mockResolvedValue(undefined)
    mocks.saveArchiveNotes.mockResolvedValue(undefined)
    mocks.saveArchiveLeaves.mockResolvedValue(undefined)
    mocks.loadArchiveCacheForRepo.mockResolvedValue({ notes: [], leaves: [] })
    stores.lastKnownCommitSha.value = 'old-sha'
  })

  afterEach(() => {
    // 後続の describe にアーカイブの状態・読み出しの差し替えを持ち越さない
    stores.isArchiveLoaded.value = false
    stores.archiveNotes.value = []
    stores.archiveLeaves.value = []
    mocks.loadArchiveCacheForRepo.mockResolvedValue({ notes: [], leaves: [] })
  })

  it('アーカイブを使っていない端末（メモリに無く、キャッシュも空）: アーカイブは読まない（取得量は従来と同じ）', async () => {
    mocks.executePull.mockResolvedValue({ ...ok, archive: undefined })

    await pullFromGitHub(false)

    expect(pullOptions()?.archive).toBeUndefined()
    expect(mocks.saveArchiveNotes).not.toHaveBeenCalled()
    expect(stores.isArchiveLoaded.value).toBe(false)
  })

  it('アーカイブをロード済みの端末: アーカイブも読み直し、メモリとキャッシュを同じコミットの内容にする', async () => {
    stores.isArchiveLoaded.value = true
    stores.archiveNotes.value = [note('old')] as never
    stores.archiveLeaves.value = [leaf('o1', 'stale')] as never
    mocks.executePull.mockResolvedValue(ok)

    await pullFromGitHub(false)

    expect(pullOptions()?.archive).toBeDefined()
    expect(stores.archiveLeaves.value.map((l) => l.id)).toEqual(['r1'])
    expect(mocks.saveArchiveNotes).toHaveBeenCalledWith(remoteArchive.notes)
    expect(mocks.saveArchiveLeaves).toHaveBeenCalledWith(remoteArchive.leaves)
    expect(stores.isArchiveLoaded.value).toBe(true)
    stores.isArchiveLoaded.value = false
  })

  it('キャッシュだけにアーカイブがある端末: アーカイブも読み直してキャッシュを揃える（メモリには載せない）', async () => {
    mocks.loadArchiveCacheForRepo.mockResolvedValue({
      notes: [note('old')],
      leaves: [leaf('o1', 'stale')],
    })
    mocks.executePull.mockResolvedValue(ok)

    await pullFromGitHub(false)

    expect(pullOptions()?.archive).toBeDefined()
    expect(mocks.saveArchiveLeaves).toHaveBeenCalledWith(remoteArchive.leaves)
    expect(stores.isArchiveLoaded.value).toBe(false)
    expect(stores.archiveLeaves.value).toEqual([])
  })

  it('アーカイブの本文の blob SHA キャッシュを渡す（変わっていない本文は取り直さない）', async () => {
    mocks.loadArchiveCacheForRepo.mockResolvedValue({
      notes: [note('old')],
      leaves: [leaf('o1', 'cached body')],
    })
    mocks.executePull.mockResolvedValue(ok)

    await pullFromGitHub(false)

    const archive = pullOptions()?.archive as { cachedLeaves?: Map<string, { content: string }> }
    expect(archive.cachedLeaves?.get('sha:o1')?.content).toBe('cached body')
  })

  it('アーカイブ部分の失敗は Pull の失敗: アーカイブのメモリもキャッシュも書き換えない', async () => {
    stores.isArchiveLoaded.value = true
    stores.archiveNotes.value = [note('old')] as never
    stores.archiveLeaves.value = [leaf('o1', 'unpushed move')] as never
    mocks.executePull.mockResolvedValue(failedPull)

    await pullFromGitHub(false)

    expect(stores.archiveLeaves.value.map((l) => l.id)).toEqual(['o1'])
    expect(mocks.saveArchiveNotes).not.toHaveBeenCalled()
    expect(mocks.saveArchiveLeaves).not.toHaveBeenCalled()
    expect(appState.isPullCompleted).toBe(false)
    expect(stores.lastKnownCommitSha.value).not.toBe('new-sha')
    stores.isArchiveLoaded.value = false
  })

  describe('Push', () => {
    const pushOk = {
      success: true,
      message: 'github.pushSuccess',
      variant: 'success',
      commitSha: 'pushed-sha',
    }
    const pushArg = () => mocks.executePush.mock.calls[0][0]

    beforeEach(() => {
      mocks.executeStaleCheck.mockResolvedValue({ status: 'up_to_date' })
      mocks.executePush.mockResolvedValue(pushOk)
    })

    it('アーカイブを使っている端末（キャッシュが空でない）は、キャッシュをメモリに読んでから送る', async () => {
      // 未 Push の移動: 移動先はアーカイブのキャッシュにしかない
      mocks.loadArchiveCacheForRepo.mockResolvedValue({
        notes: [note('nm')],
        leaves: [leaf('lm', 'unpushed move')],
      })

      await pushToGitHub()

      expect(pushArg().isArchiveLoaded).toBe(true)
      expect(pushArg().archiveLeaves.map((l: { id: string }) => l.id)).toEqual(['lm'])
    })

    it('アーカイブを使っていない端末は、アーカイブを送らない（リモートのアーカイブを残す）', async () => {
      await pushToGitHub()

      expect(mocks.executePush).toHaveBeenCalledTimes(1)
      expect(pushArg().isArchiveLoaded).toBe(false)
      expect(pushArg().archiveLeaves).toBeUndefined()
    })

    it('別リポのキャッシュを読みかねない状態（リポ切替の保留中など）では、何も送らない', async () => {
      mocks.loadArchiveCacheForRepo.mockResolvedValue(null)

      await pushToGitHub()

      expect(mocks.executePush).not.toHaveBeenCalled()
      expect(stores.isPushing.value).toBe(false)
    })
  })

  it('キャッシュを読めない（リポ切替の保留中など）なら、何も変えずに Pull を取りやめる', async () => {
    mocks.loadArchiveCacheForRepo.mockResolvedValue(null)

    await pullFromGitHub(false)

    expect(mocks.executePull).not.toHaveBeenCalled()
    expect(mocks.clearAllData).not.toHaveBeenCalled()
    expect(mocks.showPullToast).toHaveBeenCalledWith(expect.any(String), 'error')
  })
})

// #332 B: 端末の内容が完全か分からない状態の手動 Push は、stale のときと同じ確認（理由つき）を出す
describe('手動 Push の欠けチェック (#332 B)', () => {
  const STALE = {
    status: 'stale' as const,
    localCommitSha: 'local-sha',
    remoteCommitSha: 'remote-sha',
  }
  const FAILED = { status: 'check_failed' as const, reason: { status: 'network_error' } }
  const UP = { status: 'up_to_date' as const }
  const pushOk = {
    success: true,
    message: 'github.pushSuccess',
    variant: 'success',
    commitSha: 'pushed-sha',
  }

  beforeEach(() => {
    vi.clearAllMocks()
    stores.isPulling.value = false
    stores.isPushing.value = false
    stores.isPushingBackground.value = false
    stores.isStale.value = false
    stores.isDirty.value = true
    stores.lastKnownCommitSha.value = 'local-sha'
    appState.isArchiveLoading = false
    appState.isFirstPriorityFetched = true
    appState.isPullCompleted = true
    appState.pendingRepoSync = false
    mocks.getPersistedDirtyFlag.mockReturnValue(false)
    mocks.flushPendingSaves.mockResolvedValue(undefined)
    mocks.fetchRemotePushCount.mockResolvedValue({ status: 'success', pushCount: 2 })
    mocks.tryRescueStalePush.mockReturnValue(false)
    mocks.executePush.mockResolvedValue(pushOk)
    mergeMocks.analyzeConflictMerge.mockResolvedValue({
      status: 'unavailable',
      reason: 'localIncomplete',
    })
    resetLocalCompleteness(COMPLETE)
  })

  type Check = typeof STALE | typeof UP
  const checks: Array<[string, Check]> = [
    ['up_to_date', UP],
    ['stale', STALE],
  ]
  const states: Array<[string, { pulledOnce: boolean; cacheBroken: boolean }]> = [
    ['欠けうる', BROKEN],
    ['欠けうる（Pull の記録なし）', BROKEN_NEVER_PULLED],
    ['完全性の記録なし', UNKNOWN],
  ]

  // #360 T37: 判定不能（check_failed）は、端末の完全性によらず確認も出さずに中止する
  it.each([
    ['完全', COMPLETE],
    ['欠けうる', BROKEN],
    ['完全性の記録なし', UNKNOWN],
  ])('判定不能（check_failed）× %s: 確認なしで中止', async (_n, state) => {
    resetLocalCompleteness(state)
    mocks.executeStaleCheck.mockResolvedValue(FAILED)

    await pushToGitHub()

    expect(mocks.choiceAsync).not.toHaveBeenCalled()
    expect(mocks.executePush).not.toHaveBeenCalled()
    expect(mocks.showPushCompletionToast).toHaveBeenCalledWith(expect.any(String), 'error')
    expect(stores.isPushing.value).toBe(false)
  })

  // #360 T38: 一度も同期していない（stale・localCommitSha=null）手動 Push は、Push を選べない
  it.each([
    ['完全', COMPLETE],
    ['欠けうる', BROKEN],
    ['完全性の記録なし', UNKNOWN],
  ])(
    '一度も同期していない stale × %s: 自動マージできなければ Pull かキャンセルだけ',
    async (_n, state) => {
      resetLocalCompleteness(state)
      mocks.executeStaleCheck.mockResolvedValue({ ...STALE, localCommitSha: null })
      mocks.choiceAsync.mockResolvedValue('push')

      await pushToGitHub()

      expect(mocks.choiceAsync).toHaveBeenCalledTimes(1)
      const [body, options] = mocks.choiceAsync.mock.calls[0]
      expect(options.map((o: { value: string }) => o.value)).toEqual(['pull', 'cancel'])
      expect(body).toContain('modal.neverSynced')
      expect(mocks.executePush).not.toHaveBeenCalled()
    }
  )

  it('空のリモート（up_to_date）への最初の Push は、完全な端末なら聞かずに送る', async () => {
    stores.lastKnownCommitSha.value = null
    mocks.executeStaleCheck.mockResolvedValue(UP)

    await pushToGitHub()

    expect(mocks.choiceAsync).not.toHaveBeenCalled()
    expect(mocks.executePush).toHaveBeenCalledTimes(1)
  })

  // 完全な端末: 今までどおり（stale のときだけ確認、それ以外は聞かずに送る）
  it.each(checks)('完全な端末 × %s', async (_n, check) => {
    mocks.executeStaleCheck.mockResolvedValue(check)
    mocks.choiceAsync.mockResolvedValue('push')

    await pushToGitHub()

    expect(mocks.choiceAsync).toHaveBeenCalledTimes(check.status === 'stale' ? 1 : 0)
    expect(mocks.executePush).toHaveBeenCalledTimes(1)
  })

  // 欠けうる / 記録なし: stale 判定の結果によらず、ちょうど 1 回だけ確認する
  describe.each(states)('%s', (_label, state) => {
    it.each(checks)(
      '× %s: 確認は 1 回（既存の 3 択）、Push で上書きすれば送る',
      async (_n, check) => {
        resetLocalCompleteness(state)
        mocks.executeStaleCheck.mockResolvedValue(check)
        mocks.choiceAsync.mockResolvedValue('push')

        await pushToGitHub()

        expect(mocks.choiceAsync).toHaveBeenCalledTimes(1)
        const [body, options] = mocks.choiceAsync.mock.calls[0]
        expect(options.map((o: { value: string }) => o.value)).toEqual(['pull', 'push', 'cancel'])
        // stale のときは今までの文言、それ以外は「端末の内容が欠けうる」理由つきの文言
        const wanted =
          check.status === 'stale' ? 'modal.staleEdit' : 'modal.pushLocalMaybeIncomplete'
        expect(body).toContain(wanted)
        if (check.status === 'stale') {
          expect(body).not.toContain('modal.pushLocalMaybeIncomplete')
        } else {
          // 'modal.staleEditDiagnostic'（診断情報）は共通。本文の staleEdit だけが無い
          expect(body).not.toMatch(/modal\.staleEdit(?!Diagnostic)/)
        }
        expect(mocks.executePush).toHaveBeenCalledTimes(1)
        expect(stores.isPushing.value).toBe(false)
      }
    )

    it.each(checks)('× %s: キャンセルすると何も変わらない', async (_n, check) => {
      resetLocalCompleteness(state)
      mocks.executeStaleCheck.mockResolvedValue(check)
      mocks.choiceAsync.mockResolvedValue('cancel')

      await pushToGitHub()

      expect(mocks.choiceAsync).toHaveBeenCalledTimes(1)
      expect(mocks.executePush).not.toHaveBeenCalled()
      expect(mocks.pushToGitHub).not.toHaveBeenCalled()
      expect(mocks.executePull).not.toHaveBeenCalled()
      expect(stores.isPushing.value).toBe(false)
      expect(getLocalCompleteness()).toBe(
        state.cacheBroken ? 'incomplete' : state.pulledOnce ? 'complete' : 'unknown'
      )
    })

    it.each(checks)('× %s: モーダル外クリック（null）はキャンセル扱い', async (_n, check) => {
      resetLocalCompleteness(state)
      mocks.executeStaleCheck.mockResolvedValue(check)
      mocks.choiceAsync.mockResolvedValue(null)

      await pushToGitHub()

      expect(mocks.executePush).not.toHaveBeenCalled()
      expect(stores.isPushing.value).toBe(false)
    })

    it('× up_to_date: Pull を先に選ぶと、Pull の完了後に Push をやり直す', async () => {
      resetLocalCompleteness(state)
      stores.isDirty.value = false
      mocks.executeStaleCheck.mockResolvedValue(UP)
      mocks.choiceAsync.mockResolvedValue('pull')
      mocks.executePull.mockResolvedValue({
        success: true,
        message: 'github.pullOk',
        variant: 'success',
        notes: [],
        leaves: [],
        metadata: { version: 1, notes: {}, leaves: {}, pushCount: 0 },
      })
      let completenessAtRepush = ''
      mocks.pushToGitHub.mockImplementation(async () => {
        completenessAtRepush = getLocalCompleteness()
      })

      await pushToGitHub()

      expect(mocks.executePull).toHaveBeenCalledTimes(1)
      expect(mocks.executePush).not.toHaveBeenCalled()
      // Pull が成功したので、やり直しの Push では欠けうる扱いが解けている
      expect(mocks.pushToGitHub).toHaveBeenCalledTimes(1)
      expect(completenessAtRepush).toBe('complete')
    })
  })

  it('stale の確認は二重に出ない（stale ＋ 欠けうる）', async () => {
    resetLocalCompleteness(BROKEN)
    mocks.executeStaleCheck.mockResolvedValue(STALE)
    mocks.choiceAsync.mockResolvedValue('cancel')

    await pushToGitHub()

    expect(mocks.choiceAsync).toHaveBeenCalledTimes(1)
    expect(stores.isStale.value).toBe(true)
  })

  it('stale でないときはプルバッジ（isStale）を立てない', async () => {
    resetLocalCompleteness(BROKEN)
    mocks.executeStaleCheck.mockResolvedValue(UP)
    mocks.choiceAsync.mockResolvedValue('cancel')

    await pushToGitHub()

    expect(stores.isStale.value).toBe(false)
  })

  it('比較（analyzeConflictMerge）には Push の stale 判定の結果をそのまま渡す', async () => {
    resetLocalCompleteness(UNKNOWN)
    mocks.executeStaleCheck.mockResolvedValue(UP)
    mocks.choiceAsync.mockResolvedValue('cancel')

    await pushToGitHub()

    expect(mergeMocks.analyzeConflictMerge).toHaveBeenCalledWith(UP, stores.settings.value)
  })

  it('stale の救済（自分の Push の取りこぼし）の後でも、欠けうるなら確認する', async () => {
    resetLocalCompleteness(BROKEN)
    mocks.executeStaleCheck.mockResolvedValue(STALE)
    mocks.tryRescueStalePush.mockReturnValue(true)
    mocks.choiceAsync.mockResolvedValue('cancel')

    await pushToGitHub()

    expect(mocks.choiceAsync).toHaveBeenCalledTimes(1)
    expect(mocks.choiceAsync.mock.calls[0][0]).toContain('modal.pushLocalMaybeIncomplete')
    expect(mocks.executePush).not.toHaveBeenCalled()
  })

  it('stale の救済の後、完全な端末なら今までどおり聞かずに送る', async () => {
    mocks.executeStaleCheck.mockResolvedValue(STALE)
    mocks.tryRescueStalePush.mockReturnValue(true)

    await pushToGitHub()

    expect(mocks.choiceAsync).not.toHaveBeenCalled()
    expect(mocks.executePush).toHaveBeenCalledTimes(1)
  })

  it('Push で上書きして成功した後、欠けうる扱いは解け、次の Push は聞かない', async () => {
    resetLocalCompleteness(BROKEN)
    mocks.executeStaleCheck.mockResolvedValue(UP)
    mocks.choiceAsync.mockResolvedValue('push')

    await pushToGitHub()
    expect(mocks.choiceAsync).toHaveBeenCalledTimes(1)
    expect(getLocalCompleteness()).not.toBe('incomplete')
  })

  // 無人の自動 Push は #333 のまま
  it('無人の自動 Push: 欠けうるなら今までどおり止める（確認は出さない）', async () => {
    resetLocalCompleteness(BROKEN)
    mocks.executeStaleCheck.mockResolvedValue(UP)

    await pushToGitHub({ unattended: true })

    expect(mocks.choiceAsync).not.toHaveBeenCalled()
    expect(mocks.executePush).not.toHaveBeenCalled()
    expect(mocks.executeStaleCheck).not.toHaveBeenCalled()
  })

  it('無人の自動 Push: 完全性の記録がないなら、確認も出さず送らない（#332 D）', async () => {
    resetLocalCompleteness(UNKNOWN)
    mocks.executeStaleCheck.mockResolvedValue(UP)

    await pushToGitHub({ unattended: true })

    expect(mocks.choiceAsync).not.toHaveBeenCalled()
    expect(mocks.executePush).not.toHaveBeenCalled()
  })

  it('無人の自動 Push: 判定不能（check_failed）なら今までどおり中止する', async () => {
    resetLocalCompleteness(UNKNOWN)
    mocks.executeStaleCheck.mockResolvedValue(FAILED)

    await pushToGitHub({ unattended: true })

    expect(mocks.choiceAsync).not.toHaveBeenCalled()
    expect(mocks.executePush).not.toHaveBeenCalled()
  })
})

// #332 B: 「Pull を先に」が空振りしない（リモートに変更が無くても、完全でない端末は取り直す）
describe('Pull の「変更なし」早期終了は complete のときだけ (#332 B)', () => {
  const ok = {
    success: true,
    message: 'github.pullOk',
    variant: 'success',
    notes: [],
    leaves: [],
    metadata: { version: 1, notes: {}, leaves: {}, pushCount: 0 },
    commitSha: 'new-sha',
  }

  beforeEach(() => {
    vi.clearAllMocks()
    stores.isPulling.value = false
    stores.isPushing.value = false
    stores.isPushingBackground.value = false
    stores.isDirty.value = false
    appState.isArchiveLoading = false
    appState.isPullCompleted = true
    appState.pendingRepoSync = false
    mocks.getPersistedDirtyFlag.mockReturnValue(false)
    mocks.executeStaleCheck.mockResolvedValue({ status: 'up_to_date' })
    mocks.executePull.mockResolvedValue(ok)
    mocks.createBackup.mockResolvedValue({ notes: [], leaves: [] })
  })

  it('complete: 変更なしを知らせて早期終了する（今までどおり）', async () => {
    resetLocalCompleteness(COMPLETE)

    await pullFromGitHub(false)

    expect(mocks.executePull).not.toHaveBeenCalled()
    expect(mocks.showPullToast).toHaveBeenCalledWith('github.noRemoteChanges', 'success')
  })

  it.each([
    ['欠けうる', BROKEN],
    ['記録なし', UNKNOWN],
  ])('%s: 早期終了せず取り直し、成功すれば complete になる', async (_l, state) => {
    resetLocalCompleteness(state)

    await pullFromGitHub(false)

    expect(mocks.executePull).toHaveBeenCalledTimes(1)
    expect(getLocalCompleteness()).toBe('complete')
  })
})

// #332 B (S1): 成功した Push の後は、記録のない端末も完全扱いにする（次の手動 Push は聞かない）
describe('Push の成功で完全扱いにする条件 (#332 B)', () => {
  const UP = { status: 'up_to_date' as const }
  const pushOk = {
    success: true,
    message: 'github.pushSuccess',
    variant: 'success',
    commitSha: 'pushed-sha',
  }

  beforeEach(() => {
    vi.clearAllMocks()
    stores.isPulling.value = false
    stores.isPushing.value = false
    stores.isPushingBackground.value = false
    stores.isDirty.value = true
    stores.lastKnownCommitSha.value = 'local-sha'
    appState.isArchiveLoading = false
    appState.isFirstPriorityFetched = true
    appState.pendingRepoSync = false
    mocks.getPersistedDirtyFlag.mockReturnValue(false)
    mocks.flushPendingSaves.mockResolvedValue(undefined)
    mocks.fetchRemotePushCount.mockResolvedValue({ status: 'success', pushCount: 2 })
    mocks.tryRescueStalePush.mockReturnValue(false)
    mocks.executeStaleCheck.mockResolvedValue(UP)
    mocks.executePush.mockResolvedValue(pushOk)
    mocks.choiceAsync.mockResolvedValue('push')
    mergeMocks.analyzeConflictMerge.mockResolvedValue({
      status: 'unavailable',
      reason: 'localIncomplete',
    })
    // 実物は Push 中の編集を再検出する。既定は「Push 中の編集なし」
    mocks.refreshDirtyState.mockImplementation(() => {
      stores.isDirty.value = false
    })
  })

  it.each([
    ['記録なし', UNKNOWN],
    ['欠けうる', BROKEN],
    ['欠けうる（Pull の記録なし）', BROKEN_NEVER_PULLED],
  ])('%s: 上書きして成功すると、2 回目以降は聞かれない', async (_l, state) => {
    resetLocalCompleteness(state)

    await pushToGitHub()
    expect(mocks.choiceAsync).toHaveBeenCalledTimes(1)
    expect(getLocalCompleteness()).toBe('complete')
    expect(mocks.setPersistedPulledOnce).toHaveBeenCalledWith('owner/repo')

    stores.isDirty.value = true
    await pushToGitHub()
    expect(mocks.choiceAsync).toHaveBeenCalledTimes(1)
    expect(mocks.executePush).toHaveBeenCalledTimes(2)
  })

  it('Push が失敗したら立てない', async () => {
    resetLocalCompleteness(UNKNOWN)
    mocks.executePush.mockResolvedValue({
      success: false,
      message: 'github.networkError',
      variant: 'error',
    })

    await pushToGitHub()

    expect(getLocalCompleteness()).toBe('unknown')
    expect(mocks.setPersistedPulledOnce).not.toHaveBeenCalled()
  })

  it('変更なしで終わったら立てない', async () => {
    resetLocalCompleteness(UNKNOWN)
    mocks.executePush.mockResolvedValue({ ...pushOk, message: 'github.noChanges' })

    await pushToGitHub()

    expect(getLocalCompleteness()).toBe('unknown')
    expect(mocks.setPersistedPulledOnce).not.toHaveBeenCalled()
  })

  it('Push 中に端末の内容が変わったら（固定 snapshot との差が残る）立てない', async () => {
    resetLocalCompleteness(UNKNOWN)
    mocks.refreshDirtyState.mockImplementation(() => {
      stores.isDirty.value = true
    })

    await pushToGitHub()

    expect(getLocalCompleteness()).toBe('unknown')
    expect(mocks.setPersistedPulledOnce).not.toHaveBeenCalled()
  })

  it('無人の自動 Push は unknown では送らないので、記録も立たない（#332 D）', async () => {
    resetLocalCompleteness(UNKNOWN)

    await pushToGitHub({ unattended: true })

    expect(getLocalCompleteness()).toBe('unknown')
    expect(mocks.setPersistedPulledOnce).not.toHaveBeenCalled()
  })
})

// #332 B (S2): 編集がある端末で「Pull を先に」を選ぶと、続けて pull-dirty の確認が出る（編集を黙って失わない）
describe('編集がある端末で Pull を先に選んだ流れ (#332 B)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    stores.isPulling.value = false
    stores.isPushing.value = false
    stores.isPushingBackground.value = false
    stores.isDirty.value = true
    appState.isArchiveLoading = false
    appState.isFirstPriorityFetched = true
    appState.isPullCompleted = true
    appState.pendingRepoSync = false
    mocks.getPersistedDirtyFlag.mockReturnValue(false)
    mocks.flushPendingSaves.mockResolvedValue(undefined)
    mocks.fetchRemotePushCount.mockResolvedValue({ status: 'success', pushCount: 2 })
    mocks.tryRescueStalePush.mockReturnValue(false)
    mocks.executeStaleCheck.mockResolvedValue({ status: 'up_to_date' })
    mergeMocks.analyzeConflictMerge.mockResolvedValue({
      status: 'unavailable',
      reason: 'localIncomplete',
    })
    resetLocalCompleteness(UNKNOWN)
  })

  it('Pull を先に → pull-dirty の確認（Pull 上書き / Push / キャンセル）が出る。キャンセルなら編集は残る', async () => {
    mocks.choiceAsync.mockResolvedValueOnce('pull').mockResolvedValueOnce('cancel')

    await pushToGitHub()

    // 1 回目: Push の確認。2 回目: pullFromGitHub が出す、手元の変更の扱いの確認
    expect(mocks.choiceAsync).toHaveBeenCalledTimes(2)
    const [body2, options2] = mocks.choiceAsync.mock.calls[1]
    expect(body2).toContain('modal.unsavedChangesChoice')
    expect(options2.map((o: { value: string }) => o.value)).toEqual(['pull', 'push', 'cancel'])
    expect(mocks.executePull).not.toHaveBeenCalled()
    expect(stores.isDirty.value).toBe(true)
  })

  it('1 回目の確認の本文は、編集がある場合の流れと「Push で上書きすれば編集は残る」ことを伝える', async () => {
    mocks.choiceAsync.mockResolvedValue('cancel')

    await pushToGitHub()

    expect(mocks.choiceAsync.mock.calls[0][0]).toContain('modal.pushLocalMaybeIncomplete')
  })
})

describe('判定不能（check_failed）の確認の本文 (#332 B・#360 T37)', () => {
  it('stale-push では確認を出さず中止する。Pull 側の確認は up_to_date で pushNeedsNetwork を添えない', async () => {
    vi.clearAllMocks()
    stores.isPulling.value = false
    stores.isPushing.value = false
    stores.isPushingBackground.value = false
    appState.isArchiveLoading = false
    appState.isFirstPriorityFetched = true
    mocks.flushPendingSaves.mockResolvedValue(undefined)
    mocks.fetchRemotePushCount.mockResolvedValue({ status: 'success', pushCount: 2 })
    mergeMocks.analyzeConflictMerge.mockResolvedValue({
      status: 'unavailable',
      reason: 'remoteStateUnknown',
    })
    mocks.choiceAsync.mockResolvedValue('cancel')
    resetLocalCompleteness(BROKEN)

    mocks.executeStaleCheck.mockResolvedValue({
      status: 'check_failed',
      reason: { status: 'network_error' },
    })
    await pushToGitHub()
    expect(mocks.choiceAsync).not.toHaveBeenCalled()

    mocks.executeStaleCheck.mockResolvedValue({ status: 'up_to_date' })
    await pushToGitHub()
    expect(mocks.choiceAsync.mock.calls[0][0]).not.toContain('modal.pushNeedsNetwork')
  })
})
