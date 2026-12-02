/**
 * 自動保存機構
 * ユーザー操作を検知し、無操作が一定時間続いたら自動保存・自動Pushを実行
 */

// #300: stores.svelte.ts 分割後は core-state.svelte.ts から直接読む（循環 import 回避。
// store-mutations.ts がこのファイルの initAutoPushProgress を直接 import して呼ぶため、
// stores.svelte.ts（→ store-mutations.ts を re-export）を import すると循環になる）
import { leaves, notes, archiveLeaves, archiveNotes, settings } from './core-state.svelte'
import { autoPushIntervalMs } from '../sync/intervals'
import { saveLeaves, saveNotes, saveArchiveLeaves, saveArchiveNotes } from '../data/storage'
import { flushOfflineWrites } from '../data/offline-storage'
import { flushAllEditors } from './editor-registry'

/**
 * 自動Push進捗（0〜1）
 * 最後のアクティビティから自動Pushまでの進捗を表示
 * 0 = 変更なし or Push完了直後、1 = 自動Push直前
 */
let _autoPushProgress = $state<number>(0)
export const autoPushProgress = {
  get value() {
    return _autoPushProgress
  },
  set value(v: number) {
    _autoPushProgress = v
  },
}

// デバウンス間隔（ミリ秒）
const AUTO_SAVE_DELAY = 1000

// 自動Push間隔は設定値から読む（#346）。範囲・既定値は sync/constants.ts。
// 1秒ごとの判定のたびに読むので、設定を変えると次の判定から（再起動なしで）反映される

// 保存が必要かどうかのフラグ
let pendingLeavesSave = false
let pendingNotesSave = false
let pendingArchiveLeavesSave = false
let pendingArchiveNotesSave = false

// タイマーID
let activityTimerId: ReturnType<typeof setTimeout> | null = null
let progressUpdateIntervalId: ReturnType<typeof setInterval> | null = null

// 初期化済みフラグ
let initialized = false

// 進捗更新用の状態
let hasChangesValue = false
let dirtyStartTime = 0 // 最後のアクティビティ時刻（変更がある状態で）

// 自動Pushトリガー用ストア（設定した間隔が経過したらtrueになる）
let _shouldAutoPush = $state<boolean>(false)
export const shouldAutoPush = {
  get value() {
    return _shouldAutoPush
  },
  set value(v: boolean) {
    _shouldAutoPush = v
  },
}

/**
 * isDirty の型（getter-only オブジェクト）
 */
interface ReadableValue<T> {
  readonly value: T
}

/**
 * 進捗追跡を初期化（store-mutations.tsからの呼び出しで遅延設定。循環 import 回避の詳細は
 * このファイル冒頭のコメント参照）
 */
export function initAutoPushProgress(isDirty: ReadableValue<boolean>): void {
  // isDirtyの変化を監視して進捗を管理
  // $effect.root() で非コンポーネントコンテキストでも動くようにする
  $effect.root(() => {
    $effect(() => {
      const value = isDirty.value
      // false → true になった瞬間に開始時刻を記録
      if (value && !hasChangesValue) {
        dirtyStartTime = Date.now()
      }
      // true → false になった瞬間にリセット
      if (!value && hasChangesValue) {
        dirtyStartTime = 0
        autoPushProgress.value = 0
        shouldAutoPush.value = false
      }
      hasChangesValue = value
    })
  })

  // 進捗自動更新タイマー（1秒ごとに進捗計算と自動Push判定）
  if (progressUpdateIntervalId) {
    clearInterval(progressUpdateIntervalId)
  }
  progressUpdateIntervalId = setInterval(() => {
    if (!hasChangesValue || dirtyStartTime === 0) {
      autoPushProgress.value = 0
      shouldAutoPush.value = false
      return
    }
    const elapsed = Date.now() - dirtyStartTime
    const intervalMs = autoPushIntervalMs(settings.value)
    const progress = Math.min(elapsed / intervalMs, 1)
    autoPushProgress.value = progress

    // 設定した間隔が経過したら自動Pushをトリガー
    if (elapsed >= intervalMs) {
      shouldAutoPush.value = true
    }
  }, 1000)
}

