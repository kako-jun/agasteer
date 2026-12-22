// @vitest-environment jsdom
/**
 * Modal の詳細欄（#443）: 構造化形式（行配列）の行ごと描画とアクセント色付け、
 * および従来のプレーン文字列 detail の後方互換を実 DOM で検証する。
 *
 * `ImageLightbox.dom.test.ts` 流儀の mount/unmount で検証する。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('svelte', async () => await import('../../../node_modules/svelte/src/index-client.js'))
const { mount, unmount, tick } = await import('svelte')

vi.mock('../../lib/i18n', () => ({
  _: {
    subscribe(run: (t: (key: string) => string) => void) {
      run((key) => key)
      return () => {}
    },
  },
}))

const { default: Modal } = await import('./Modal.svelte')
type ModalProps = Parameters<typeof mount>[1]['props']

let target: HTMLElement
let comp: ReturnType<typeof mount> | undefined

function render(props: Partial<ModalProps>) {
  comp = mount(Modal, {
    target,
    props: {
      show: true,
      message: 'body',
      type: 'choice',
      onConfirm: null,
      onChoiceSelect: () => {},
      choiceOptions: [{ label: 'ok', value: 'ok' }],
      onClose: () => {},
      ...props,
    } as ModalProps,
  })
}

const detailEl = () => target.querySelector<HTMLElement>('.modal-detail')
const lineEls = () => Array.from(target.querySelectorAll<HTMLElement>('.modal-detail-line'))

beforeEach(() => {
  target = document.createElement('div')
  document.body.appendChild(target)
})

afterEach(async () => {
  try {
    if (comp) unmount(comp)
  } catch {}
  comp = undefined
  await tick()
  target.remove()
  vi.restoreAllMocks()
})

describe('構造化 detail（#443）', () => {
  it('行ごとに描画し、accent 行だけにアクセント class が付く', async () => {
    render({
      detail: [
        { text: 'Work/Todo' },
        { text: '   リモート:', accent: true },
        { text: '    remote line', accent: true },
        { text: '   ローカル:', accent: true },
        { text: '    local line', accent: true },
      ],
    })
    await tick()
    expect(detailEl()).not.toBeNull()
    const lines = lineEls()
    expect(lines.map((el) => el.textContent)).toEqual([
      'Work/Todo',
      '   リモート:',
      '    remote line',
      '   ローカル:',
      '    local line',
    ])
    expect(lines.map((el) => el.classList.contains('modal-detail-accent'))).toEqual([
      false,
      true,
      true,
      true,
      true,
    ])
  })

  it('競合ブロック間の区切り空行（text: ""）も行として描画される', async () => {
    render({
      detail: [
        { text: 'Work/Todo' },
        { text: '    remote line', accent: true },
        { text: '' },
        { text: 'Work/Note' },
        { text: '    local line', accent: true },
      ],
    })
    await tick()
    const lines = lineEls()
    // 空行も含めて全行が .modal-detail-line として存在すること（構造の確認）。
    // 空行の高さそのものは CSS 側（.modal-detail-line の min-height: 1.5em）で
    // 保証しており、jsdom では実レイアウト高さを測れないためここでは検証しない。
    expect(lines.map((el) => el.textContent)).toEqual([
      'Work/Todo',
      '    remote line',
      '',
      'Work/Note',
      '    local line',
    ])
    expect(lines[2].classList.contains('modal-detail-line')).toBe(true)
    expect(lines[2].classList.contains('modal-detail-accent')).toBe(false)
  })

  it('抜粋テキストは HTML として解釈されず、テキストとして描画される', async () => {
    const payload = '<img src=x onerror=alert(1)>'
    render({ detail: [{ text: payload, accent: true }] })
    await tick()
    expect(detailEl()?.querySelector('img')).toBeNull()
    expect(lineEls()[0]?.textContent).toBe(payload)
  })

  it('空の行配列では詳細欄を出さない', async () => {
    render({ detail: [] })
    await tick()
    expect(detailEl()).toBeNull()
  })
})

describe('プレーン文字列 detail（従来の呼び出し元の後方互換）', () => {
  it('文字列はそのまま <pre> にテキストとして描画され、行 span は作らない', async () => {
    render({ detail: 'line1\nline2' })
    await tick()
    expect(detailEl()?.textContent).toBe('line1\nline2')
    expect(lineEls()).toHaveLength(0)
  })

  it('detail 未指定では詳細欄を出さない', async () => {
    render({})
    await tick()
    expect(detailEl()).toBeNull()
  })
})
