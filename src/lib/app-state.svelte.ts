/**
 * アプリケーション状態の集約モジュール（Phase 1 + Phase 2 + Phase 4）
 *
 * Phase 1: ワールドヘルパー関数、paneStateStore、定数を移動。
 * Phase 2: App.svelte の $state/$derived を appState/derivedState に移動。
 * Phase 4: onMount ロジックを initApp() に抽出。
 */

import { applySavedLocation } from './saved-location'
import type { Note, Leaf, Breadcrumb, WorldType, StaleCheckResult } from './types'
import type { Pane } from './navigation'
import type { LeafSkeleton } from './api'
import type { ModalPosition } from './ui'
import type { EditorPaneRef } from './editor/editor-pane-ref'
import { get } from 'svelte/store'
import {
  notes,
  leaves,
  archiveNotes,
  archiveLeaves,
  leftWorld,
  rightWorld,
  updateNotes,
  updateLeaves,
  updateArchiveNotes,
  updateArchiveLeaves,
  isPulling,
  isPushing,
  isPushingBackground,
  githubConfigured,
  metadata,
  dragStore,
  leafStatsStore,
  moveModalStore,
  pullProgressInfo,
  offlineLeafStore,
  lastPulledPushCount,
  settings,
  isDirty,
  isStructureDirty,
  clearAllChanges,
  getPersistedDirtyFlag,
  lastKnownCommitSha,
  initActivityDetection,
  initStoreEffects,
  setupLeaveSave,
  loadOfflineLeafStore,
  isRehydrating,
  flushPendingSaves,
  shouldAutoPush,
  resetAutoPushTimer,
  startStaleChecker,
  stopStaleChecker,
  executeStaleCheck,
  applyStaleResult,
  shouldAutoPull,
  setLastPushedSnapshot,
  isArchiveLoaded,
  archiveMetadata,
  // ワールドヘルパー（純粋関数）
  getNotesForWorld as _getNotesForWorld,
  getLeavesForWorld as _getLeavesForWorld,
  getWorldForPane as _getWorldForPane,
  getNotesForPane as _getNotesForPane,
  getLeavesForPane as _getLeavesForPane,
  getWorldForNote as _getWorldForNote,
  getWorldForLeaf as _getWorldForLeaf,
} from './stores'
import type { PaneState } from './stores'
// #314 S1: isArchiveLoading の setter から restoreStateFromUrl の待機者へ通知する
import { notifySyncActivityChanged } from './stores/sync-signal'
import { priorityItems, createPriorityLeaf, createOfflineLeaf, PRIORITY_LEAF_ID } from './utils'
import {
  loadSettings,
  loadNotes,
  loadLeaves,
  getPersistedLastPulledPushCount,
  getPersistedMetadata,
  shouldShowPwaInstallBanner,
  setCurrentRepo,
  syncRepoNameCache,
  getPushInFlightAt,
  getPersistedCacheState,
} from './data'
import { resetLocalCompleteness } from './stores/local-completeness'
import { shouldUseStartupCache, type PersistedStartupCache } from './startup-cache'
import {
  applyTheme,
  loadAndApplyCustomFont,
  loadAndApplySystemMonoFont,
  loadAndApplyCustomBackgrounds,
  showPushToast,
  showPullToast,
  alertAsync,
} from './ui'
// #321: 競合は全経路共通の resolveConflict（比較 → 自動マージ、できなければダイアログ）を通す
import { resolveConflict, isResolvingConflict } from './actions/conflict-resolve'
import type { PushToGitHubOptions } from './actions/git'
import { PUSH_HANG_THRESHOLD_MS, RESUME_RETRY_BACKOFFS_MS } from './sync/constants'
import { runResumeStaleCheckRetry } from './sync/resume-retry'
import { getSyncTarget, isSyncConfigured, type RepoKey } from './sync/sync-target'
import { setI18nProvider } from './i18n/provider-name'
import type { ApplyStaleResultOutcome } from './stores/stale-checker.svelte'
import { initI18n, _ } from './i18n'
import { isLeavingForExternalLink } from './utils/external-link'
import { waitForSwCheck } from '../main'
import { pullArchive, translateGitHubMessage } from './api'
import { initMediaOnlineRetry } from './api/media'
import { setArchiveBaseline } from './stores'

// ========================================
// Constants
// ========================================

// PWAスタンドアロンモード検出（Android戻るスワイプ対策）
export const isPWAStandalone =
  typeof window !== 'undefined' &&
  (window.matchMedia('(display-mode: standalone)').matches ||
    (window.navigator as any).standalone === true)

// PWA終了ガード用のセンチネルキー
export const PWA_EXIT_GUARD_KEY = 'pwa-exit-guard'

// ========================================
// World Helpers
// ========================================

export function getNotesForWorld(world: WorldType): Note[] {
  return _getNotesForWorld(world, notes.value, archiveNotes.value)
}

export function getLeavesForWorld(world: WorldType): Leaf[] {
  return _getLeavesForWorld(world, leaves.value, archiveLeaves.value)
}

export function getWorldForPane(pane: Pane): WorldType {
  return _getWorldForPane(pane, leftWorld.value, rightWorld.value)
}

export function getNotesForPane(pane: Pane): Note[] {
  return _getNotesForPane(pane, leftWorld.value, rightWorld.value, notes.value, archiveNotes.value)
}

export function getLeavesForPane(pane: Pane): Leaf[] {
  return _getLeavesForPane(
    pane,
    leftWorld.value,
    rightWorld.value,
    leaves.value,
    archiveLeaves.value
  )
}

export function getWorldForNote(note: Note): WorldType {
  return _getWorldForNote(note, notes.value, archiveNotes.value)
}

export function getWorldForLeaf(leaf: Leaf): WorldType {
  return _getWorldForLeaf(leaf, leaves.value, archiveLeaves.value)
}

export function setCurrentNotes(newNotes: Note[]): void {
  setNotesForWorld(leftWorld.value, newNotes)
}

export function setCurrentLeaves(newLeaves: Leaf[]): void {
  setLeavesForWorld(leftWorld.value, newLeaves)
}

export function setNotesForWorld(world: WorldType, newNotes: Note[]): void {
  if (world === 'archive') {
    updateArchiveNotes(newNotes)
  } else {
    updateNotes(newNotes)
  }
}

export function setLeavesForWorld(world: WorldType, newLeaves: Leaf[]): void {
  if (world === 'archive') {
    updateArchiveLeaves(newLeaves)
  } else {
    updateLeaves(newLeaves)
  }
}

// ========================================
// App State ($state) — Phase 2
// ========================================