/**
 * 自動Pushが実行された後に呼ぶ（タイマーをリセット）
 */
export function resetAutoPushTimer(): void {
  dirtyStartTime = Date.now()
  autoPushProgress.value = 0
  shouldAutoPush.value = false
}

/**
 * リーフ保存をスケジュール
 */
export function scheduleLeavesSave(): void {
  pendingLeavesSave = true
  resetActivityTimer()
}

/**
 * ノート保存をスケジュール
 */
export function scheduleNotesSave(): void {
  pendingNotesSave = true
  resetActivityTimer()
}

/**
 * アーカイブリーフ保存をスケジュール
 */
export function scheduleArchiveLeavesSave(): void {
  pendingArchiveLeavesSave = true
  resetActivityTimer()
}

/**
 * アーカイブノート保存をスケジュール
 */
export function scheduleArchiveNotesSave(): void {
  pendingArchiveNotesSave = true
  resetActivityTimer()
}

/**
 * 保留中の保存を即座に実行
 */
export async function flushPendingSaves(): Promise<void> {
  if (activityTimerId) {
    clearTimeout(activityTimerId)
    activityTimerId = null
  }
  await executePendingSaves()
}

// ストアを置き換えるたびに増やす。置き換え前に始めた保存が後で失敗しても、再試行しない
let homeGeneration = 0
let archiveGeneration = 0

/**
 * ノート/リーフのストアを置き換える（Pull のクリア・失敗、リポ切替）ときに呼ぶ（#332 E）。
 * 保留フラグは「今のストアに未保存の変更がある」という意味なので、置き換え後の空や部分的な
 * ストアでキャッシュを全置換しないように取り下げる。
 *
 * @param scope 'home' はノートとリーフだけ（Pull。アーカイブのストアは置き換えない）、
 *   'all' はアーカイブも含む（リポ切替）
 */
export function discardPendingCacheSaves(scope: 'home' | 'all'): void {
  homeGeneration++
  pendingLeavesSave = false
  pendingNotesSave = false
  if (scope === 'all') {
    archiveGeneration++
    pendingArchiveLeavesSave = false
    pendingArchiveNotesSave = false
  }
}

/**
 * 保存に失敗したら保留フラグを戻し、次の操作・背景化・離脱・Pull 開始で再試行する（#332 E）。
 * タイマーは張らない。失敗し続けても 1 秒ごとに繰り返さないため。
 */
function retryOnFailure(
  save: Promise<void>,
  label: string,
  archive: boolean,
  restore: () => void
): Promise<void> {
  // 呼び出し側は、保存を始めた直後（同じ同期の区間）にここへ渡す。世代はその時点のものなので、
  // 置き換え（discardPendingCacheSaves）が間に入った場合だけ、後の失敗で世代が食い違う
  const generation = archive ? archiveGeneration : homeGeneration
  return save.catch((err) => {
    console.error(`Failed to persist ${label}:`, err)
    if (generation === (archive ? archiveGeneration : homeGeneration)) restore()
  })
}

/**
 * 保留中の保存を実行（内部用）
 */
async function executePendingSaves(): Promise<void> {
  const promises: Promise<void>[] = []

  if (pendingLeavesSave) {
    pendingLeavesSave = false
    promises.push(
      retryOnFailure(saveLeaves(leaves.value), 'leaves', false, () => (pendingLeavesSave = true))
    )
  }

  if (pendingNotesSave) {
    pendingNotesSave = false
    promises.push(
      retryOnFailure(saveNotes(notes.value), 'notes', false, () => (pendingNotesSave = true))
    )
  }

  if (pendingArchiveLeavesSave) {
    pendingArchiveLeavesSave = false
    promises.push(
      retryOnFailure(
        saveArchiveLeaves(archiveLeaves.value),
        'archive leaves',
        true,
        () => (pendingArchiveLeavesSave = true)
      )
    )
  }

  if (pendingArchiveNotesSave) {
    pendingArchiveNotesSave = false
    promises.push(
      retryOnFailure(
        saveArchiveNotes(archiveNotes.value),
        'archive notes',
        true,
        () => (pendingArchiveNotesSave = true)
      )
    )
  }

  await Promise.all(promises)
}

