/**
 * 通知（トースト・ダイアログ）の記録と、ダイアログの選択の台本（#374）
 *
 * 偽リモートのシナリオは実物のストア・実物の `resolveConflict` を通すので、画面に出るはずの
 * トーストとダイアログは `../ui` を差し替えて受ける。端末（モジュールの読み込み）ごとに
 * モジュールが作り直されても記録が 1 か所に集まるよう、状態は `globalThis` に置く。
 *
 * 文言は翻訳しない。`../i18n` の `_` を「キーをそのまま返す」ものに差し替えるので、記録されるのは
 * i18n キー（と差し込み値）。文言の直しでゴールデンが動かない。
 */

export type UiEvent =
  | { kind: 'toast'; fn: string; message: string; variant?: string }
  | {
      kind: 'dialog'
      fn: 'choiceAsync'
      message: string
      options: string[]
      chose: string | null
      /** 詳細欄（競合の対象・種類・行）。`recordDetails()` を呼んだシナリオだけに入る */
      detail?: string
    }
  | { kind: 'dialog'; fn: 'confirmAsync'; message: string; chose: boolean }

/** ダイアログの答え。関数なら、ダイアログが開いた瞬間に呼ぶ（その時点の状態を調べられる） */
export type ChoiceAnswer = string | null | (() => string | null | Promise<string | null>)

interface Shared {
  events: UiEvent[]
  /** 次に出るダイアログの答え（先頭から使う）。choice は選択肢の value、null はモーダル外クリック */
  choices: ChoiceAnswer[]
  confirms: boolean[]
  /** 詳細欄も記録するか（既存のゴールデンの形を変えないよう、シナリオが選ぶ） */
  details: boolean
  /** 出たダイアログの選択肢（`drain` で消えない。シナリオの `expect` 用） */
  shown: string[][]
  /**
   * Push のトーストの操作の並び（#433）。ゴールデンの `ui` には入れない（既存のゴールデンを変えない）。
   * `sticky` / `clear` / `countdown:N` / `complete:variant` / `toast:variant`
   */
  pushTrace: string[]
}

const KEY = '__agasteerFakeRemoteUi__'

function shared(): Shared {
  const g = globalThis as unknown as Record<string, Shared | undefined>
  return (g[KEY] ??= {
    events: [],
    choices: [],
    confirms: [],
    details: false,
    shown: [],
    pushTrace: [],
  })
}

export const uiRecorder = {
  /** 記録を空にする（台本も） */
  reset(): void {
    const s = shared()
    s.events.length = 0
    s.choices.length = 0
    s.confirms.length = 0
    s.details = false
    s.shown.length = 0
    s.pushTrace.length = 0
  },
  /** Push のトーストの操作の並び（#433。`reset` まで消えない） */
  pushTrace(): string[] {
    return [...shared().pushTrace]
  },
  /** Push のトーストの操作の並びだけを空にする */
  resetPushTrace(): void {
    shared().pushTrace.length = 0
  },
  /** これまでに出た選択肢ダイアログの選択肢（値）。`drain`・`rec.mark` で消えない */
  shownDialogs(): string[][] {
    return shared().shown.map((o) => [...o])
  },
  /** 以後のダイアログの詳細欄（競合の種類・対象・行の一覧）も記録する（`reset` まで） */
  recordDetails(): void {
    shared().details = true
  },
  /** 次のダイアログの答えを積む */
  answerChoice(...values: ChoiceAnswer[]): void {
    shared().choices.push(...values)
  },
  answerConfirm(...values: boolean[]): void {
    shared().confirms.push(...values)
  },
  /** これまでの記録を取り出して空にする */
  drain(): UiEvent[] {
    const s = shared()
    return s.events.splice(0)
  },
  /** 取り出さずに数える（アサーション用） */
  peek(): readonly UiEvent[] {
    return shared().events
  },
  /** 答えが残っていないか（台本の過不足の検出） */
  pending(): { choices: number; confirms: number } {
    const s = shared()
    return { choices: s.choices.length, confirms: s.confirms.length }
  },
}

/** `vi.mock('.../ui')` のファクトリが返す差し替え分 */
export function uiOverrides(): Record<string, unknown> {
  const toast = (fn: string, trace?: string) => (message: string, variant?: string) => {
    shared().events.push({ kind: 'toast', fn, message, ...(variant ? { variant } : {}) })
    if (trace) shared().pushTrace.push(variant ? `${trace}:${variant}` : trace)
  }
  return {
    showPullToast: toast('showPullToast'),
    showPushToast: toast('showPushToast', 'toast'),
    showPushCompletionToast: toast('showPushCompletionToast', 'complete'),
    // 続き（#433 の continuing）は、ゴールデンの ui には従来の形で残し、並びだけ別の印にする
    showStickyPushToast: (message: string, options?: { continuing?: boolean }) => {
      shared().events.push({ kind: 'toast', fn: 'showStickyPushToast', message })
      shared().pushTrace.push(options?.continuing ? 'sticky:continuing' : 'sticky')
    },
    clearPushToast: () => {
      shared().pushTrace.push('clear')
    },
    clearPushToastIfSticky: () => {
      shared().pushTrace.push('clear-if-sticky')
    },
    setPushToastCountdown: (n: number) => {
      shared().pushTrace.push(`countdown:${n}`)
    },
    choiceAsync: async (
      message: string,
      options: { value: string }[],
      _position?: string,
      detail?: string | { text: string; accent?: boolean }[]
    ) => {
      const s = shared()
      if (s.choices.length === 0) {
        throw new Error(`[ui-recorder] unexpected choice dialog (no scripted answer): ${message}`)
      }
      const answer = s.choices.shift() as ChoiceAnswer
      const chose = typeof answer === 'function' ? await answer() : answer
      s.shown.push(options.map((o) => o.value))
      // #443: 構造化形式（行配列）の詳細欄は、ゴールデンでは従来どおり
      // 行テキストを改行でつないだ文字列として記録する（色付けは記録対象外）
      const detailText = Array.isArray(detail) ? detail.map((line) => line.text).join('\n') : detail
      s.events.push({
        kind: 'dialog',
        fn: 'choiceAsync',
        message,
        options: options.map((o) => o.value),
        chose,
        ...(s.details && detailText !== undefined ? { detail: detailText } : {}),
      })
      return chose
    },
    confirmAsync: async (message: string) => {
      const s = shared()
      if (s.confirms.length === 0) {
        throw new Error(`[ui-recorder] unexpected confirm dialog (no scripted answer): ${message}`)
      }
      const chose = s.confirms.shift() as boolean
      s.events.push({ kind: 'dialog', fn: 'confirmAsync', message, chose })
      return chose
    },
  }
}

/** `_`（svelte-i18n）の代わり。キーをそのまま返す（差し込み値があれば JSON で添える） */
export function keyEchoI18n() {
  const format = (key: string, options?: { values?: Record<string, unknown> }) =>
    options?.values ? `${key} ${JSON.stringify(options.values)}` : key
  return {
    subscribe(run: (f: typeof format) => void) {
      run(format)
      return () => {}
    },
  }
}