let _breadcrumbs = $state<Breadcrumb[]>([])
let _breadcrumbsRight = $state<Breadcrumb[]>([])
let _editingBreadcrumb = $state<string | null>(null)
let _isLoadingUI = $state(false)
let _isFirstPriorityFetched = $state(false)
let _isPullCompleted = $state(false)
let _showSettings = $state(false)
let _i18nReady = $state(false)
let _showWelcome = $state(false)
let _showInstallBanner = $state(false)
let _deferredPrompt = $state<Event | null>(null)
let _isExportingZip = $state(false)
let _isImporting = $state(false)
let _isTesting = $state(false)
let _isArchiveLoading = $state(false)
let _isDualPane = $state(false)
let _visiblePane = $state<'left' | 'right'>('left')
let _selectedIndexLeft = $state(0)
let _selectedIndexRight = $state(0)
let _leftEditorView = $state<EditorPaneRef | null>(null)
let _leftPreviewView = $state<any>(null)
let _rightEditorView = $state<EditorPaneRef | null>(null)
let _rightPreviewView = $state<any>(null)
let _loadingLeafIds = $state(new Set<string>())
let _leafSkeletonMap = $state(new Map<string, LeafSkeleton>())
let _isRestoringFromUrl = $state(false)
let _importOccurredInSettings = $state(false)
let _atGuardEntry = $state(false)
let _pendingRepoSync = $state(false)
let _repoChangePending = $state(false)
// 他同期（pull/push/archive load）実行中に設定された新リポ名。同期完了後に
// rehydrateForRepo を走らせてから pull を開始するため、ここで待機させる。
let _pendingRehydrateRepo = $state<RepoKey | null>(null)
// #204/#205: visibility 復帰時に「Push 中ハング」を検出して isPushing を強制解除した場合に立つフラグ。
// 直後の stale check で push-hang の競合解決（resolveConflict）を行うために使う（1 度だけ消費）。
let _pushHangRecovered = $state(false)

export const appState = {
  get breadcrumbs() {
    return _breadcrumbs
  },
  set breadcrumbs(v: Breadcrumb[]) {
    _breadcrumbs = v
  },
  get breadcrumbsRight() {
    return _breadcrumbsRight
  },
  set breadcrumbsRight(v: Breadcrumb[]) {
    _breadcrumbsRight = v
  },
  get editingBreadcrumb() {
    return _editingBreadcrumb
  },
  set editingBreadcrumb(v: string | null) {
    _editingBreadcrumb = v
  },
  get isLoadingUI() {
    return _isLoadingUI
  },
  set isLoadingUI(v: boolean) {
    _isLoadingUI = v
  },
  get isFirstPriorityFetched() {
    return _isFirstPriorityFetched
  },
  set isFirstPriorityFetched(v: boolean) {
    _isFirstPriorityFetched = v
  },
  get isPullCompleted() {
    return _isPullCompleted
  },
  set isPullCompleted(v: boolean) {
    _isPullCompleted = v
  },
  get showSettings() {
    return _showSettings
  },
  set showSettings(v: boolean) {
    _showSettings = v
  },
  get i18nReady() {
    return _i18nReady
  },
  set i18nReady(v: boolean) {
    _i18nReady = v
  },
  get showWelcome() {
    return _showWelcome
  },
  set showWelcome(v: boolean) {
    _showWelcome = v
  },
  get showInstallBanner() {
    return _showInstallBanner
  },
  set showInstallBanner(v: boolean) {
    _showInstallBanner = v
  },
  get deferredPrompt() {
    return _deferredPrompt
  },
  set deferredPrompt(v: Event | null) {
    _deferredPrompt = v
  },
  get isExportingZip() {
    return _isExportingZip
  },
  set isExportingZip(v: boolean) {
    _isExportingZip = v
  },
  get isImporting() {
    return _isImporting
  },
  set isImporting(v: boolean) {
    _isImporting = v
  },
  get isTesting() {
    return _isTesting
  },
  set isTesting(v: boolean) {
    _isTesting = v
  },
  get isArchiveLoading() {
    return _isArchiveLoading
  },
  set isArchiveLoading(v: boolean) {
    _isArchiveLoading = v
    // #314 S1: restoreStateFromUrl の waitForSyncIdle 待機者を起こす
    notifySyncActivityChanged()
  },
  get isDualPane() {
    return _isDualPane
  },
  set isDualPane(v: boolean) {
    _isDualPane = v
  },
  // #437: 縦向きページャーで今見えているペイン。横向きでは両方見えるため
  // 意味を持たないが、回転で縦向きに戻ったときに見ていたペインを保つ。
  get visiblePane() {
    return _visiblePane
  },
  set visiblePane(v: 'left' | 'right') {
    _visiblePane = v
  },
  get selectedIndexLeft() {
    return _selectedIndexLeft
  },
  set selectedIndexLeft(v: number) {
    _selectedIndexLeft = v
  },
  get selectedIndexRight() {
    return _selectedIndexRight
  },
  set selectedIndexRight(v: number) {
    _selectedIndexRight = v
  },
  get leftEditorView(): EditorPaneRef | null {
    return _leftEditorView
  },
  set leftEditorView(v: EditorPaneRef | null) {
    _leftEditorView = v
  },
  get leftPreviewView() {
    return _leftPreviewView
  },
  set leftPreviewView(v: any) {
    _leftPreviewView = v
  },
  get rightEditorView(): EditorPaneRef | null {
    return _rightEditorView
  },
  set rightEditorView(v: EditorPaneRef | null) {
    _rightEditorView = v
  },
  get rightPreviewView() {
    return _rightPreviewView
  },
  set rightPreviewView(v: any) {
    _rightPreviewView = v
  },
  get loadingLeafIds() {
    return _loadingLeafIds
  },
  set loadingLeafIds(v: Set<string>) {
    _loadingLeafIds = v
  },
  get leafSkeletonMap() {
    return _leafSkeletonMap
  },
  set leafSkeletonMap(v: Map<string, LeafSkeleton>) {
    _leafSkeletonMap = v
  },
  get isRestoringFromUrl() {
    return _isRestoringFromUrl
  },
  set isRestoringFromUrl(v: boolean) {
    _isRestoringFromUrl = v
  },
  get importOccurredInSettings() {
    return _importOccurredInSettings
  },
  set importOccurredInSettings(v: boolean) {
    _importOccurredInSettings = v
  },
  get atGuardEntry() {
    return _atGuardEntry
  },
  set atGuardEntry(v: boolean) {
    _atGuardEntry = v
  },
  get pendingRepoSync() {
    return _pendingRepoSync
  },
  set pendingRepoSync(v: boolean) {
    _pendingRepoSync = v
  },
  /**
   * リポジトリ設定変更直後〜新repoのpullが開始されるまでの「予約中」フラグ。
   * pendingRepoSync（他同期完了を待つキュー）とは別概念で、
   * どちらも立っていたらユーザーには同じ青丸バッジで見せる（App.svelte）。
   */
  get repoChangePending() {
    return _repoChangePending
  },
  set repoChangePending(v: boolean) {
    _repoChangePending = v
  },
  get pendingRehydrateRepo() {
    return _pendingRehydrateRepo
  },
  set pendingRehydrateRepo(v: RepoKey | null) {
    _pendingRehydrateRepo = v
  },
  get pushHangRecovered() {
    return _pushHangRecovered
  },
  set pushHangRecovered(v: boolean) {
    _pushHangRecovered = v
  },
}

// ========================================
// App Actions Registry — Phase 3
// ========================================
// App.svelte の関数を action modules から利用するための登録パターン。
// App.svelte が registerAppActions() で登録し、action modules が appActions 経由で呼ぶ。
// 循環依存を避けるため、actions → app-state は OK だが app-state → actions は NG。

