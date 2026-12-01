// @vitest-environment jsdom
/**
 * #324: オフラインリーフのエディタには行ダーティマーカーを出さない。
 *
 * オフラインリーフは Push 対象外で getLastPushedContent() が常に null を返すため、
 * 拡張を付けると全行が新規扱いになる。通常リーフの表示は変わらないことも併せて縛る。
 * CodeMirror は実物をマウントし、ストアは差し替える。
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { OFFLINE_LEAF_ID } from '../../lib/utils/offline'

// vitest は svelte を server 条件で解決するため、クライアント実装を差し込む。
vi.mock('svelte', async () => await import('../../../node_modules/svelte/src/index-client.js'))
const { mount, unmount, flushSync } = await import('svelte')

// 基準コンテンツ（Push 済み内容）。無い ID は実物と同じく null
const pushed = vi.hoisted(() => new Map<string, string>())

vi.mock('../../lib/stores', () => ({
  getLastPushedContent: (id: string) => pushed.get(id) ?? null,
  dirtyLeafIds: { value: new Set<string>() },
  registerEditorFlusher: vi.fn(),
  registerLeafEditorSync: vi.fn(),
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

const mounted: { app: Record<string, any>; target: HTMLElement }[] = []

async function openEditor(leafId: string, content: string, pane: 'left' | 'right') {
  const target = document.createElement('div')
  document.body.appendChild(target)
  const app = mount(MarkdownEditor, {
    target,
    props: { content, theme: 'yomi', leafId, pane, cursorTrailEnabled: false, onChange: () => {} },
  }) as Record<string, any>
  mounted.push({ app, target })
  flushSync()
  await vi.waitFor(() => expect(target.querySelector('.cm-content')).not.toBeNull())
  return { app, target }
}

const markers = (target: HTMLElement) => target.querySelectorAll('.cm-dirty-line-marker').length

// 行マーカーの再計算は 200ms デバウンス
const waitForRecalc = () => new Promise((r) => setTimeout(r, 400))

// コンポーネントが動的 import する CodeMirror を先読みする。初回の読み込み時間を
// 各テストの制限時間（既定 5000ms）に含めると、高負荷時に不安定になるため。
beforeAll(async () => {
  await Promise.all([
    import('@codemirror/state'),
    import('@codemirror/view'),
    import('@codemirror/commands'),
    import('@codemirror/lang-markdown'),
    import('codemirror'),
    import('@replit/codemirror-vim'),
    import('@codemirror/language'),
    import('@lezer/highlight'),
  ])
}, 60000)

afterEach(() => {
  for (const { app, target } of mounted.splice(0)) {
    unmount(app)
    target.remove()
  }
  pushed.clear()
})

describe('MarkdownEditor の行ダーティマーカー (#324)', () => {
  it.each(['left', 'right'] as const)(
    'オフラインリーフは開いた直後も編集後もマーカーを出さない（%s ペイン）',
    async (pane) => {
      const { app, target } = await openEditor(OFFLINE_LEAF_ID, '# Offline\n\n', pane)
      expect(markers(target)).toBe(0)

      app.insertAtCursor('memo')
      await waitForRecalc()
      expect(target.querySelector('.cm-content')!.textContent).toContain('memo')
      expect(markers(target)).toBe(0)
      expect(target.querySelector('.cm-dirty-gutter')).toBeNull()
    }
  )

  it('通常リーフは Push 済み内容と違う行にだけマーカーを出す', async () => {
    pushed.set('leaf-1', 'a\nb\nc')
    const { target } = await openEditor('leaf-1', 'a\nB\nc', 'left')
    expect(markers(target)).toBe(1)
  })

  it('通常リーフは編集した行にマーカーが付く', async () => {
    pushed.set('leaf-1', 'a\nb\nc')
    const { app, target } = await openEditor('leaf-1', 'a\nb\nc', 'left')
    expect(markers(target)).toBe(0)

    app.insertAtCursor('x')
    await waitForRecalc()
    expect(markers(target)).toBe(1)
  })

  it('未 Push の新規リーフは全行にマーカーを出す', async () => {
    const { target } = await openEditor('leaf-new', 'a\nb\nc', 'left')
    expect(markers(target)).toBe(3)
  })
})
