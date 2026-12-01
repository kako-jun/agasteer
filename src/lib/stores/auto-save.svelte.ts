/**
 * 自動保存機構
 * ユーザー操作を検知し、無操作が一定時間続いたら自動保存・自動Pushを実行
 */

// #300: stores.svelte.ts 分割後は core-state.svelte.ts から直接読む（循環 import 回避。
// store-mutations.ts がこのファイルの initAutoPushProgress を直接 import して呼ぶため、
// stores.svelte.ts（→ store-mutations.ts を re-export）を import すると循環になる）
import { leaves, notes, archiveLeaves, archiveNotes } from './core-state.svelte'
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

// 自動Push間隔（ミリ秒）
const AUTO_PUSH_INTERVAL_MS = 42 * 1000 // 42秒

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

// 自動Pushトリガー用ストア（5分経過時にtrueになる）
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
    const progress = Math.min(elapsed / AUTO_PUSH_INTERVAL_MS, 1)
    autoPushProgress.value = progress

    // 5分経過で自動Pushをトリガー
    if (elapsed >= AUTO_PUSH_INTERVAL_MS) {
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

/**
 * 保留中の保存を実行（内部用）
 */
async function executePendingSaves(): Promise<void> {
  const promises: Promise<void>[] = []

  if (pendingLeavesSave) {
    pendingLeavesSave = false
    const currentLeaves = leaves.value
    promises.push(
      saveLeaves(currentLeaves).catch((err) => console.error('Failed to persist leaves:', err))
    )
  }

  if (pendingNotesSave) {
    pendingNotesSave = false
    const currentNotes = notes.value
    promises.push(
      saveNotes(currentNotes).catch((err) => console.error('Failed to persist notes:', err))
    )
  }

  if (pendingArchiveLeavesSave) {
    pendingArchiveLeavesSave = false
    const currentArchiveLeaves = archiveLeaves.value
    promises.push(
      saveArchiveLeaves(currentArchiveLeaves).catch((err) =>
        console.error('Failed to persist archive leaves:', err)
      )
    )
  }

  if (pendingArchiveNotesSave) {
    pendingArchiveNotesSave = false
    const currentArchiveNotes = archiveNotes.value
    promises.push(
      saveArchiveNotes(currentArchiveNotes).catch((err) =>
        console.error('Failed to persist archive notes:', err)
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