/**
 * アクティビティタイマーをリセット
 * 最後の操作から AUTO_SAVE_DELAY ミリ秒後に保存を実行
 */
function resetActivityTimer(): void {
  if (activityTimerId) {
    clearTimeout(activityTimerId)
  }

  activityTimerId = setTimeout(() => {
    activityTimerId = null
    executePendingSaves()
  }, AUTO_SAVE_DELAY)
}

/**
 * ユーザーアクティビティを検知するイベントハンドラ
 */
function handleUserActivity(): void {
  // 保留中の保存がある場合のみタイマーをリセット
  if (
    pendingLeavesSave ||
    pendingNotesSave ||
    pendingArchiveLeavesSave ||
    pendingArchiveNotesSave
  ) {
    resetActivityTimer()
  }

  // 変更がある状態でアクティビティがあれば、自動Push開始時刻をリセット
  if (hasChangesValue) {
    dirtyStartTime = Date.now()
    // 即座にバーを0にリセット
    autoPushProgress.value = 0
  }
}

/**
 * アクティビティ検知を初期化
 * App.svelte の onMount で呼び出す
 */
export function initActivityDetection(): () => void {
  if (initialized) {
    return () => {}
  }
  initialized = true

  // 検知するイベント
  const events = ['keydown', 'keyup', 'click', 'touchstart', 'scroll', 'mousemove']

  // passive: true でパフォーマンス向上
  const options: AddEventListenerOptions = { passive: true, capture: true }

  events.forEach((event) => {
    document.addEventListener(event, handleUserActivity, options)
  })

  // クリーンアップ関数を返す
  return () => {
    events.forEach((event) => {
      document.removeEventListener(event, handleUserActivity, options)
    })
    if (activityTimerId) {
      clearTimeout(activityTimerId)
      activityTimerId = null
    }
    if (progressUpdateIntervalId) {
      clearInterval(progressUpdateIntervalId)
      progressUpdateIntervalId = null
    }
    initialized = false
  }
}

/**
 * 背景化・ページ離脱時に保存する（#325）
 *
 * モバイルでは beforeunload が発火しないまま終了されることがあるため、
 * visibilitychange(hidden) と pagehide でも保存する。非同期の保存なので、直後に
 * プロセスが強制終了された場合の完了は保証できない。
 *
 * @param canSaveCaches ノート/リーフのストアが IndexedDB キャッシュへ書き戻せる状態か。
 *   Pull やリポ切替の途中はストアが空・部分的で、全置換で保存するとキャッシュが壊れる。
 *   false の間は保留フラグを残し、何も書かない（オフラインリーフは別経路で常に保存する）。
 */
export function setupLeaveSave(canSaveCaches: () => boolean): () => void {
  const save = () => {
    // IME 変換中で store に届いていない入力を先に反映する
    flushAllEditors()
    void flushOfflineWrites()
    if (canSaveCaches()) {
      void flushPendingSaves()
    }
  }
  const handleVisibilityChange = () => {
    if (document.visibilityState === 'hidden') save()
  }

  document.addEventListener('visibilitychange', handleVisibilityChange)
  window.addEventListener('pagehide', save)
  window.addEventListener('beforeunload', save)
  return () => {
    document.removeEventListener('visibilitychange', handleVisibilityChange)
    window.removeEventListener('pagehide', save)
    window.removeEventListener('beforeunload', save)
  }
}
