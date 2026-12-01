<script lang="ts">
  import { onMount, onDestroy, untrack } from 'svelte'
  import LeafSpinner from '../icons/LeafSpinner.svelte'

  import type { ThemeType } from '../../lib/types'
  import type { Pane } from '../../lib/navigation'
  import { createDirtyLineExtension } from '../../lib/editor/dirty-lines'
  import { isOfflineLeaf } from '../../lib/utils/offline'
  import { createCursorTrailExtension } from '../../lib/editor/cursor-trail'
  import {
    MOBILE_CURSOR_SCROLL_DELAYS,
    getCursorVisibilityScrollDelta,
    getMobilePointerScrollUntil,
    isMobilePointerScrollActive as isMobilePointerScrollWindowActive,
    shouldSuppressMobileScrollIntoView,
  } from '../../lib/editor/mobile-cursor-scroll'
  import {
    getLastPushedContent,
    dirtyLeafIds,
    registerEditorFlusher,
    registerLeafEditorSync,
    unregisterEditorFlusher,
    unregisterLeafEditorSync,
    focusedPane,
    leftInitialLine,
    rightInitialLine,
    settings,
  } from '../../lib/stores'
  import { clampSelectionRanges } from '../../lib/editor/clamp-selection'
  import {
    attachMediaFiles,
    createMediaDomHandlers,
    type MediaAttachNotice,
  } from '../../lib/editor/media-attach'
  import { insertTextAtCursor, type InsertTextOptions } from '../../lib/editor/insert-text'
  import { showPushToast } from '../../lib/ui/ui.svelte'
  import { get } from 'svelte/store'
  import { _ } from '../../lib/i18n'

  interface Props {
    content: string
    theme: ThemeType
    vimMode?: boolean
    linedMode?: boolean
    cursorTrailEnabled?: boolean
    leafId?: string
    pane: Pane
    initialLine?: number
    onChange: (newContent: string) => void
    onPush?: (() => void) | null
    onClose?: (() => void) | null
    onSwitchPane?: (() => void) | null
    onScroll?: ((scrollTop: number, scrollHeight: number) => void) | null
  }

  let {
    content,
    theme,
    vimMode = false,
    linedMode = true,
    cursorTrailEnabled = true,
    leafId = '',
    pane,
    initialLine = 0,
    onChange,
    onPush = null,
    onClose = null,
    onSwitchPane = null,
    onScroll = null,
  }: Props = $props()

  let editorContainer: HTMLDivElement = $state(undefined as unknown as HTMLDivElement)
  let editorView: any = null
  let currentExtensions: any[] = []
  let isScrollingSynced = false // スクロール同期中フラグ（無限ループ防止）
  let isLoading = $state(true) // CodeMirrorローディング中フラグ
  let dirtyLineCleanup: (() => void) | null = null // ダーティラインマーカーのクリーンアップ関数
  let updateDirtyLinesFnRef: ((view: any) => void) | null = null // ダーティライン更新関数の参照
  let dirtyLeafIdsUnsubscribe: (() => void) | null = null // dirtyLeafIdsストアのアンサブスクライブ関数
  let cursorTrailCleanup: (() => void) | null = null // カーソルトレイルのクリーンアップ関数
  let isComposing = false // IME変換中は親state更新と装飾更新を遅延する
  let pendingCompositionChange = false
  let pendingVimScrollFrame: number | null = null
  let mobilePointerScrollUntil = 0
  let pendingMobileScrollTimers: number[] = []
  let pendingMobileScrollFrames: number[] = []
  let isApplyingExternalContent = false
  let pendingExternalContent: string | null = null

  // モバイル判定（タッチデバイスかつ画面幅が小さい）
  function isMobileDevice(): boolean {
    if (typeof window === 'undefined') return false
    const hasTouch = 'ontouchstart' in window || navigator.maxTouchPoints > 0
    const isNarrow = window.innerWidth <= 768
    return hasTouch && isNarrow
  }

  // 動的インポート用の変数
  let EditorState: any
  let EditorView: any
  let EditorSelection: any
  let StateEffect: any
  let StateField: any
  let keymap: any
  let defaultKeymap: any
  let history: any
  // #321: 取り消し履歴を作り直せるように Compartment に入れる
  let Compartment: any
  let historyCompartment: any
  let historyKeymap: any
  let markdown: any
  let basicSetup: any
  let vim: any
  let Vim: any
  let lineNumbers: any
  let highlightActiveLine: any
  let highlightSpecialChars: any
  let dropCursor: any
  let drawSelection: any
  let highlightActiveLineGutter: any
  let rectangularSelection: any
  let crosshairCursor: any
  let GutterMarker: any
  let gutter: any
  let HighlightStyle: any
  let syntaxHighlighting: any
  let tags: any

  // 外部からスクロール位置を設定する関数
  export function scrollTo(scrollTop: number) {
    if (!editorView || isScrollingSynced) return

    isScrollingSynced = true
    const scroller = editorView.scrollDOM
    if (scroller) {
      scroller.scrollTop = scrollTop
    }
    // 次のイベントループでフラグをリセット
    setTimeout(() => {
      isScrollingSynced = false
    }, 0)
  }

  // 外部からエディタにフォーカスを当てる関数
  export function focus() {
    if (editorView) {
      editorView.focus()
    }
  }

  // 外部から指定行にジャンプする関数
  export function scrollToLine(line: number) {
    if (!editorView) return
    try {
      const doc = editorView.state.doc
      const lineCount = doc.lines
      const targetLine = Math.min(Math.max(1, line), lineCount)
      const lineInfo = doc.line(targetLine)
      editorView.dispatch({
        selection: { anchor: lineInfo.from },
        scrollIntoView: true,
      })
      // モバイルではfocusしない（キーボードが出るのを防ぐ）
      if (!isMobileDevice()) {
        editorView.focus()
      }
    } catch {
      // 行が見つからない場合は無視
    }
  }

  // 外部からカーソル位置にテキストを挿入する関数。
  // options.focus: false で挿入後のフォーカス移動を抑制できる（既定は従来どおり移す）
  export function insertAtCursor(text: string, options: InsertTextOptions = {}) {
    if (!editorView) return
    insertTextAtCursor(editorView, text, options)
  }

  // 外部から選択テキストを取得する関数
  export function getSelectedText(): string {
    if (!editorView) return ''
    const state = editorView.state
    const selection = state.selection.main
    if (selection.empty) return ''
    return state.doc.sliceString(selection.from, selection.to)
  }

  // メディア添付フローの進行通知をトーストに変換する（#243）
  function notifyMediaAttach(notice: MediaAttachNotice) {
    const translate = get(_)
    if (notice.kind === 'error') {
      showPushToast(
        translate(`media.errors.${notice.errorKind}`, { values: { name: notice.name } }),
        'error'
      )
      return
    }
    const variant =
      notice.kind === 'uploaded' ? 'success' : notice.kind === 'queuedRetry' ? 'error' : ''
    showPushToast(translate(`media.${notice.kind}`, { values: { name: notice.name } }), variant)
  }

  // 貼り付け・D&D・フッター添付ボタンの共通入口（#243）。
  // dropPos があればそこへカーソルを移し、以降はカーソル位置に挿入する
  // （挿入までの間にカーソルが動いても挿入時点の位置に従う）。
  function handleMediaFiles(files: File[], dropPos: number | null) {
    if (!editorView) return
    if (dropPos !== null) {
      const pos = Math.min(dropPos, editorView.state.doc.length)
      editorView.dispatch({ selection: { anchor: pos } })
    }
    void attachMediaFiles(files, {
      settings: settings.value,
      optimizeImages: settings.value.mediaOptimizeImages ?? true,
      // 挿入は enqueue 直後（最適化の待ちで僅かに遅延しうる）に走るため、フォーカスを奪わない
      // （反対ペイン作業の中断・モバイルのキーボードポップアップを防ぐ、should-3）
      insert: (text) => insertAtCursor(text, { focus: false }),
      notify: notifyMediaAttach,
    })
  }

  // 外部（フッターの添付ボタン）からファイルを添付する関数（#243）
  export function attachFiles(files: File[]) {
    handleMediaFiles(files, null)
  }

  function flushPendingCompositionChange(view = editorView) {
    if (!pendingCompositionChange || !view) return
    pendingCompositionChange = false
    onChange(view.state.doc.toString())
    if (editorView === view && updateDirtyLinesFnRef) {
      updateDirtyLinesFnRef(view)
    }
  }

  function scheduleVimSelectionScroll(view: any) {
    if (!vimMode || isComposing || view.composing) return
    if (pendingVimScrollFrame !== null) {
      cancelAnimationFrame(pendingVimScrollFrame)
    }
    pendingVimScrollFrame = requestAnimationFrame(() => {
      pendingVimScrollFrame = null
      if (!editorView || editorView !== view || isComposing || view.composing) return
      const head = view.state.selection.main.head
      view.dispatch({
        effects: EditorView.scrollIntoView(head, { y: 'nearest' }),
      })
    })
  }

  function clearPendingMobileCursorScroll() {
    for (const timer of pendingMobileScrollTimers) {
      clearTimeout(timer)
    }
    pendingMobileScrollTimers = []
    for (const frame of pendingMobileScrollFrames) {
      cancelAnimationFrame(frame)
    }
    pendingMobileScrollFrames = []
  }

  function markMobilePointerScroll() {
    if (!isMobileDevice()) return
    mobilePointerScrollUntil = getMobilePointerScrollUntil()
  }

  function isMobilePointerScrollActive(): boolean {
    return isMobileDevice() && isMobilePointerScrollWindowActive(mobilePointerScrollUntil)
  }

  function keepMobileCursorVisible(view: any) {
    if (!isMobileDevice() || !view || editorView !== view || isComposing || view.composing) return
    const scroller = view.scrollDOM
    const coords = view.coordsAtPos(view.state.selection.main.head)
    if (!scroller || !coords) return

    const visualViewport = window.visualViewport
    const viewportTop = visualViewport?.offsetTop ?? 0
    const viewportBottom = viewportTop + (visualViewport?.height ?? window.innerHeight)
    const topMargin = 16
    const bottomMargin = 32

    const scrollDelta = getCursorVisibilityScrollDelta(
      { top: coords.top, bottom: coords.bottom },
      { top: viewportTop, bottom: viewportBottom },
      { top: topMargin, bottom: bottomMargin }
    )
    if (scrollDelta !== 0) {
      scroller.scrollTop += scrollDelta
    }
  }

  function scheduleMobileCursorScroll(view: any) {
    if (!isMobileDevice() || !view) return
    clearPendingMobileCursorScroll()

    for (const delay of MOBILE_CURSOR_SCROLL_DELAYS) {
      const timer = window.setTimeout(() => {
        pendingMobileScrollTimers = pendingMobileScrollTimers.filter((id) => id !== timer)
        const frame = requestAnimationFrame(() => {
          pendingMobileScrollFrames = pendingMobileScrollFrames.filter((id) => id !== frame)
          keepMobileCursorVisible(view)
        })
        pendingMobileScrollFrames.push(frame)
      }, delay)
      pendingMobileScrollTimers.push(timer)
    }
  }

  const darkThemes: ThemeType[] = ['greenboard', 'dotsD', 'dotsF']

  // CodeMirrorモジュールを動的ロード
  async function loadCodeMirror() {
    const [
      {
        EditorState: ES,
        Compartment: Comp,
        StateEffect: SE,
        StateField: SF,
        EditorSelection: ESel,
      },
      {
        EditorView: EV,
        keymap: km,
        lineNumbers: ln,
        highlightActiveLine: hal,
        highlightSpecialChars: hsc,
        dropCursor: dc,
        drawSelection: ds,
        highlightActiveLineGutter: halg,
        rectangularSelection: rs,
        crosshairCursor: cc,
        GutterMarker: GM,
        gutter: gt,
      },
      { defaultKeymap: dk, history: h, historyKeymap: hk },
      { markdown: md },
      { basicSetup: bs },
      { vim: v, Vim: V },
      { HighlightStyle: HS, syntaxHighlighting: sh },
    ] = await Promise.all([
      import('@codemirror/state'),
      import('@codemirror/view'),
      import('@codemirror/commands'),
      import('@codemirror/lang-markdown'),
      import('codemirror'),
      import('@replit/codemirror-vim'),
      import('@codemirror/language'),
    ])

    EditorState = ES
    Compartment = Comp
    historyCompartment = new Compartment()
    EditorView = EV
    EditorSelection = ESel
    StateEffect = SE
    StateField = SF
    keymap = km
    defaultKeymap = dk
    history = h
    historyKeymap = hk
    markdown = md
    basicSetup = bs
    vim = v
    Vim = V
    lineNumbers = ln
    highlightActiveLine = hal
    highlightSpecialChars = hsc
    dropCursor = dc
    drawSelection = ds
    highlightActiveLineGutter = halg
    rectangularSelection = rs
    crosshairCursor = cc
    GutterMarker = GM
    gutter = gt
    HighlightStyle = HS
    syntaxHighlighting = sh
    tags = (await import('@lezer/highlight')).tags
    isLoading = false
  }

  // CodeMirrorライトテーマ（テーマのCSS変数に追従）
  function createEditorLightTheme() {
    return EditorView.theme({
      '&': {
        backgroundColor: 'var(--bg)',
        color: 'var(--text)',
        border: 'none',
      },
      '.cm-scroller': {
        fontFamily: 'var(--font-mono)',
      },
      '.cm-content': {
        caretColor: 'var(--accent)',
        color: 'var(--text)',
      },
      '.cm-cursor, .cm-dropCursor': {
        borderLeftColor: 'var(--accent)',
      },
      '.cm-fat-cursor, &:not(.cm-focused) .cm-fat-cursor': {
        background: 'var(--accent) !important',
        outline: 'none !important',
      },
      '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': {
        backgroundColor: 'var(--selection) !important',
        color: 'var(--text)',
        mixBlendMode: 'normal',
        opacity: 1,
      },
      '.cm-activeLine': {
        backgroundColor: 'color-mix(in srgb, var(--surface-1) 35%, transparent 65%)',
      },
      '.cm-gutters': {
        backgroundColor: 'var(--bg)',
        color: 'var(--text-muted)',
        border: 'none',
        padding: '0 8px 0 0',
      },
      '.cm-gutterElement': {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'flex-end',
        lineHeight: '1.6',
        padding: '0',
      },
      '.cm-foldGutter .cm-gutterElement': {
        justifyContent: 'center',
        color: 'var(--text-muted)',
      },
      '.cm-activeLineGutter': {
        backgroundColor: 'color-mix(in srgb, var(--surface-1) 35%, transparent 65%)',
      },
    })
  }

  // CodeMirrorダークテーマ（テーマのCSS変数に追従）
  function createEditorDarkTheme() {
    return EditorView.theme(
      {
        '&': {
          backgroundColor: 'var(--bg)',
          color: 'var(--text)',
          border: 'none',
        },
        '.cm-scroller': {
          fontFamily: 'var(--font-mono)',
        },
        '.cm-content': {
          caretColor: 'var(--accent)',
          color: 'var(--text)',
        },
        '.cm-cursor, .cm-dropCursor': {
          borderLeftColor: 'var(--accent)',
        },
        '.cm-fat-cursor, &:not(.cm-focused) .cm-fat-cursor': {
          background: 'var(--accent) !important',
          outline: 'none !important',
        },
        '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': {
          backgroundColor: 'var(--selection) !important',
          color: 'var(--text)',
          mixBlendMode: 'normal',
          opacity: 1,
        },
        '.cm-activeLine': {
          backgroundColor: 'color-mix(in srgb, var(--surface-1) 35%, transparent 65%)',
        },
        '.cm-gutters': {
          backgroundColor: 'var(--bg)',
          color: 'var(--text-muted)',
          border: 'none',
          padding: '0 8px 0 0',
        },
        '.cm-gutterElement': {
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'flex-end',
          lineHeight: '1.6',
          padding: '0',
        },
        '.cm-foldGutter .cm-gutterElement': {
          justifyContent: 'center',
          color: 'var(--text-muted)',
        },
        '.cm-activeLineGutter': {
          backgroundColor: 'color-mix(in srgb, var(--surface-1) 35%, transparent 65%)',
        },
      },
      { dark: true }
    )
  }

  function createLinedTheme(isDark: boolean) {
    const borderColor = isDark ? 'rgba(255, 255, 255, 0.12)' : 'rgba(0, 0, 0, 0.08)'
    return EditorView.theme(
      {
        '.cm-line': {
          lineHeight: '1.6',
          padding: '6px 0 6px 0',
          borderBottom: `1px solid ${borderColor}`,
        },
        '.cm-gutters': {
          borderRight: `1px solid ${borderColor}`,
        },
        '.cm-gutterElement': {
          padding: '6px 0',
        },
        '.cm-activeLineGutter': {
          backgroundColor: 'color-mix(in srgb, var(--surface-1) 35%, transparent 65%)',
        },
      },
      isDark ? { dark: true } : {}
    )
  }

  function createMarkdownHighlightStyle() {
    if (!HighlightStyle || !syntaxHighlighting || !tags) return null
    return syntaxHighlighting(
      HighlightStyle.define([
        {
          tag: [tags.heading, tags.heading1, tags.heading2, tags.heading3],
          color: 'var(--accent)',
        },
        { tag: [tags.list], color: 'var(--accent)' },
        { tag: [tags.quote], color: 'var(--text-muted)' },
        { tag: [tags.emphasis], color: 'var(--accent)' },
        { tag: [tags.strong], color: 'var(--accent)', fontWeight: '600' },
        { tag: [tags.link, tags.url], color: 'var(--accent)' },
        { tag: [tags.monospace], color: 'var(--text)' },
      ])
    )
  }

  function initializeEditor(initialSelection?: any) {
    if (!editorContainer || editorView || isLoading) return

    const extensions = [
      // basicSetupの代わりに必要な機能だけ追加（drawSelection以外）
      lineNumbers(),
      highlightActiveLineGutter(),
      highlightSpecialChars(),
      drawSelection(),
      dropCursor(),
      rectangularSelection(),
      crosshairCursor(),
      // Android + Gboard環境では、highlightActiveLine() がデコレーション更新時にDOMを変更し、
      // ネイティブの範囲選択が段落境界で強制解除されるバグがある
      ...(/android/i.test(navigator.userAgent) ? [] : [highlightActiveLine()]),
      markdown(),
      historyCompartment.of(history()),
      keymap.of([...defaultKeymap, ...historyKeymap]),
      EditorView.updateListener.of((update) => {
        if (update.docChanged) {
          if (isApplyingExternalContent) {
            // 別ペインからの同期更新。store へは再通知しない。
          } else if (isComposing || update.view.composing) {
            pendingCompositionChange = true
          } else {
            onChange(update.state.doc.toString())
          }
          // ダーティ判定はスナップショット比較で自動検出されるため、ここでは何もしない
        }
        if (update.selectionSet && !update.docChanged) {
          scheduleVimSelectionScroll(update.view)
          if (isMobilePointerScrollActive()) {
            scheduleMobileCursorScroll(update.view)
          }
        }
      }),
      EditorView.domEventHandlers({
        pointerdown: (event: PointerEvent) => {
          focusedPane.value = pane
          if (event.pointerType === 'touch') {
            markMobilePointerScroll()
          }
        },
        touchstart: () => {
          markMobilePointerScroll()
        },
        focus: (_event: FocusEvent, view: any) => {
          focusedPane.value = pane
          if (isMobilePointerScrollActive()) {
            scheduleMobileCursorScroll(view)
          }
        },
        compositionstart: () => {
          isComposing = true
        },
        compositionend: () => {
          isComposing = false
          if (pendingCompositionChange) {
            const view = editorView
            queueMicrotask(() => {
              if (editorView !== view) return
              flushPendingCompositionChange(view)
              if (pendingExternalContent !== null) {
                const deferredContent = pendingExternalContent
                pendingExternalContent = null
                applyExternalContent(deferredContent)
              }
            })
          } else if (pendingExternalContent !== null) {
            const deferredContent = pendingExternalContent
            pendingExternalContent = null
            queueMicrotask(() => {
              if (!editorView) return
              applyExternalContent(deferredContent)
            })
          }
        },
        scroll: (event) => {
          if (isScrollingSynced || !onScroll) return
          const target = event.target as HTMLElement
          if (target) {
            onScroll(target.scrollTop, target.scrollHeight)
          }
        },
      }),
      // メディア添付（貼り付け・D&D）。ファイルを含まないイベントは false を
      // 返し、CodeMirror 既定のテキスト処理に委ねる（#243）
      EditorView.domEventHandlers(createMediaDomHandlers(handleMediaFiles)),
    ]

    // Vimモードが有効な場合は追加
    if (vimMode && vim && Vim) {
      // 拡張を追加してから定義する必要がある
      extensions.push(vim())

      // グローバルなコールバックマップを初期化（window経由で共有）
      if (typeof window !== 'undefined') {
        if (!window.editorCallbacks) {
          window.editorCallbacks = {}
        }
        window.editorCallbacks[pane] = {
          onPush,
          onClose,
          onSwitchPane,
        }
      }

      // エディタ初期化後にVimコマンドを定義（遅延実行）
      // Vimコマンドはグローバルなので、最初の1回だけ定義
      setTimeout(() => {
        if (!Vim) return

        // 初回のみVimコマンドを定義
        if (typeof window !== 'undefined' && !window.vimCommandsInitialized) {
          // 現在フォーカスされているエディタのペインを取得する関数
          const getCurrentPane = () => {
            const activeEditor = document.activeElement?.closest('.cm-editor')
            return activeEditor?.getAttribute('data-pane') || null
          }

          // :w コマンド - 実行時にpaneを判定
          Vim.defineEx('write', 'w', function () {
            const paneId = getCurrentPane()
            const callbacks = paneId ? window.editorCallbacks?.[paneId] : null
            if (callbacks?.onPush) {
              callbacks.onPush()
            }
          })

          // :wq コマンド - 保存後に閉じる
          Vim.defineEx('wq', 'wq', function () {
            const paneId = getCurrentPane()
            const callbacks = paneId ? window.editorCallbacks?.[paneId] : null
            if (callbacks?.onPush) {
              callbacks.onPush()
            }
            if (callbacks?.onClose) {
              setTimeout(() => {
                callbacks.onClose()
              }, 100)
            }
          })

          // :q コマンド - 閉じる
          Vim.defineEx('quit', 'q', function () {
            const paneId = getCurrentPane()
            const callbacks = paneId ? window.editorCallbacks?.[paneId] : null
            if (callbacks?.onClose) {
              callbacks.onClose()
            }
          })

          // スペースキーでペイン切り替え
          Vim.defineAction('switchPane', function () {
            const paneId = getCurrentPane()
            const callbacks = paneId ? window.editorCallbacks?.[paneId] : null
            if (callbacks?.onSwitchPane) {
              callbacks.onSwitchPane()
            }
          })
          Vim.mapCommand('<Space>', 'action', 'switchPane', {}, { context: 'normal' })

          window.vimCommandsInitialized = true
        }
      }, 100)
    }

    // ダーク系テーマの場合はエディタの配色も揃える
    if (darkThemes.includes(theme)) {
      extensions.push(createEditorDarkTheme())
      if (linedMode) {
        extensions.push(createLinedTheme(true))
      }
    } else {
      extensions.push(createEditorLightTheme())
      if (linedMode) {
        extensions.push(createLinedTheme(false))
      }
    }

    const mdHighlight = createMarkdownHighlightStyle()
    if (mdHighlight) {
      extensions.push(mdHighlight)
    }

    // ダーティラインマーカー。オフラインリーフは Push 対象外で比較基準がないため付けない（#324）
    let updateDirtyLinesFn: ((view: any) => void) | null = null
    if (leafId && !isOfflineLeaf(leafId) && StateEffect && StateField && GutterMarker && gutter) {
      // 基準コンテンツを動的に取得する関数（Push後の更新を反映）
      const getBaseContent = () => getLastPushedContent(leafId)

      const { extension, updateDirtyLines, cleanup } = createDirtyLineExtension(
        { StateEffect, StateField, GutterMarker, gutter, EditorView },
        getBaseContent
      )
      extensions.push(extension)
      updateDirtyLinesFn = updateDirtyLines
      updateDirtyLinesFnRef = updateDirtyLines // 参照を保持
      dirtyLineCleanup = cleanup

      // dirtyLeafIds 変更時に再計算（Push 完了で getBaseContent() が新スナップショットを返すようになるタイミングで LCS を再計算してマーカーを更新するため）
      if (dirtyLeafIdsUnsubscribe) {
        dirtyLeafIdsUnsubscribe()
      }
      dirtyLeafIdsUnsubscribe = $effect.root(() => {
        $effect(() => {
          // dirtyLeafIds.valueへのアクセスでリアクティブ追跡
          dirtyLeafIds.value
          // editorViewが存在する場合のみダーティ行を更新
          if (editorView && updateDirtyLinesFnRef) {
            updateDirtyLinesFnRef(editorView)
          }
        })
      })
    }

    // カーソルトレイル（設定が有効な場合）
    if (cursorTrailEnabled) {
      const { extension: trailExt, cleanup: trailClean } = createCursorTrailExtension({
        EditorView,
      })
      extensions.push(trailExt)
      cursorTrailCleanup = trailClean
    }

    currentExtensions = extensions

    // #176: 再初期化のとき、新 EditorState の selection が暗黙的に (0,0) に
    //  なるのを避けるため、可能なら呼び出し元から受け取った初期 selection を
    //  doc 長にクランプして渡す。これで初期化後に追加の dispatch を発行せずに
    //  カーソル位置を復元でき、vim 拡張の update が余計に走らない（#183）。
    let resolvedSelection: any = undefined
    if (initialSelection && EditorSelection) {
      const clamped = clampSelectionRanges(initialSelection.ranges ?? [], content.length)
      if (clamped.length > 0) {
        resolvedSelection = EditorSelection.create(
          clamped.map((r) => EditorSelection.range(r.anchor, r.head)),
          initialSelection.mainIndex ?? 0
        )
      }
    }
    const startState = EditorState.create({
      doc: content,
      ...(resolvedSelection ? { selection: resolvedSelection } : {}),
      extensions: currentExtensions,
    })

    const editorConfig: any = {
      state: startState,
      parent: editorContainer,
    }

    // モバイルではタップ時の自動スクロールを無効化
    if (isMobileDevice()) {
      editorConfig.dispatchTransactions = (trs: any[], view: any) => {
        // タップ直後のCodeMirror自動スクロールだけ抑制し、キーボード表示後に手動補正する
        const filteredTrs = trs.map((tr) => {
          if (
            shouldSuppressMobileScrollIntoView({
              isMobile: true,
              scrollIntoView: tr.scrollIntoView,
              pointerScrollUntil: mobilePointerScrollUntil,
            })
          ) {
            return view.state.update({
              ...tr,
              scrollIntoView: false,
            })
          }
          return tr
        })
        view.update(filteredTrs)
      }
    }

    editorView = new EditorView(editorConfig)

    // DOM要素にペイン情報をマーク（Vimコマンドで参照するため）
    editorView.dom.dataset.pane = pane

    // 初回のダーティライン更新
    if (updateDirtyLinesFn && editorView) {
      updateDirtyLinesFn(editorView)
    }

    // モバイルではautofocusを無効（キーボードが自動で出ないように）
    if (!isMobileDevice()) {
      editorView.focus()
    }
  }

  /** 履歴の状態は、構成から一度外して入れ直すと空になる */
  function clearHistory() {
    if (!editorView) return
    editorView.dispatch({ effects: historyCompartment.reconfigure([]) })
    editorView.dispatch({ effects: historyCompartment.reconfigure(history()) })
  }

  function updateEditorContent(newContent: string) {
    if (!editorView) return

    const currentContent = editorView.state.doc.toString()
    if (currentContent === newContent) return

    // #170: full replace 時に selection を渡さないと CodeMirror が
    // カーソルを doc 先頭にリセットする。非Vim モードで自分の入力が
    // 親→子で echo され updateEditorContent に到達したケースで、
    // 1文字打つたびにカーソルが (0,0) へ飛ぶ問題を防ぐため、
    // 既存の全 selection range を新しい doc 長にクランプして保持する
    // （マルチカーソルや Vim ビジュアル選択も含む）。
    const prevSelection = editorView.state.selection
    const clamped = clampSelectionRanges(prevSelection.ranges, newContent.length)
    const nextSelection =
      clamped.length > 0
        ? EditorSelection.create(
            clamped.map((r) => EditorSelection.range(r.anchor, r.head)),
            prevSelection.mainIndex
          )
        : EditorSelection.single(0)

    // スクロール位置を保持するため、setState()ではなくdispatch()で差分更新する
    // setState()はエディタ状態全体を置き換えるため、スクロール位置がリセットされてしまう
    editorView.dispatch({
      changes: {
        from: 0,
        to: currentContent.length,
        insert: newContent,
      },
      selection: nextSelection,
    })
    // 注意: isDirtyはリセットしない（Push成功時のみリセットされる）
  }

  // undoable=false は自動マージの反映（#321）。反映後に取り消し履歴を作り直す。差し替えを履歴に
  // 入れないだけだと、取り消しでマージ前に戻れなくなる代わりに、それより前の履歴が全置換を
  // 通して写像され、取り消し・やり直しで別の位置に文字が混ざる。
  // IME 変換中の保留（下の pendingExternalContent）には引き継がない: 本文が変わるリーフを
  // 変換中の場合、マージは反映されない
  function applyExternalContent(newContent: string, options: { undoable?: boolean } = {}) {
    if (!editorView) return
    if (editorView.state.doc.toString() === newContent) return
    if (isComposing || editorView.composing || pendingCompositionChange) {
      pendingExternalContent = newContent
      return
    }
    isApplyingExternalContent = true
    try {
      updateEditorContent(newContent)
      if (options.undoable === false) clearHistory()
    } finally {
      isApplyingExternalContent = false
    }
  }

  // テーマ・Vimモード・罫線モード・カーソルトレイル変更時にエディタを再初期化
  $effect(() => {
    // 各 prop を読み取ることでリアクティブ追跡に登録する
    const _deps = [theme, vimMode, linedMode, cursorTrailEnabled]
    if (!editorView || _deps.length === 0) return
    // #183/#187: destroy + initializeEditor は untrack で囲み、initializeEditor 内部の
    // reactive 読み取り（content / leafId / dirtyLeafIds.value 等）が暗黙にこの effect の
    // dep に追加されるのを防ぐ。これがないと 1 文字打つたびに content が bump して reinit が
    // 走り、vim 拡張の insert state が消える。
    //
    // #187 で leftLeaf/leaves[i] を field mutation 化したことで leafId の無駄 bump は止まった
    // が、content は新しい EditorState を seed するために initializeEditor 内で読む必要があり、
    // 同時に keystroke 毎の bump は legitimate（外部から content prop が変わったときに
    // updateEditorContent で反映するための signal）。よって untrack は構造上必須であり、
    // 撤去できない。
    untrack(() => {
      if (!editorView) return
      flushPendingCompositionChange(editorView)
      isComposing = false
      // dirtyLeafIdsストアの購読解除
      if (dirtyLeafIdsUnsubscribe) {
        dirtyLeafIdsUnsubscribe()
        dirtyLeafIdsUnsubscribe = null
      }
      // ダーティラインマーカーのクリーンアップ
      if (dirtyLineCleanup) {
        dirtyLineCleanup()
        dirtyLineCleanup = null
      }
      // カーソルトレイルのクリーンアップ
      if (cursorTrailCleanup) {
        cursorTrailCleanup()
        cursorTrailCleanup = null
      }
      if (pendingVimScrollFrame !== null) {
        cancelAnimationFrame(pendingVimScrollFrame)
        pendingVimScrollFrame = null
      }
      clearPendingMobileCursorScroll()
      // #176/#183: 再初期化前に selection を退避し、新しい view を作るときの
      // EditorState.create に「直接渡す」ことで復元する。
      // 旧実装は initializeEditor 後に追加の dispatch を発行していたが、
      // その dispatch が vim 拡張の update に経由されると、ある条件下で insert
      // モードが解除される現象が観測された（#183）。dispatch を発行せず、
      // 初期 state に selection を埋め込めば余計な transaction が走らない。
      const prevSelection = editorView.state.selection
      editorView.destroy()
      editorView = null
      initializeEditor(prevSelection)
    })
  })

  // contentが外部から変更された時にエディタを更新
  $effect(() => {
    if (editorView && content !== undefined) {
      if (isComposing || editorView.composing || pendingCompositionChange) return
      updateEditorContent(content)
    }
  })

  // #186: push 直前に全エディタの IME composition を flush するためのレジストリ登録用。
  // unregister 時に「自分が登録した関数」と一致確認するため、関数参照を保持しておく。
  const flushForRegistry = () => flushPendingCompositionChange(editorView)
  const leafSyncHandle = {
    applyExternalContent,
    isComposing: () => isComposing || !!editorView?.composing || pendingCompositionChange,
  }

  onMount(async () => {
    await loadCodeMirror()
    initializeEditor()
    registerEditorFlusher(pane, flushForRegistry)
    if (leafId) {
      registerLeafEditorSync(leafId, pane, leafSyncHandle)
    }
    // 検索結果クリック時など、マウント直後に特定行へジャンプする場合。
    // 使用後はストアをリセットして、後続の再マウント時に誤ジャンプしないようにする。
    if (initialLine > 0) {
      scrollToLine(initialLine)
      if (pane === 'left') {
        leftInitialLine.value = 0
      } else {
        rightInitialLine.value = 0
      }
    }
  })

  onDestroy(() => {
    unregisterEditorFlusher(pane, flushForRegistry)
    if (leafId) {
      unregisterLeafEditorSync(leafId, pane, leafSyncHandle)
    }
    pendingExternalContent = null
    flushPendingCompositionChange(editorView)
    isComposing = false
    // dirtyLeafIdsストアの購読解除
    if (dirtyLeafIdsUnsubscribe) {
      dirtyLeafIdsUnsubscribe()
      dirtyLeafIdsUnsubscribe = null
    }
    // ダーティラインマーカーのクリーンアップ（デバウンスタイマー解除）
    if (dirtyLineCleanup) {
      dirtyLineCleanup()
      dirtyLineCleanup = null
    }
    // カーソルトレイルのクリーンアップ
    if (cursorTrailCleanup) {
      cursorTrailCleanup()
      cursorTrailCleanup = null
    }
    if (pendingVimScrollFrame !== null) {
      cancelAnimationFrame(pendingVimScrollFrame)
      pendingVimScrollFrame = null
    }
    clearPendingMobileCursorScroll()
    if (editorView) {
      const view = editorView
      editorView = null
      view.destroy()
    }
    // Vimコールバックのクリーンアップ
    if (window.editorCallbacks) {
      delete window.editorCallbacks[pane]
    }
  })
