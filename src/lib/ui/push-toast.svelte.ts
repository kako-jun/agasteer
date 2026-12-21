import { clampMonotonicCountdown } from '../sync/push-stages'
import type { ToastState } from './ui.svelte'

/**
 * Pushトーストの状態
 */
let _pushToastState = $state<ToastState>({
  message: '',
  variant: '',
})
export const pushToastState = {
  get value() {
    return _pushToastState
  },
  set value(v: ToastState) {
    _pushToastState = v
  },
}

/**
 * Push トーストのアクション（ボタン）表示（#316）。
 *
 * 手動 Push の preflight で ref 追従遅れの再確認が走る間だけ、トーストに
 * 「キャンセル」ボタンを出すために使う。トーストが差し替わる・消えるときに
 * 一緒に下ろす（displayPushToast / clearPushToast 側で担保）。
 */
export interface PushToastAction {
  label: string
  run: () => void
}

let _pushToastAction = $state<PushToastAction | null>(null)
export const pushToastAction = {
  get value() {
    return _pushToastAction
  },
}

/** トーストにアクション（ボタン）を付ける。表示中のトーストに対してだけ使う */
export function setPushToastAction(action: PushToastAction | null) {
  _pushToastAction = action
}

/**
 * Push トーストのカウントダウン（残りステージ数、#238）
 *
 * sticky Push トースト表示中に FF 風カウントダウンとして 2 行目に表示する。
 * null = 非表示。setPushToastCountdown は単調減少ガード付きで、リトライ・
 * 救済経路で内部的にステージが巻き戻っても表示上の数字は絶対に増やさない。
 */
let _pushToastCountdown = $state<number | null>(null)
export const pushToastCountdown = {
  get value() {
    return _pushToastCountdown
  },
}

/**
 * カウントダウンの最低表示時間（ペーシング、#238 実機フィードバック）。
 *
 * 実ステージの所要は偏っている（3=本文アップロードが支配的、2/1 は軽い API で
 * 一瞬）ため、通知をそのまま反映すると終盤の数字が駆け抜けて読めない。
 * 表示中の数字は最低この時間保持し、次の値はキューに積んで順に表示する。
 */
export const PUSH_COUNTDOWN_MIN_HOLD_MS = 400

/**
 * Push トースト状態への書き込み世代（displayPushToast / showStickyPushToast /
 * clearPushToast が表示を差し替えるたびにインクリメント。自動消滅タイマー自身
 * が消す書き込みでは進めない）。
 *
 * displayPushToast の自動消滅タイマーは、自分が書き込んだ時点の世代を保持し、
 * 発火時に最新世代と一致するときだけ状態を触る（後勝ち）。メッセージ文字列の
 * 比較だと同一文言を連続表示したとき旧タイマーが新しい表示を誤って消してしま
 * うため、比較キーは世代カウンタにする（#308）。
 */
let toastGeneration = 0

/** いま表示中のものが sticky（Push 送信中）か。displayPushToast・clearPushToast で下ろす（#433） */
let stickyShown = false

/** 表示待ちの残りステージ数キュー（単調減少ガード通過済みの値だけが入る） */
let countdownQueue: number[] = []
/** 表示中の数字の最低保持タイマー。非 null の間は次の値を表示しない */
let countdownHoldTimer: ReturnType<typeof setTimeout> | null = null
/**
 * キュー消化待ちの Push 完了トースト（success のみ・showPushCompletionToast 専用）。
 * drain 完了時、または割り込んだ汎用トーストの2秒消滅時に必ず表示される
 */
let pendingSuccessToast: ToastState | null = null

/** カウントダウンがまだ消化中（数字を保持中、またはキューに次の値がある）か */
function isCountdownDraining(): boolean {
  return countdownHoldTimer !== null || countdownQueue.length > 0
}

/** カウントダウンのキュー・保持タイマーだけを破棄する（遅延中の完了トーストは残す） */
function discardCountdownQueue() {
  countdownQueue = []
  if (countdownHoldTimer !== null) {
    clearTimeout(countdownHoldTimer)
    countdownHoldTimer = null
  }
}

/** ペーシング状態（キュー・保持タイマー・遅延中の完了トースト）を全破棄する */
function resetCountdownPacing() {
  discardCountdownQueue()
  pendingSuccessToast = null
}

/**
 * キューの先頭を表示して MIN_HOLD の保持に入る。保持中なら何もしない
 * （保持タイマー満了時に再帰的に呼ばれて次を消化する）。
 * キューが掃けたら、遅延していた成功トーストを表示する。
 */
function drainCountdownQueue() {
  if (countdownHoldTimer !== null) return
  const next = countdownQueue.shift()
  if (next === undefined) {
    // キューが掃けた（最後の数字も MIN_HOLD 表示済み）
    const pending = pendingSuccessToast
    if (pending !== null) {
      pendingSuccessToast = null
      displayPushToast(pending.message, pending.variant)
    }
    return
  }
  _pushToastCountdown = next
  countdownHoldTimer = setTimeout(() => {
    countdownHoldTimer = null
    drainCountdownQueue()
  }, PUSH_COUNTDOWN_MIN_HOLD_MS)
}

/**
 * Pushトーストを表示（push スロット共用の汎用入口）
 *
 * crud / move / share / io / OCR 等、Push 完了以外の通知もここを通るため、
 * variant を問わず常に即時表示する（ペーシングによる遅延はかけない）。
 * カウントダウン消化中に割り込んだ場合はキュー・保持タイマーを破棄する
 * （無関係トーストの下に数字が湧き出すのを防ぐ）が、遅延中の Push 完了
 * トースト（pending）は破棄せず、このトーストの2秒消滅時に表示される。
 */