export interface AppActionsRegistry {
  selectNote: (note: Note, pane: Pane) => void
  selectLeaf: (leaf: Leaf, pane: Pane) => void
  goHome: (pane: Pane) => void
  refreshBreadcrumbs: () => void
  // #314 S-6: 常に async 関数（pane-navigation.svelte.ts の実装）を登録するため
  // 戻り値は必ず Promise<void>。呼び出し側が未 await でも .catch() を付けられるよう
  // `| void` は持たせない。
  restoreStateFromUrl: () => Promise<void>
  rebuildLeafStats: (leaves: Leaf[], notes: Note[]) => void
  resetLeafStats: () => void
  closeMoveModal: () => void
  updateOfflineContent: (content: string) => void
  pushToGitHub: (options?: PushToGitHubOptions) => Promise<void>
  pullFromGitHub: (
    isInitialStartup?: boolean,
    onCancel?: () => void | Promise<void>,
    precomputedStale?: StaleCheckResult
  ) => Promise<void>
  showPrompt: (
    message: string,
    onConfirm: (value: string) => void,
    defaultValue: string,
    position?: ModalPosition
  ) => void
  showConfirm: (message: string, onConfirm: () => void, position?: ModalPosition) => void
  getDialogPositionForPane: (pane: Pane) => ModalPosition
  getEditorView: (pane: Pane) => any
  getPreviewView: (pane: Pane) => any
}

let _appActions: AppActionsRegistry | null = null

export function registerAppActions(actions: AppActionsRegistry): void {
  _appActions = actions
}

export const appActions: AppActionsRegistry = new Proxy({} as AppActionsRegistry, {
  get(_target, prop: string) {
    if (!_appActions) {
      throw new Error(`appActions not registered yet (accessing '${prop}')`)
    }
    return (_appActions as any)[prop]
  },
})

// ========================================
// Derived State ($derived) — Phase 2
// ========================================

// Pull/Push中はボタンを無効化（リアクティブに追跡）
// #206: 背景 Push 中も追加の Push / Pull は禁止する（編集だけが再開される）
let _canPull = $derived(
  !isPulling.value && !isPushing.value && !isPushingBackground.value && !_isArchiveLoading
)
let _canPush = $derived(
  !isPulling.value &&
    !isPushing.value &&
    !isPushingBackground.value &&
    !_isArchiveLoading &&
    _isFirstPriorityFetched
)

// dragStoreへのリアクティブアクセス
let _draggedNote = $derived(dragStore.draggedNote)
let _draggedLeaf = $derived(dragStore.draggedLeaf)
let _dragOverNoteId = $derived(dragStore.dragOverNoteId)
let _dragOverLeafId = $derived(dragStore.dragOverLeafId)

// moveModalStoreへのリアクティブアクセス
let _moveModalOpen = $derived(moveModalStore.isOpen)
let _moveTargetLeaf = $derived(moveModalStore.targetLeaf)
let _moveTargetNote = $derived(moveModalStore.targetNote)
let _moveTargetPane = $derived(moveModalStore.targetPane)
let _moveTargetWorld = $derived(
  _getWorldForPane(_moveTargetPane, leftWorld.value, rightWorld.value)
)
let _moveTargetNotes = $derived(
  _getNotesForWorld(_moveTargetWorld, notes.value, archiveNotes.value)
)

// リアクティブ宣言（ワールドに応じたデータを使用）
let _leftBreadcrumbNotes = $derived(
  _getNotesForWorld(leftWorld.value, notes.value, archiveNotes.value)
)
let _leftBreadcrumbLeaves = $derived(
  _getLeavesForWorld(leftWorld.value, leaves.value, archiveLeaves.value)
)
let _rightBreadcrumbNotes = $derived(
  _getNotesForWorld(rightWorld.value, notes.value, archiveNotes.value)
)
let _rightBreadcrumbLeaves = $derived(
  _getLeavesForWorld(rightWorld.value, leaves.value, archiveLeaves.value)
)

let _isGitHubConfigured = $derived(githubConfigured.value)

// Priorityリーフをリアクティブに生成（metadataからバッジ情報を復元）
let _priorityBadgeMeta = $derived(metadata.value.leaves?.[PRIORITY_LEAF_ID])
let _currentPriorityLeaf = $derived(
  createPriorityLeaf(
    priorityItems.value,
    _priorityBadgeMeta?.badgeIcon,
    _priorityBadgeMeta?.badgeColor
  )
)

// オフラインリーフをリアクティブに生成（ストアから）
let _currentOfflineLeaf = $derived(
  createOfflineLeaf(
    offlineLeafStore.value.content,
    offlineLeafStore.value.badgeIcon,
    offlineLeafStore.value.badgeColor
  )
)

// 現在のワールド（左ペイン基準、後方互換性のため）に応じたノート・リーフ
let _currentNotes = $derived(_getNotesForWorld(leftWorld.value, notes.value, archiveNotes.value))
let _currentLeaves = $derived(
  _getLeavesForWorld(leftWorld.value, leaves.value, archiveLeaves.value)
)

// Pull中の進捗情報（i18nは含まない、フォーマットはApp.svelte側で行う）
let _pullProgressData = $derived(pullProgressInfo.value)

export const derivedState = {
  get canPull() {
    return _canPull
  },
  get canPush() {
    return _canPush
  },
  get draggedNote() {
    return _draggedNote
  },
  get draggedLeaf() {
    return _draggedLeaf
  },
  get dragOverNoteId() {
    return _dragOverNoteId
  },
  get dragOverLeafId() {
    return _dragOverLeafId
  },
  get moveModalOpen() {
    return _moveModalOpen
  },
  get moveTargetLeaf() {
    return _moveTargetLeaf
  },
  get moveTargetNote() {
    return _moveTargetNote
  },
  get moveTargetPane() {
    return _moveTargetPane
  },
  get moveTargetWorld() {
    return _moveTargetWorld
  },
  get moveTargetNotes() {
    return _moveTargetNotes
  },
  get leftBreadcrumbNotes() {
    return _leftBreadcrumbNotes
  },
  get leftBreadcrumbLeaves() {
    return _leftBreadcrumbLeaves
  },
  get rightBreadcrumbNotes() {
    return _rightBreadcrumbNotes
  },
  get rightBreadcrumbLeaves() {
    return _rightBreadcrumbLeaves
  },
  get isGitHubConfigured() {
    return _isGitHubConfigured
  },
  get priorityBadgeMeta() {
    return _priorityBadgeMeta
  },
  get currentPriorityLeaf() {
    return _currentPriorityLeaf
  },
  get currentOfflineLeaf() {
    return _currentOfflineLeaf
  },
  get currentNotes() {
    return _currentNotes
  },
  get currentLeaves() {
    return _currentLeaves
  },
  get pullProgressData() {
    return _pullProgressData
  },
}

// ========================================
// Pane State Store
// ========================================

let _paneState = $state<PaneState>({
  isFirstPriorityFetched: false,
  isPullCompleted: false,
  canPush: false,
  pushDisabledReason: '',
  selectedIndexLeft: 0,
  selectedIndexRight: 0,
  editingBreadcrumb: null,
  dragOverNoteId: null,
  dragOverLeafId: null,
  loadingLeafIds: new Set(),
  leafSkeletonMap: new Map(),
  lastPulledPushCount: 0,
  currentPriorityLeaf: null,
  currentOfflineLeaf: null,
  breadcrumbs: [],
  breadcrumbsRight: [],
  showWelcome: false,
  isLoadingUI: false,
  leftWorld: 'home',
  rightWorld: 'home',
  isArchiveLoading: false,
})

export const paneStateStore = {
  get value() {
    return _paneState
  },
  set value(v: PaneState) {
    _paneState = v
  },
}

