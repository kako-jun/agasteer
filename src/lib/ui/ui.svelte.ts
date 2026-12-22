import { tick } from 'svelte'

/**
 * トースト通知の状態
 */
export interface ToastState {
  message: string
  variant: 'success' | 'error' | ''
}

/** Pull のトースト。成功したが気づいてほしいこと（#394）を知らせる 'warning' がある */
export interface PullToastState {
  message: string
  variant: ToastState['variant'] | 'warning'
}

/**
 * モーダルの位置
 */
export type ModalPosition = 'center' | 'bottom-left' | 'bottom-right'

/**
 * 選択肢ダイアログのオプション
 */
export interface ChoiceOption {
  label: string
  value: string
  variant?: 'primary' | 'secondary' | 'cancel'
  icon?: string
}

/**
 * モーダル詳細欄の1行（#443）
 *
 * `accent: true` の行はテーマのアクセントカラーで表示する。本文そのものではなく
 * 引用プレビューである行（競合ダイアログのリモート／ローカル抜粋など）を、
 * ダイアログ側の説明行と見た目で区別するための指定。
 */
export interface ModalDetailLine {
  text: string
  accent?: boolean
}

/**
 * モーダル詳細欄の内容。従来のプレーンな文字列か、行ごとに色付けできる構造化形式（#443）。
 * どちらもテキストとして描画する（HTML にしない）ので、ノート本文などを含めてよい。
 */
export type ModalDetail = string | ModalDetailLine[]

/**
 * モーダルの状態
 */
export interface ModalState {
  show: boolean
  message: string
  type: 'confirm' | 'alert' | 'prompt' | 'choice'
  callback: (() => void) | null
  cancelCallback?: (() => void) | null
  promptCallback?: ((value: string) => void) | null
  choiceCallback?: ((value: string) => void) | null
  choiceOptions?: ChoiceOption[]
  /**
   * 本文の下にスクロール枠で出す補足（choice のみ。#321 の競合内容など）。
   * プレーンな文字列か、行ごとの構造化形式（#443）で渡す。
   */
  detail?: ModalDetail
  placeholder?: string
  position: ModalPosition
}

/**
 * Push トーストのペーシング状態機械（#226 で push-toast.svelte.ts へ純移動）。
 * 公開 API を不変に保つため同名で re-export する。
 */
export {
  pushToastState,
  pushToastCountdown,
  pushToastAction,
  setPushToastAction,
  type PushToastAction,
  PUSH_COUNTDOWN_MIN_HOLD_MS,
  showPushToast,
  showPushCompletionToast,
  showStickyPushToast,
  setPushToastCountdown,
  clearPushToast,
  clearPushToastIfSticky,
} from './push-toast.svelte'

/**
 * Pullトーストの状態
 */
let _pullToastState = $state<PullToastState>({
  message: '',
  variant: '',
})
export const pullToastState = {
  get value() {
    return _pullToastState
  },
  set value(v: PullToastState) {
    _pullToastState = v
  },
}

/**
 * モーダルの状態
 */
let _modalState = $state<ModalState>({
  show: false,
  message: '',
  type: 'confirm',
  callback: null,
  position: 'center',
})
export const modalState = {
  get value() {
    return _modalState
  },
  set value(v: ModalState) {
    _modalState = v
  },
}

/** Pullトーストの自動消滅タイマー。前回分を解除して後勝ちにするため保持する（#302） */
let pullToastTimer: ReturnType<typeof setTimeout> | null = null

/**
 * Pullトーストを表示
 */
export function showPullToast(
  message: string,
  variant: PullToastState['variant'] = '',
  durationMs = 2000
) {
  if (pullToastTimer !== null) {
    clearTimeout(pullToastTimer)
  }
  pullToastState.value = { message, variant }
  pullToastTimer = setTimeout(() => {
    pullToastTimer = null
    pullToastState.value = { message: '', variant: '' }
  }, durationMs)
}