export function showPushToast(message: string, variant: 'success' | 'error' | '' = '') {
  discardCountdownQueue()
  displayPushToast(message, variant)
}

/**
 * Push 完了トーストを表示する（`actions/git.ts` の Push 完了経路専用、#238）。
 *
 * ペーシング対象はこの入口だけ: カウントダウンの消化中（数字を保持中または
 * キューあり）に success で呼ばれた場合は、最後の数字が MIN_HOLD 表示される
 * まで差し替えを遅延する（最悪ケース: キュー4件 + 保持中で +2秒弱の安全側
 * 遅延）。遅延中の完了トーストは drain 完了時、または割り込んだ汎用トースト
 * の2秒消滅時に必ず表示される。error（タイムアウト・失敗）は待たせられない
 * のでキュー・タイマー・pending を破棄して即時表示する。
 */
export function showPushCompletionToast(message: string, variant: 'success' | 'error' = 'success') {
  if (variant === 'success' && isCountdownDraining()) {
    // drain 完了時（drainCountdownQueue）または汎用トーストの2秒消滅時に
    // 表示される。完了トースト同士は後勝ち（最新の Push の結果が残る）
    pendingSuccessToast = { message, variant }
    return
  }
  resetCountdownPacing()
  displayPushToast(message, variant)
}

/** Push トーストを実際に差し替えて2秒の自動消滅タイマーを張る（内部用） */
function displayPushToast(message: string, variant: 'success' | 'error' | '') {
  pushToastState.value = { message, variant }
  _pushToastAction = null
  stickyShown = false
  // 完了/エラートーストへの差し替え時点でカウントダウンは役目を終える
  _pushToastCountdown = null
  const myGeneration = ++toastGeneration
  setTimeout(() => {
    // 自分が書き込んだ世代がまだ最新のときだけ触る。
    // 後から別の表示（同一文言の再表示・sticky・clear 含む）に差し替わっていたら
    // 触らない（後勝ち）。
    if (toastGeneration !== myGeneration) return
    // 遅延中の Push 完了トーストがあれば、消す代わりにそれを表示する
    // （pending の完了トーストは必ず最終的に表示されることの保証）
    const pending = pendingSuccessToast
    if (pending !== null) {
      pendingSuccessToast = null
      displayPushToast(pending.message, pending.variant)
      return
    }
    pushToastState.value = { message: '', variant: '' }
    // トーストを空にするならカウントダウンも残さない（不変条件を局所で保証）
    _pushToastCountdown = null
  }, 2000)
}

/**
 * Push の sticky トーストを表示する（自動消滅しない）。
 * isPushingBackground の間だけ出し、完了トースト（showPushCompletionToast）や
 * 他操作のトースト（showPushToast）、clearPushToast で差し替わる（後勝ち）。
 */
export function showStickyPushToast(message: string, options?: { continuing?: boolean }) {
  pushToastState.value = { message, variant: '' }
  _pushToastAction = null
  stickyShown = true
  if (options?.continuing) {
    // #433: 1 回の操作の続き（同時 Push で負けた再実行）。表示中のカウントダウンとペーシングはそのまま残す
    // （数字を 5 に戻さない。#238 の「リトライで内部の段階が巻き戻っても数字は増やさない」）。
    // 世代だけ進め、先行の自動消滅タイマーがこの表示を消さないようにする
    toastGeneration++
    return
  }
  // 新しい Push の開始（トースト再表示）なので、カウントダウンとペーシング
  // （キュー・保持タイマー・遅延中の成功トースト）を全リセットする。
  // 単調減少ガードのリセットが許されるのはこのタイミングだけ（#238）
  resetCountdownPacing()
  _pushToastCountdown = null
  // 世代を進め、先行 displayPushToast の自動消滅タイマーがこの sticky 表示を
  // 消せないようにする（後勝ち）
  toastGeneration++
}

/**
 * Push トーストのカウントダウン（残りステージ数）を更新する（#238）。
 *
 * 単調減少ガードはキュー投入時に「表示中の値とキュー末尾のうち最小」に対して
 * 適用する: 増加値・重複値は捨てる。リトライ・救済経路で内部的にステージが
 * 巻き戻っても数字は増えない。通過した値は即時反映ではなくペーシングキューに
 * 積まれ、各数字が最低 MIN_HOLD 表示されてから順に出る。
 */
export function setPushToastCountdown(remainingStages: number) {
  const floor =
    countdownQueue.length > 0 ? countdownQueue[countdownQueue.length - 1] : _pushToastCountdown
  if (clampMonotonicCountdown(floor, remainingStages) === floor) return
  countdownQueue.push(remainingStages)
  drainCountdownQueue()
}

/**
 * Pushトーストを即座に消す
 */
export function clearPushToast() {
  pushToastState.value = { message: '', variant: '' }
  _pushToastAction = null
  stickyShown = false
  resetCountdownPacing()
  _pushToastCountdown = null
  // 世代を進め、先行 displayPushToast の自動消滅タイマーがこの clear を
  // 上書きして pending の完了トーストを再表示させないようにする
  toastGeneration++
}

/**
 * 表示中のものが Push の sticky トーストのときだけ消す（#433）。
 * 1 回の操作の続き（同時 Push で負けた再実行）が、送信まで進まずに終わったときの片付け。
 * その間に出た別のトースト（エラーの完了トースト・他操作の通知）は消さない
 */
export function clearPushToastIfSticky() {
  if (stickyShown) clearPushToast()
}