// ========================================
// initApp() — Phase 4
// ========================================
// App.svelte の onMount ロジックを抽出。
// App.svelte 側で定義されている関数は deps 経由で受け取る。

export interface InitAppDeps {
  pullFromGitHub: (
    isInitial: boolean,
    onCancel?: () => void | Promise<void>,
    precomputedStale?: StaleCheckResult
  ) => Promise<void>
  pushToGitHub: (options?: PushToGitHubOptions) => Promise<void>
  restoreStateFromUrl: () => Promise<void>
  handleGlobalKeyDown: (e: KeyboardEvent) => void
}

/**
 * #191: ハートビート間隔。約30秒ごとに wall-clock を刻む。
 * マシンが起きていればタブが hidden でも背景タイマーは走り続ける
 * （Chrome はスロットルするが最長〜60秒で止まらない）ので、間隔 < 閾値であることが重要。
 */
export const HEARTBEAT_INTERVAL_MS = 30 * 1000

/**
 * #191: 実サスペンド（OSスリープ / 長時間 frozen tab）判定。
 * gap = 復帰時刻 − ハートビートが最後に刻んだ時刻。マシンが起きていれば背景 interval が
 * gap を〜60秒以内に保つため、タブ切替・最小化では false。プロセスが凍結していた時だけ
 * gap が閾値を超えて true になる。副作用を持たない純関数（ユニットテスト対象）。
 */
export function isLongSuspendGap(gap: number, threshold: number): boolean {
  return gap > threshold
}

/**
 * アプリ初期化処理。App.svelte の onMount から呼ばれる。
 * cleanup 関数を返す。
 */