/**
 * 確認ダイアログを表示
 */
export function showConfirm(
  message: string,
  onConfirm: () => void,
  positionOrOnCancel: ModalPosition | (() => void) = 'center',
  position: ModalPosition = 'center'
) {
  // 第3引数がModalPositionか関数かで分岐
  const onCancel = typeof positionOrOnCancel === 'function' ? positionOrOnCancel : undefined
  const actualPosition = typeof positionOrOnCancel === 'string' ? positionOrOnCancel : position

  modalState.value = {
    show: true,
    message,
    type: 'confirm',
    callback: onConfirm,
    cancelCallback: onCancel,
    position: actualPosition,
  }
}

/**
 * 確認ダイアログを表示（Promise版）
 * @returns true: 確認, false: キャンセル
 */
export function confirmAsync(
  message: string,
  position: ModalPosition = 'center'
): Promise<boolean> {
  return new Promise((resolve) => {
    modalState.value = {
      show: true,
      message,
      type: 'confirm',
      callback: () => resolve(true),
      cancelCallback: () => resolve(false),
      position,
    }
  })
}

/**
 * アラートダイアログを表示
 * @param onClose 閉じた時に実行するコールバック（オプション）
 */
export function showAlert(
  message: string,
  position: ModalPosition = 'center',
  onClose?: () => void
) {
  modalState.value = {
    show: true,
    message,
    type: 'alert',
    callback: onClose || null,
    position,
  }
}

/**
 * アラートダイアログを表示（Promise版）
 * モーダルが閉じられるまで待機
 */
export async function alertAsync(
  message: string,
  position: ModalPosition = 'center'
): Promise<void> {
  // 一度必ずモーダルを閉じる
  modalState.value = {
    show: false,
    message: '',
    type: 'alert',
    callback: null,
    position: 'center',
  }

  // DOM更新を待つ
  await tick()

  return new Promise((resolve) => {
    modalState.value = {
      show: true,
      message,
      type: 'alert',
      callback: () => resolve(),
      position,
    }
  })
}

/**
 * 入力ダイアログを表示
 */
export function showPrompt(
  message: string,
  onSubmit: (value: string) => void,
  placeholder: string = '',
  position: ModalPosition = 'center'
) {
  modalState.value = {
    show: true,
    message,
    type: 'prompt',
    callback: null,
    promptCallback: onSubmit,
    placeholder,
    position,
  }
}

/**
 * 入力ダイアログを表示（Promise版）
 * @returns 入力された値、キャンセル時はnull
 */
export function promptAsync(
  message: string,
  placeholder: string = '',
  position: ModalPosition = 'center'
): Promise<string | null> {
  return new Promise((resolve) => {
    modalState.value = {
      show: true,
      message,
      type: 'prompt',
      callback: null,
      promptCallback: (value) => resolve(value),
      cancelCallback: () => resolve(null),
      placeholder,
      position,
    }
  })
}

/**
 * 選択肢ダイアログを表示（Promise版）
 * @returns 選択された値、背景クリックなどで閉じた場合はnull
 */
export function choiceAsync(
  message: string,
  options: ChoiceOption[],
  position: ModalPosition = 'center',
  detail?: ModalDetail
): Promise<string | null> {
  return new Promise((resolve) => {
    modalState.value = {
      show: true,
      message,
      type: 'choice',
      callback: null,
      choiceCallback: (value) => resolve(value),
      cancelCallback: () => resolve(null),
      choiceOptions: options,
      detail,
      position,
    }
  })
}

/**
 * モーダルを閉じる
 */
export function closeModal() {
  modalState.value = {
    show: false,
    message: '',
    type: 'confirm',
    callback: null,
    promptCallback: null,
    choiceCallback: null,
    choiceOptions: undefined,
    detail: undefined,
    placeholder: '',
    position: 'center',
  }
}