</script>

{#if isLoading}
  <div class="loading-container">
    <LeafSpinner size={28} />
  </div>
{:else}
  <div bind:this={editorContainer} class="editor-container"></div>
{/if}

<style>
  .loading-container {
    height: 100%;
    display: flex;
    justify-content: center;
    align-items: center;
    background-color: var(--bg);
  }

  .editor-container {
    /* フレックスボックス内でオーバーフローしないように */
    flex: 1;
    min-height: 0;
    height: 100%;
    overflow: hidden;
    margin: 0;
    padding: 0;
  }

  :global(.cm-editor) {
    height: 100%;
    border: none !important;
    outline: none !important;
    margin: 0 !important;
    padding: 0 !important;
  }

  :global(.cm-scroller) {
    overflow: auto;
    font-size: 14px;
    line-height: 1.6;
    margin: 0 !important;
    padding: 0 !important;
  }

  :global(.cm-content) {
    padding: 0.5rem !important;
  }

  /* Vimコマンドラインのスタイル */
  :global(.cm-vim-panel) {
    padding: 0.5rem 0.5rem 0.4rem 0.5rem;
    background-color: var(--surface-1);
    color: var(--text);
    font-family: 'Courier New', monospace !important;
    font-size: 14px !important;
    line-height: 1 !important;
    border-top: 1px solid var(--border);
  }

  :global(.cm-vim-panel input) {
    background: transparent !important;
    border: none !important;
    outline: none !important;
    color: var(--text) !important;
    font-family: 'Courier New', monospace !important;
    font-size: 14px !important;
    line-height: 1 !important;
    padding: 0 !important;
    margin: 1px 0 0 0.25rem !important;
  }
</style>