export function initApp(deps: InitAppDeps): () => void {
  // 訪問者カウントをインクリメント（非表示、1日1回制限あり）
  // 設定ページでも表示されるが、nostalgicの重複防止機構で1回のみカウント
  fetch('https://api.nostalgic.llll-ll.com/visit?action=increment&id=agasteer-c347357a').catch(
    () => {}
  )

  // ストア副作用の初期化（isDirty → LocalStorage永続化など）
  // #158: 起動時の skip 判定前に有効化すると、旧バージョン由来で未保存だった
  // metadata / pushCount のデフォルト値を書き戻してしまうため、初期復元後まで遅延する。
  let cleanupStoreEffects = () => {}

  // ユーザーアクティビティ検知を初期化（自動保存のデバウンス用）
  const cleanupActivityDetection = initActivityDetection()
  // #325: 背景化・離脱時の保存。Pull の取得中、リポ切替中、Pull が失敗してストアを
  // 空にした状態では、ノート/リーフのキャッシュを書き換えない。
  // #321: Pull のロック中でも競合の解決中はキャッシュを消す前で、ストアは揃っている
  // （起動時の比較の間は編集できるので、離脱時にも保存する）
  const cleanupLeaveSave = setupLeaveSave(
    () =>
      appState.isFirstPriorityFetched &&
      !isRehydrating() &&
      !(isPulling.value && !appState.isPullCompleted && !isResolvingConflict())
  )

  // PWAインストールプロンプト（A2HS）
  const handleBeforeInstallPrompt = (e: Event) => {
    // スタンドアロンモード（既にインストール済み）なら表示しない
    if (isPWAStandalone) return
    // 7日間のcooldown期間内であれば表示しない
    if (!shouldShowPwaInstallBanner()) return
    // デフォルトのミニインフォバーを抑制
    e.preventDefault()
    // プロンプトを保存して後で使用
    appState.deferredPrompt = e
    // バナーを表示
    appState.showInstallBanner = true
  }
  window.addEventListener('beforeinstallprompt', handleBeforeInstallPrompt)

  // PWAがインストールされた時
  const handleAppInstalled = () => {
    appState.showInstallBanner = false
    appState.deferredPrompt = null
  }
  window.addEventListener('appinstalled', handleAppInstalled)

  // PWA終了ガードにダミーエントリを追加（ローカルヘルパー）
  function pushExitGuard() {
    if (isPWAStandalone) {
      history.pushState({ [PWA_EXIT_GUARD_KEY]: true }, '', location.href)
      appState.atGuardEntry = true
    }
  }

  // 非同期初期化処理を即座に実行
  ;(async () => {
    const loadedSettings = await loadSettings()
    Object.assign(settings.value, loadedSettings)
    // Object.assign は saveStorageData を経由しないため、保存キーのキャッシュを明示同期する
    // （URL の保存値をそのまま渡さず、getSyncTarget の key を渡す。#378）
    const loadedRepoKey = getSyncTarget(loadedSettings).key
    syncRepoNameCache(loadedRepoKey)

    // #131: 設定済みのリポがあれば per-repo DB を先にオープン（以降の loadNotes/loadLeaves 等が使う）
    // 遅延オープンにするとホーム画面の初期表示でノート/リーフ一覧を出す前に
    // setCurrentRepo 完了を待つことになり、UI 表示がブロックされる。設定画面を
    // 開く前にキャッシュから一覧を描画したいので eager open を維持する。
    if (loadedRepoKey) {
      try {
        await setCurrentRepo(loadedRepoKey)
      } catch (error) {
        console.error('Failed to open per-repo DB on startup:', error)
      }
      // #295 M1: stale check / Pull を始める前に、永続化済み metadata で store を
      // 初期化する。従来はこれを applyPersistedStartupCache() 内でしか行っておらず、
      // full pull 経路（SHA不一致・check_failed・dirty→pull で確認ダイアログを
      // 経由しない場合）では onStructure（Pull成功時）まで metadata.value がモジュール
      // 初期値の空メタデータのままだった。この状態で Pull が失敗すると
      // （git-pull.ts のバックアップ復元は notes/leaves のみで metadata は対象外）、
      // 直後に呼ばれる initStoreEffects() の初回 effect 実行が空 metadata を
      // IndexedDB へ書き戻し、保存済みの値を消してしまっていた。ここで先に
      // 復元しておけば、後続の applyPersistedStartupCache() / onStructure が
      // 同じ値（または最新値）で上書きするだけになり、矛盾は生じない。
      // isRehydrating ガードは rehydrateForRepo() 用で、この起動時初期化には
      // initStoreEffects() 未登録（cleanupStoreEffects はまだ no-op）のため無関係。
      metadata.value = (await getPersistedMetadata()) ?? {
        version: 1,
        notes: {},
        leaves: {},
        pushCount: 0,
      }
    }

    // i18n初期化（翻訳読み込み完了を待機）
    await initI18n(loadedSettings.locale)

    // #325: オフラインリーフは GitHub 設定に関係なく読み込む。起動は待たせない
    // （読み込みが終わるまでオフラインリーフは開けない。失敗はトーストで知らせるので i18n の後）
    void loadOfflineLeafStore()
    appState.i18nReady = true

    applyTheme(loadedSettings.theme, loadedSettings)
    document.title = loadedSettings.toolName

    // システム等幅Webフォントを読み込む（エディタ + codeブロック用）
    // カスタムフォントより先に読み込む（カスタムフォントが優先される）
    loadAndApplySystemMonoFont().catch((error) => {
      console.error('Failed to load system mono font:', error)
    })

    // カスタムフォントがあれば適用（アプリ全体に適用、システム等幅フォントより優先）
    if (loadedSettings.hasCustomFont) {
      loadAndApplyCustomFont().catch((error) => {
        console.error('Failed to load custom font:', error)
      })
    }

    // カスタム背景画像があれば適用（左右別々）
    if (loadedSettings.hasCustomBackgroundLeft || loadedSettings.hasCustomBackgroundRight) {
      const leftOpacity = loadedSettings.backgroundOpacityLeft ?? 0.1
      const rightOpacity = loadedSettings.backgroundOpacityRight ?? 0.1
      loadAndApplyCustomBackgrounds(leftOpacity, rightOpacity).catch((error) => {
        console.error('Failed to load custom backgrounds:', error)
      })
    }

    // 初回起動時のデータ復元。
    //
    // #158: リモート HEAD の SHA が lastKnownCommitSha と一致するなら
    // full pull を省略して IndexedDB から復元する（= アプリのバージョンが
    // 変わっただけでリロードされた場合に、GitHub への全リーフ再取得を
    // 避ける）。SHA が異なるか、まだ一度も同期していない（SHA=null）
    // 場合、またはチェックに失敗した場合は従来通り full pull。
    //
    // Pull 成功時は IndexedDB 全削除→全作成される（GitHub が唯一の真実）。
    // キャンセル時は IndexedDB から読み込んで操作可能にする。

    // PWA更新チェック完了を待つ（更新があればリロードされる）
    await waitForSwCheck

    // GitHub設定チェック
    const isConfigured = isSyncConfigured(loadedSettings)
    if (isConfigured) {
      // #158: IndexedDB / localStorage に保持したキャッシュをロードする。
      // notes / leaves は IndexedDB、metadata も IndexedDB（#295: agasteer/metadata DB）、
      // pushCount / dirty は per-repo localStorage slot から復元する。
      const loadPersistedStartupCache = async (): Promise<PersistedStartupCache> => {
        // 保留中の変更を先に IndexedDB へ保存
        await flushPendingSaves()
        return {
          wasDirty: getPersistedDirtyFlag(),
          // 記録は内容より先に読む（読み込み中の他のタブの Pull の成功を、古い内容に適用しない）
          ...getPersistedCacheState(getSyncTarget(settings.value).key),
          notes: await loadNotes(),
          leaves: await loadLeaves(),
          metadata: await getPersistedMetadata(),
          lastPulledPushCount: getPersistedLastPulledPushCount(),
        }
      }

      // ロード済みキャッシュを state に反映する。
      // adoptAsBaseline=true: clean cache とみなし snapshot/dirty を更新
      // adoptAsBaseline=false: dirty cache をそのまま開く（最低限 global dirty を維持）
      // restoreUrl=false: URL からの画面復元を呼び出し側に任せる（#321 起動時の先読み込み。
      //   復元はアーカイブを読み込むことがあり、競合の比較より前に走らせないため）
      const applyPersistedStartupCache = async (
        cache: PersistedStartupCache,
        adoptAsBaseline: boolean,
        restoreUrl = true
      ): Promise<number> => {
        notes.value = cache.notes
        leaves.value = cache.leaves
        // #321: このタブのメモリの状態を、読み込んだキャッシュに合わせる。metadata が無いのに
        // リーフがある場合も欠けとして扱う（既定の metadata でマージすると Priority バッジが消える）
        resetLocalCompleteness({
          pulledOnce: !!cache.pulledOnce,
          cacheBroken: !!cache.cacheBroken || (cache.metadata === null && cache.leaves.length > 0),
        })
        // #168: pull スキップ経路でホーム右下のリーフ数・文字数が 0 のままに
        // ならないよう、pull 完了経路と同じ集計をここで通す。
        leafStatsStore.rebuild(cache.leaves, cache.notes)
        if (cache.metadata) {
          metadata.value = cache.metadata
        }
        if (cache.lastPulledPushCount !== null) {
          lastPulledPushCount.value = cache.lastPulledPushCount
        }
        if (adoptAsBaseline) {
          setLastPushedSnapshot(cache.notes, cache.leaves, [], [])
          clearAllChanges()
        } else if (cache.wasDirty) {
          // 起動時 confirm をキャンセルした dirty cache は、差分の詳細までは
          // 再構築できないため少なくとも全体 dirty を維持する。
          isStructureDirty.value = true
        }
        appState.isFirstPriorityFetched = true
        // #314 S-A: isRestoringFromUrl の生死管理は restoreStateFromUrl 自身の
        // 世代カウンタ（isCurrentRestoreGeneration）に一本化する。以前は起動時
        // （initialStartup）だけここで isRestoringFromUrl を手動 true→false
        // トグルしていたが、この finally は無条件に false へ戻すため、世代2の
        // restoreStateFromUrl がアーカイブ待機で pending のままの間に世代1側の
        // この finally が先に false へ戻してしまうと、抑制が早く外れて
        // updateUrlFromState() が pushState を余分に積む窓があった（Q1 と同種）。
        if (restoreUrl) await deps.restoreStateFromUrl()
        return cache.notes.length + cache.leaves.length
      }

      // #158: 起動時の stale 先行チェック
      // lastKnownCommitSha が null（初回）の場合は手元に何もないので必ず full pull。
      // 非 null かつ remote HEAD と一致したときだけスキップする。
      const staleResult =
        lastKnownCommitSha.value !== null
          ? await executeStaleCheck(settings.value, lastKnownCommitSha.value)
          : null
      const persistedCache = await loadPersistedStartupCache()
      const canSkipFullPull = shouldUseStartupCache({
        lastKnownCommitSha: lastKnownCommitSha.value,
        staleResult,
        cache: persistedCache,
      })

      if (canSkipFullPull) {
        try {
          const restoredCount = await applyPersistedStartupCache(persistedCache, true)
          if (restoredCount === 0) {
            // localStorage に SHA が残っているのに IndexedDB が空。
            // 2 つの可能性がある:
            //   (a) 本当に空リポ（リーフ 0 件で push 済みの状態）
            //   (b) ブラウザが IndexedDB だけ evict した / devtools で手動削除した
            //       等の不整合ケース
            // SHA だけで両者を区別できないため、安全側に倒して full pull する。
            // (a) の場合はリモートも 0 件なので軽量（tree API 1 回 + 空応答）。
            // ノートが 1 つでも入っていれば次回起動からは skip パスに戻る。
            const shaPrefix = lastKnownCommitSha.value?.slice(0, 7) ?? '<null>'
            console.warn(
              `IndexedDB empty despite lastKnownCommitSha=${shaPrefix}; falling back to full pull ` +
                '(either truly empty repo, or local DB was evicted)'
            )
            await deps.pullFromGitHub(true)
          } else {
            // pull をスキップしたので以降の stale チェックで「リモート変更なし」が
            // 正しく判定されるよう isPullCompleted を立てる
            appState.isPullCompleted = true
          }
        } catch (error) {
          console.error('Failed to restore from IndexedDB, falling back to full pull:', error)
          await deps.pullFromGitHub(true)
        }
      } else {
        // 初回 Pull 実行（pullFromGitHub 内で dirty チェックを行う）
        // stale チェックは既に実行済みなら pullFromGitHub に渡して再取得を省略（#158）
        // #321: 前回の未 Push の変更（dirty なキャッシュ）があるときは、先にストアへ読み込んで
        // から Pull を始める。起動時の確認ダイアログでも他の経路と同じく、ローカルとリモートを
        // 比較して自動マージできるようにするため。ダイアログでのキャンセル時は
        // 読み込み済みなのでそのまま操作可能（従来のキャンセル時の読み込みと同じ状態）。
        // URL からの画面復元はここではしない（アーカイブ URL だと比較の前にアーカイブを
        // 読み込んでしまうため）。解決後に、キャンセルなら下の onCancel、マージなら Pull 成功と
        // 同じく git-pull 側、Pull 上書きなら Pull 自身が復元する。
        let startupLocalApplied = false
        if (persistedCache.wasDirty) {
          try {
            await applyPersistedStartupCache(persistedCache, false, false)
            startupLocalApplied = true
          } catch (error) {
            console.error('Failed to load dirty cache before startup pull:', error)
          }
        }
        // キャンセル時は IndexedDB から読み込んで操作可能にする
        await deps.pullFromGitHub(
          true,
          async () => {
            if (startupLocalApplied) {
              // 読み込み済み（二重に読み込まない）。先読み込みで省いた画面復元だけ行う
              await deps.restoreStateFromUrl()
              return
            }
            try {
              await applyPersistedStartupCache(persistedCache, !persistedCache.wasDirty)
            } catch (error) {
              console.error('Failed to load from IndexedDB:', error)
              // 失敗した場合は Pull を実行
              await deps.pullFromGitHub(true)
            }
          },
          staleResult ?? undefined
        )
      }
    } else {
      // 未設定の場合はウェルカムモーダルを表示
      appState.showWelcome = true
      // GitHub設定が未完了の間は操作をロックしたまま
    }

    // 初期復元が終わってから per-repo 永続化の副作用を有効化する。
    cleanupStoreEffects = initStoreEffects()

    // Stale定期チェッカーを開始（5分ごと、前回Pullから5分経過後にチェック）
    startStaleChecker()
  })()

  // アスペクト比を監視して isDualPane を更新（横 > 縦で2ペイン表示）
  const updateDualPane = () => {
    appState.isDualPane = window.innerWidth > window.innerHeight
  }
  updateDualPane()

  window.addEventListener('resize', updateDualPane)

  // #452: 場所の指定なしで起動したら、前回の場所を URL に入れる。
  // 終了ガードは現在の URL を複製するので、それより先に行う
  applySavedLocation()

  // PWAスタンドアロンモードの場合、初期終了ガードを追加
  pushExitGuard()

  // ブラウザの戻る/進むボタンに対応（PWA終了ガード含む）
  const handlePopState = (e: PopStateEvent) => {
    const wasAtGuard = appState.atGuardEntry
    appState.atGuardEntry = false

    // PWA終了ガード検出（2パターン）
    // ケース1: 後方のエントリからガードエントリに到達（e.stateにガードキーあり）
    // ケース2: ガードエントリにいて、その前に戻った（e.stateにはないがフラグで検出）
    if (isPWAStandalone && (e.state?.[PWA_EXIT_GUARD_KEY] || wasAtGuard)) {
      // ガードを再追加（アプリ終了を防ぐ）
      pushExitGuard()

      // pushState直後のUI更新はAndroid Chrome PWAで描画されないため、
      // 次フレームに遅延させる
      requestAnimationFrame(() => {
        const t = get(_)
        if (isDirty.value) {
          showPushToast(t('leaf.unsaved'), 'error')
        } else {
          showPushToast(t('pwa.exitWarning'), '')
        }
      })
      return
    }

    // 通常のpopstate処理
    // #314 S-6: ブラウザの戻る/進むは呼び出し元を await できないため未 await。
    // restoreStateFromUrl が例外を投げる経路（M-1）では未処理の Promise rejection に
    // なるため、明示的に catch してログに落とす（git-pull.ts の2箇所と同じ理由）。
    void deps.restoreStateFromUrl().catch((e) => console.error('restoreStateFromUrl failed:', e))
  }
  window.addEventListener('popstate', handlePopState)

  // ページ離脱時の確認（未保存の変更がある場合）
  // ブラウザ標準のダイアログを使用
  const handleBeforeUnload = (e: BeforeUnloadEvent) => {
    // 外部リンクを OS に渡す遷移（intent:// 等）はページを離れないので警告しない（#448）
    if (isDirty.value && !isLeavingForExternalLink()) {
      e.preventDefault()
      e.returnValue = '' // Chrome requires returnValue to be set
    }
  }
  window.addEventListener('beforeunload', handleBeforeUnload)

  // グローバルキーボードナビゲーション
  const handleKeyDown = (e: KeyboardEvent) => {
    deps.handleGlobalKeyDown(e)
  }
  window.addEventListener('keydown', handleKeyDown)

  // PWAバックグラウンド復帰時の処理（#191）
  // ハートビート interval が刻む「プロセスが生きていた最終時刻」からの gap で実サスペンド
  // （OSスリープ / 長時間 frozen tab）を判定する。マシンが起きていれば背景 interval は
  // 走り続ける（Chrome のスロットルでも最長〜60秒）ため、タブ切替・最小化では gap が小さく
  // 発火しない。実サスペンド時のみ gap が閾値を超え、long-background モーダル + stale check を
  // 実行する（リロードはしない）。以前は hidden だった実時間そのものを代理指標にしており、
  // タブを 5 分以上隠しただけでも誤発火していた。
  let lastHeartbeatTime = Date.now()
  const BACKGROUND_THRESHOLD_MS = 5 * 60 * 1000 // 5分

  // #203: 復帰直後は回線復帰の都合で 1 回目の stale check が check_failed になりがち。
  // そのまま放置すると次の周期チェック（設定した間隔。既定 5 分）まで沈黙するので、短期リトライで救う。
  // visibilitychange / online 両経路で共通利用する。
  // shouldContinue は visibility と pull/push/archiveLoading の合成条件で、ユーザーが
  // 手動 Pull を押した直後やアーカイブロード中にバックグラウンドで stale check が
  // 裏走りするのを防ぐ。両経路で揃えることで非対称性をなくす。
  const canContinueResumeRetry = () =>
    document.visibilityState === 'visible' &&
    !isPulling.value &&
    !isPushing.value &&
    !isPushingBackground.value &&
    !appState.isArchiveLoading
  const retryStaleCheckOnResume = async (logPrefix: string) => {
    const finalOutcome = await runResumeStaleCheckRetry({
      backoffsMs: RESUME_RETRY_BACKOFFS_MS,
      shouldContinue: canContinueResumeRetry,
      runStaleCheck: async (attemptIndex, backoffMs) => {
        const result = await executeStaleCheck(settings.value, lastKnownCommitSha.value)
        return applyStaleResult(
          result,
          `${logPrefix} retry #${attemptIndex + 1} (after ${backoffMs}ms)`
        )
      },
    })
    if (finalOutcome === 'check-failed') {
      console.warn(`${logPrefix}: stale-check retry exhausted; user may need to pull manually`)
    }
  }

  /**
   * #205: Push ハング復旧後にリモートが進んでいた場合、共通の競合ダイアログで判断を仰ぐ。
   * stale-push と同じ並び（pull primary / push secondary / cancel）。
   * #321: 他の経路と同じ resolveConflict（3方向比較 → 自動マージ、できなければダイアログ）を通す。
   * 自動マージしたら Push をやり直す（stale-push と同じ）。
   * cancel/null・反映失敗は何もしない（applyStaleResult で立てた赤バッジに任せる）。
   */
  // push-hang の解決中（ロックを取ってから解放するまで）。resolveConflict 自身の
  // isResolvingConflict() と合わせて、visibility 復帰のハング検出・この関数の再入を止める。
  // 本番では resolveConflict が最初の await より前に同期でカウンタを上げるため冗長だが、
  // 保険として残す（resolveConflict の実装が変わっても push-hang の再入を止める）。テストでは
  // resolveConflict をモックするので、この入口側の判定を単独で縛る役も持つ
  let resolvingPushHang = false
  const isConflictResolutionActive = () => resolvingPushHang || isResolvingConflict()

  const promptPushHangRecovery = async (staleResult: StaleCheckResult) => {
    // 他の経路と同じく、解決中（比較・ダイアログ・マージ反映）は isPushing を立てて
    // 別の Push / Pull が割り込まないようにする。別の同期が走っていて取れないときや、
    // すでに解決中のときはダイアログを出さない（applyStaleResult が立てた赤バッジに任せる）。
    // 解決中の経路は isPushing / isPulling を立てているので、下のロック判定でもほぼ先に弾かれる。
    // isConflictResolutionActive() を先に置くのは「解決中は再入しない」という意図を、
    // 個々のロックの持ち方に依存せず明示するため（挙動は同じ）
    if (
      isConflictResolutionActive() ||
      isPulling.value ||
      isPushing.value ||
      isPushingBackground.value ||
      appState.isArchiveLoading
    ) {
      return
    }
    isPushing.value = true
    resolvingPushHang = true
    let resolution: Awaited<ReturnType<typeof resolveConflict>>
    const attempts = { used: 0 }
    try {
      resolution = await resolveConflict({
        kind: 'push-hang',
        staleResult,
        localPushCount: metadata.value.pushCount,
        settings: settings.value,
        attempts,
      })
    } finally {
      // Push / Pull を呼ぶ前に必ず解放する（それぞれが自分でロックを取る）
      resolvingPushHang = false
      isPushing.value = false
    }
    if (resolution === 'pull') {
      await deps.pullFromGitHub(false)
    } else if (resolution === 'push') {
      await deps.pushToGitHub()
    } else if (resolution === 'merged') {
      // 誰も操作していないので、状態を確認できないときは Push を強行しない
      await deps.pushToGitHub({ unattended: true, autoMergeCount: attempts.used })
    }
  }

  const handleVisibilityChange = async () => {
    if (document.visibilityState === 'visible') {
      const now = Date.now()
      // #191: hidden だった実時間ではなく、ハートビートが最後に刻んだ時刻からの gap を見る。
      const gap = now - lastHeartbeatTime

      // #204: Push 中にスリープ → 復帰、で isPushing が true のまま固まっているケースを救う。
      // Phase A の Promise.race タイムアウトでもなお isPushing が true のままになるパス
      // （バックグラウンドで JS タイマー停止 → 復帰時に reject も発火する前 など）の保険。
      // #206: 2 段階 Push の導入後、HTTP 送信フェーズは isPushingBackground で表現される
      // ため、両フラグのいずれかが立ったまま固まっているケースを救う。
      const inFlight = getPushInFlightAt()
      const pushPhaseStuck = isPushing.value || isPushingBackground.value
      // #321: 競合の解決中は、ロックを立てているのは解決中の経路（ハングではない）なので
      // 検出しない（外からロックを落とす・ダイアログを再入させる経路を作らない）
      if (
        !isConflictResolutionActive() &&
        pushPhaseStuck &&
        inFlight &&
        now - inFlight > PUSH_HANG_THRESHOLD_MS
      ) {
        console.warn(
          `Push hang detected on visibility resume (inFlight age: ${now - inFlight}ms); clearing isPushing/isPushingBackground`
        )
        isPushing.value = false
        isPushingBackground.value = false
        // pushInFlightAt は意図的に残す: 直後の stale check で
        //   - Push が成功していた場合 → applyStaleResult が SHA だけ更新して救済
        //   - Push が成功していなかった場合 → push-hang ダイアログでユーザー判断
        appState.pushHangRecovered = true
      }

      // #205: Push ハング復旧フラグは visibility 復帰時に必ず 1 回で消費する。
      // 例外（alertAsync reject、stale check throw 等）が起きても残留しないよう
      // try/finally で確実にクリアする。フラグはこのブロック先頭で取り出して
      // ローカル変数化し、後段の判定はそちらで行う（race を避ける）。
      const consumePushHangFlag = appState.pushHangRecovered
      // stale check を走らせ、outcome === 'stale-dirty' のときのみ push-hang 判断ダイアログを出す。
      // applyStaleResult の救済ブランチ（'rescued'）が走った場合はユーザー判断不要なので
      // ダイアログを抑制する（救済との二重発火を回避: #204 must）。
      const runStaleCheckAndMaybePromptHang = async (
        logContext: string
      ): Promise<ApplyStaleResultOutcome> => {
        const staleResult = await executeStaleCheck(settings.value, lastKnownCommitSha.value)
        const outcome = applyStaleResult(staleResult, logContext)
        if (consumePushHangFlag && outcome === 'stale-dirty') {
          await promptPushHangRecovery(staleResult)
        }
        return outcome
      }

      try {
        if (isLongSuspendGap(gap, BACKGROUND_THRESHOLD_MS)) {
          console.log(`Process was suspended for ~${Math.round(gap / 1000)}s (heartbeat gap)`)
          // モーダルを表示し、閉じたら状態確認を実行
          const t = get(_)
          await alertAsync(t('modal.longBackground'), 'center')
          const outcome = await runStaleCheckAndMaybePromptHang('Long-background resume')
          if (outcome === 'check-failed') {
            await retryStaleCheckOnResume('Long-background resume')
          }
        } else if (consumePushHangFlag) {
          // BACKGROUND_THRESHOLD_MS 未満でも hang は検出済み。軽量な stale check だけ走らせる。
          const outcome = await runStaleCheckAndMaybePromptHang('Push hang resume')
          if (outcome === 'check-failed') {
            await retryStaleCheckOnResume('Push hang resume')
          }
        }
      } finally {
        if (consumePushHangFlag) appState.pushHangRecovered = false
      }
      // #191: gap 判定の後に基準を更新し、直後に visibilitychange が連発しても再発火しないようにする。
      lastHeartbeatTime = Date.now()

      // PWA復帰時のレイアウト修復（フッターが画面外に出る問題の対策）
      requestAnimationFrame(() => {
        // resizeイベントをトリガーしてレイアウトを再計算
        window.dispatchEvent(new Event('resize'))

        // フッターが画面内にあることを確認し、なければスクロールをリセット
        const footers = document.querySelectorAll('.footer-fixed')
        footers.forEach((footer) => {
          const rect = footer.getBoundingClientRect()
          if (rect.top > window.innerHeight || rect.bottom < 0) {
            // フッターが画面外にある場合、親コンテナのスクロールをリセット
            const parent = footer.closest('.left-column, .right-column')
            if (parent) {
              const mainPane = parent.querySelector('.main-pane')
              if (mainPane) {
                ;(mainPane as HTMLElement).scrollTop = 0
              }
            }
          }
        })
      })
    }
    // #191: hidden 分岐は不要。ハートビート interval が visibility に関係なく wall-clock を刻む。
  }
  document.addEventListener('visibilitychange', handleVisibilityChange)

  // #191: ハートビート。約30秒ごとに wall-clock を刻む。マシンが起きていればタブが hidden でも
  // 背景 interval は走り続ける（Chrome のスロットルでも最長〜60秒）。プロセスが凍結
  // （OSサスペンド / 長時間 frozen tab）した時だけ lastHeartbeatTime が古くなり、visible 復帰時の
  // gap 判定で実サスペンドを検出できる。teardown で必ず clearInterval する。
  const heartbeatInterval = setInterval(() => {
    lastHeartbeatTime = Date.now()
  }, HEARTBEAT_INTERVAL_MS)

  // オンライン復帰時の自動Pull リトライ
  // 初回Pull失敗（オフライン起動）後、ネットワーク復帰で自動的にPullを再試行する
  // #203: online イベントは DHCP 再取得・キャリア切替などで短時間に複数回発火することが
  // あるため、in-flight ガードで stale check の二重発火を防ぐ。
  let onlineStaleCheckInFlight = false
  const handleOnline = () => {
    if (!appState.isFirstPriorityFetched && !isPulling.value) {
      console.log('Online detected: retrying initial pull')
      deps.pullFromGitHub(true)
      return
    }
    // #203: 通常運用中（初回 Pull 済み）でも、長時間オフライン後に online 復帰した
    // タイミングで stale check を一発走らせる。これにより、visibilitychange が
    // 発火していないが回線だけが復帰したケースでも自動同期に再合流できる。
    // visibility が hidden の場合は走らせない（visibilitychange 側に任せる）。
    if (
      appState.isFirstPriorityFetched &&
      document.visibilityState === 'visible' &&
      !isPulling.value &&
      !isPushing.value &&
      !isPushingBackground.value &&
      !appState.isArchiveLoading &&
      githubConfigured.value &&
      !onlineStaleCheckInFlight
    ) {
      onlineStaleCheckInFlight = true
      console.log(
        'Online detected (post-startup): running stale check to recover from offline silence'
      )
      void (async () => {
        try {
          const result = await executeStaleCheck(settings.value, lastKnownCommitSha.value)
          const outcome = applyStaleResult(result, 'Online resume')
          // visibility 経路と同じく check-failed なら短期リトライをかける（ポリシー統一）。
          // online → 即 visibilitychange のシーケンスでない、純粋な online 復帰ケースの救済。
          if (outcome === 'check-failed') {
            await retryStaleCheckOnResume('Online resume')
          }
        } catch (e) {
          // unhandled rejection を出さないため握る。stale check の一時失敗は実害が薄く、
          // 周期チェッカー or 次の visibility 復帰で改めて拾われる。
          console.warn('Online resume stale-check error (ignored, will retry next cycle):', e)
        } finally {
          onlineStaleCheckInFlight = false
        }
      })()
    }
  }
  window.addEventListener('online', handleOnline)

  // #242: メディア pending キューの online リトライ（Push/Pull とは独立したサブシステム）
  const cleanupMediaOnlineRetry = initMediaOnlineRetry(() => settings.value)

  // 文言の `{provider}`（同期先の表示名）を、設定のリポジトリ欄から決まる同期先に合わせる（#379）
  const cleanupI18nProvider = $effect.root(() => {
    $effect(() => {
      setI18nProvider(getSyncTarget(settings.value).provider)
    })
  })

  // 自動Push機能（$effect.rootで購読）
  const cleanupAutoPush = $effect.root(() => {
    $effect(() => {
      const should = shouldAutoPush.value
      if (!should) return

      // フラグをリセット（連続実行防止）
      shouldAutoPush.value = false

      // バックグラウンドでは実行しない
      if (document.visibilityState !== 'visible') return

      // GitHub設定がなければスキップ
      if (!githubConfigured.value) return

      // Push/Pull中またはアーカイブロード中はスキップ
      // #206: 背景 Push 中も別の同期は走らせない
      if (
        isPulling.value ||
        isPushing.value ||
        isPushingBackground.value ||
        appState.isArchiveLoading
      )
        return

      // 初回Pullが完了していなければスキップ
      if (!appState.isFirstPriorityFetched) return

      console.log('Auto-push triggered')
      ;(async () => {
        // #235: stale 判定・push-in-flight 救済・衝突ダイアログは pushToGitHub()
        // の preflight に一本化する。以前はここでも自前 stale check + ダイアログを
        // 出しており、「Pushでリモートを上書き」を選んでも preflight が再び同じ
        // stale を検知して同一ダイアログが 2 連続で出ていた（GitHub Refs API の
        // 二重呼び出しでもあった）。ダイアログの選択肢（pull first / 上書き /
        // cancel）と診断情報は preflight 側の showConflictDialog がそのまま担う。
        //
        // タイマーは先にリセットする: preflight のダイアログでキャンセルされたり
        // Push が失敗して dirty のまま残っても、1 秒ごとの再発火にならず次の試行は
        // 42 秒後になる（旧実装の cancel / check_failed 時と同じ間隔）。
        // 成功時は isDirty=false になった時点で進捗側の $effect が
        // タイマーを止めるので影響しない。
        resetAutoPushTimer()
        try {
          // 無人発火なので check_failed（オフライン等）では Push を強行しない
          // （旧実装の「静かにスキップ」を明示オプションで維持）
          await deps.pushToGitHub({ unattended: true })
        } catch (e) {
          // pushToGitHub は想定外エラーを rethrow する設計（actions/git.ts）。
          // auto-push は fire-and-forget のため unhandledrejection にしない。
          console.error('Auto-push failed:', e)
        }
      })()
    })
    return () => {}
  })

  // 自動Pull機能（$effect.rootで購読）
  // stale-checker.tsでstale検出かつローカルがクリーンなときにtrueになる
  const cleanupAutoPull = $effect.root(() => {
    $effect(() => {
      const should = shouldAutoPull.value
      if (!should) return

      // フラグをリセット（連続実行防止）
      shouldAutoPull.value = false

      // バックグラウンドでは実行しない
      if (document.visibilityState !== 'visible') return

      // GitHub設定がなければスキップ
      if (!githubConfigured.value) return

      // Push/Pull中またはアーカイブロード中はスキップ
      // #206: 背景 Push 中も別の同期は走らせない
      if (
        isPulling.value ||
        isPushing.value ||
        isPushingBackground.value ||
        appState.isArchiveLoading
      )
        return

      // 初回Pullが完了していなければスキップ
      if (!appState.isFirstPriorityFetched) return

      console.log('Auto-pull triggered (stale detected, local is clean)')

      // Pull実行（ダーティチェックなし、すでにstale-checkerで確認済み）
      deps.pullFromGitHub(false)
    })
    return () => {}
  })

  return () => {
    window.removeEventListener('popstate', handlePopState)
    window.removeEventListener('resize', updateDualPane)
    window.removeEventListener('beforeunload', handleBeforeUnload)
    window.removeEventListener('keydown', handleKeyDown)
    window.removeEventListener('beforeinstallprompt', handleBeforeInstallPrompt)
    window.removeEventListener('appinstalled', handleAppInstalled)
    document.removeEventListener('visibilitychange', handleVisibilityChange)
    clearInterval(heartbeatInterval)
    window.removeEventListener('online', handleOnline)
    cleanupMediaOnlineRetry()
    cleanupI18nProvider()
    cleanupAutoPush()
    cleanupAutoPull()
    cleanupStoreEffects()
    cleanupActivityDetection()
    cleanupLeaveSave()
    stopStaleChecker()
  }
}
