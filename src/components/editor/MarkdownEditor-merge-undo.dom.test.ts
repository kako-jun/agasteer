// @vitest-environment jsdom
/**
 * #321: 聞かずに反映した自動マージは、エディタの取り消し（Ctrl+Z）の対象にしない。
 *
 * 取り消せると本文がマージ前に戻り、基準はリモートに進んでいるので、次の Push は競合にならず
 * リモート側の変更が確認なしで消える。CodeMirror は実物をマウントし、ストアは差し替える。
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

// vitest は svelte を server 条件で解決するため、クライアント実装を差し込む。
vi.mock('svelte', async () => await import('../../../node_modules/svelte/src/index-client.js'))
const { mount, unmount, flushSync } = await import('svelte')

type SyncHandle = {
  applyExternalContent: (content: string, options?: { undoable?: boolean }) => void
}
const registry = vi.hoisted(() => ({ handle: null as unknown }))

vi.mock('../../lib/stores', () => ({
  getLastPushedContent: () => null,
  dirtyLeafIds: { value: new Set<string>(), subscribe: () => () => {} },
  registerEditorFlusher: vi.fn(),
  registerLeafEditorSync: (_id: string, _pane: string, handle: unknown) => {
    registry.handle = handle
  },
  unregisterEditorFlusher: vi.fn(),
  unregisterLeafEditorSync: vi.fn(),
  focusedPane: { value: 'left' },
  leftInitialLine: { value: 0 },
  rightInitialLine: { value: 0 },
  settings: { value: {} },
}))
vi.mock('../../lib/editor/media-attach', () => ({
  attachMediaFiles: vi.fn(),
  createMediaDomHandlers: () => ({}),
}))
vi.mock('../../lib/ui/ui.svelte', () => ({ showPushToast: vi.fn() }))
vi.mock('../../lib/i18n', () => ({
  _: {
    subscribe(run: (t: (key: string) => string) => void) {
      run((key) => key)
      return () => {}
    },
  },
}))

// jsdom はレイアウトを持たず、CodeMirror の計測が使う getClientRects が無い
Range.prototype.getClientRects = () => [] as unknown as DOMRectList

const { default: MarkdownEditor } = await import('./MarkdownEditor.svelte')

// 初回の読み込み時間を各テストの制限時間に含めない
beforeAll(async () => {
  await Promise.all([
    import('@codemirror/state'),
    import('@codemirror/view'),
    import('@codemirror/commands'),
    import('@codemirror/lang-markdown'),
    import('codemirror'),
    import('@replit/codemirror-vim'),
    import('@codemirror/language'),
  ])
}, 60_000)

let mounted: { app: Record<string, any>; target: HTMLElement } | null = null
afterEach(() => {
  if (!mounted) return
  void unmount(mounted.app)
  mounted.target.remove()
  mounted = null
})

async function openEditor(content: string) {
  const target = document.createElement('div')
  document.body.appendChild(target)
  const changes: string[] = []
  const app = mount(MarkdownEditor, {
    target,
    props: {
      content,
      theme: 'yomi',
      leafId: 'a',
      pane: 'left',
      cursorTrailEnabled: false,
      onChange: (c: string) => changes.push(c),
    },
  }) as Record<string, any>
  mounted = { app, target }
  flushSync()
  await vi.waitFor(() => expect(target.querySelector('.cm-content')).not.toBeNull())
  const { EditorView } = await import('@codemirror/view')
  const { undo, redo, isolateHistory } = await import('@codemirror/commands')
  const view = EditorView.findFromDOM(target.querySelector('.cm-editor') as HTMLElement)!
  /** 1回の取り消しで戻る単位の入力 */
  const type = (change: { from: number; to?: number; insert?: string }) =>
    view.dispatch({
      changes: change,
      userEvent: 'input.type',
      annotations: isolateHistory.of('full'),
    })
  return { view, undo: () => undo(view), redo: () => redo(view), type, changes }
}

describe('自動マージの反映と取り消し (#321)', () => {
  it('自分の編集の後にマージを反映しても、取り消しでリモートの行は消えない', async () => {
    const { view, undo } = await openEditor('one\ntwo\nfour')
    view.dispatch({ changes: { from: 3, insert: ' LOCAL' }, userEvent: 'input.type' })
    ;(registry.handle as SyncHandle).applyExternalContent('one LOCAL\ntwo\nfour REMOTE', {
      undoable: false,
    })

    for (let i = 0; i < 3; i++) undo()

    expect(view.state.doc.toString()).toBe('one LOCAL\ntwo\nfour REMOTE')
  })

  // 取り消し履歴に入れないだけだと、それより前の履歴が全置換を通して写像され、
  // 取り消し・やり直しで別の位置に文字が混ざる
  it.each([
    ['置換', { from: 2, to: 5, insert: 'new' }, 'a\nnew\nREMOTE\n'],
    ['削除', { from: 2, to: 6 }, 'a\nREMOTE\n'],
    ['挿入', { from: 1, insert: 'LOCAL' }, 'aLOCAL\nold\nREMOTE\n'],
  ])(
    'マージ前の%sは、反映後に取り消し・やり直しをしても本文を変えない',
    async (_label, change, merged) => {
      const { view, undo, redo, type } = await openEditor('a\nold\nc\n')
      type(change)
      ;(registry.handle as SyncHandle).applyExternalContent(merged, { undoable: false })

      const seen: string[] = []
      for (let i = 0; i < 3; i++) {
        undo()
        seen.push(view.state.doc.toString())
      }
      for (let i = 0; i < 3; i++) {
        redo()
        seen.push(view.state.doc.toString())
      }

      expect(seen).toEqual(Array(6).fill(merged))
    }
  )

  it('マージ後の入力は取り消せて、マージ結果に戻る', async () => {
    const { view, undo, changes } = await openEditor('four')
    ;(registry.handle as SyncHandle).applyExternalContent('four REMOTE', { undoable: false })
    view.dispatch({ changes: { from: 0, insert: '!' }, userEvent: 'input.type' })

    undo()
    undo()

    expect(view.state.doc.toString()).toBe('four REMOTE')
    expect(changes.at(-1)).toBe('four REMOTE')
  })

  it('指定の無い外部反映（反対ペインの編集の同期）は従来どおり取り消せる', async () => {
    const { view, undo } = await openEditor('one')
    ;(registry.handle as SyncHandle).applyExternalContent('one two')

    undo()

    expect(view.state.doc.toString()).toBe('one')
  })
})
