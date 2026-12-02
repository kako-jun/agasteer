// @vitest-environment jsdom
/**
 * GitHubSettings（#346）: 自動 Push の間隔・リモートの確認間隔の入力、補正、範囲の表示、戻すボタン
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('svelte', async () => await import('../../../node_modules/svelte/src/index-client.js'))
const { mount, unmount, tick } = await import('svelte')
const { state, set, get } =
  await import('../../../node_modules/svelte/src/internal/client/index.js')

vi.mock('../../lib/i18n', () => ({
  _: {
    subscribe(run: (t: (key: string, o?: { values?: Record<string, number> }) => string) => void) {
      run((key, o) => (o?.values ? `${key}:${JSON.stringify(o.values)}` : key))
      return () => {}
    },
  },
  locale: {
    subscribe(run: (v: string) => void) {
      run('en')
      return () => {}
    },
  },
}))

const { default: GitHubSettings } = await import('./GitHubSettings.svelte')

let target: HTMLElement
let comp: ReturnType<typeof mount>
let cur: any
const changes: Record<string, unknown>[] = []

function render(extra: Record<string, unknown> = {}) {
  changes.length = 0
  cur = state({ token: 't', repoName: 'a/b', repoHistory: [], ...extra })
  comp = mount(GitHubSettings, {
    target,
    props: {
      get settings() {
        return get(cur)
      },
      // 親（handleSettingsChange）と同じく、受け取った分だけを反映する
      onSettingsChange: (p: Record<string, unknown>) => {
        // 起動時の接続履歴の追記（repoHistory）はこのテストの対象外
        if (!('repoHistory' in p)) changes.push(p)
        set(cur, { ...get(cur), ...p })
      },
      onTestConnection: () => {},
    },
  })
}

const push = () => target.querySelector<HTMLInputElement>('#auto-push-interval')!
const check = () => target.querySelector<HTMLInputElement>('#remote-check-interval')!
const resetBtns = () => Array.from(target.querySelectorAll<HTMLButtonElement>('.reset-button'))
const resetOf = (id: string) =>
  target
    .querySelector(`#${id}`)!
    .closest('.interval-field')!
    .querySelector<HTMLButtonElement>('.reset-button')

async function typeAndCommit(el: HTMLInputElement, text: string) {
  el.value = text
  el.dispatchEvent(new Event('input', { bubbles: true }))
  await tick()
  el.dispatchEvent(new Event('blur'))
  await tick()
}

beforeEach(() => {
  target = document.createElement('div')
  document.body.appendChild(target)
})
afterEach(() => {
  try {
    unmount(comp)
  } catch {}
  target.remove()
})

describe('間隔の入力欄（#346）', () => {
  it('接続テストの下に 2 行あり、新しい見出しは増えない。既定値が入っている', async () => {
    render()
    await tick()
    expect(target.querySelectorAll('h3').length).toBe(1)
    const html = target.innerHTML
    expect(html.indexOf('test-actions')).toBeLessThan(html.indexOf('auto-push-interval'))
    expect(push().value).toBe('42')
    expect(check().value).toBe('5')
  })

  it('許容範囲と既定値が常に表示され、入力欄から説明として参照される', async () => {
    render()
    await tick()
    expect(target.textContent).toContain('"min":15,"max":600,"default":42')
    expect(target.textContent).toContain('"min":1,"max":60,"default":5')
    expect(push().getAttribute('aria-describedby')).toContain('auto-push-interval-range')
    expect(target.querySelector('#auto-push-interval-range')).not.toBeNull()
    expect(target.querySelector('label[for="auto-push-interval"]')).not.toBeNull()
  })

  it('入力中は設定を書き換えない（空・1 桁でも勝手に直さない）。確定で保存する', async () => {
    render()
    await tick()
    push().value = ''
    push().dispatchEvent(new Event('input', { bubbles: true }))
    await tick()
    expect(push().value).toBe('')
    push().value = '1'
    push().dispatchEvent(new Event('input', { bubbles: true }))
    await tick()
    expect(push().value).toBe('1')
    expect(changes).toEqual([])
    push().value = '90'
    push().dispatchEvent(new Event('input', { bubbles: true }))
    push().dispatchEvent(new Event('blur'))
    await tick()
    expect(changes).toEqual([{ autoPushIntervalSec: 90 }])
  })

  it('Enter でも確定する', async () => {
    render()
    await tick()
    push().value = '100'
    push().dispatchEvent(new Event('input', { bubbles: true }))
    push().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await tick()
    expect(changes).toEqual([{ autoPushIntervalSec: 100 }])
  })

  it.each([
    ['5', '15'],
    ['-3', '15'],
    ['99999', '600'],
    ['20.6', '21'],
    ['４５', '45'],
  ])('自動 Push に %j を入れて確定すると %j に直る', async (typed, shown) => {
    render({ autoPushIntervalSec: 100 })
    await tick()
    await typeAndCommit(push(), typed)
    expect(push().value).toBe(shown)
    expect(changes[changes.length - 1]).toEqual({ autoPushIntervalSec: Number(shown) })
  })

  it.each([
    ['0', '1'],
    ['61', '60'],
    ['９９', '60'],
  ])('リモート確認に %j を入れて確定すると %j に直る', async (typed, shown) => {
    render({ remoteCheckIntervalMin: 20 })
    await tick()
    await typeAndCommit(check(), typed)
    expect(check().value).toBe(shown)
    expect(changes[changes.length - 1]).toEqual({ remoteCheckIntervalMin: Number(shown) })
  })

  it.each(['abc', '', '20秒', '0x20', '1e1', '  '])(
    '不正な値 %j を確定すると、既定値でなく直前の保存値に戻り、保存は呼ばれない',
    async (typed) => {
      render({ autoPushIntervalSec: 100, remoteCheckIntervalMin: 20 })
      await tick()
      await typeAndCommit(push(), typed)
      await typeAndCommit(check(), typed)
      expect(push().value).toBe('100')
      expect(check().value).toBe('20')
      expect(changes).toEqual([])
    }
  )

  it('IME 変換中の Enter（isComposing / keyCode 229）では確定しない。変換後の Enter で確定する', async () => {
    render()
    await tick()
    push().value = '９０'
    push().dispatchEvent(new Event('input', { bubbles: true }))
    push().dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true })
    )
    push().dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, bubbles: true })
    )
    await tick()
    expect(changes).toEqual([])
    expect(push().value).toBe('９０')
    push().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await tick()
    expect(changes).toEqual([{ autoPushIntervalSec: 90 }])
  })

  it('保存済みの壊れた値は補正して表示される', async () => {
    render({ autoPushIntervalSec: 'zz', remoteCheckIntervalMin: 9999 })
    await tick()
    expect(push().value).toBe('42')
    expect(check().value).toBe('60')
  })

  it('値が変わらなければ保存を呼ばない', async () => {
    render({ autoPushIntervalSec: 100 })
    await tick()
    await typeAndCommit(push(), '100')
    expect(changes).toEqual([])
  })

  it('片方の変更はもう片方の値・設定に影響しない', async () => {
    render({ autoPushIntervalSec: 100, remoteCheckIntervalMin: 20 })
    await tick()
    await typeAndCommit(push(), '200')
    expect(check().value).toBe('20')
    expect(changes).toEqual([{ autoPushIntervalSec: 200 }])
  })
})

describe('項目ごとの「デフォルトに戻す」ボタン（#346）', () => {
  it('両方が既定値のときは 1 つも出ない', async () => {
    render()
    await tick()
    expect(resetBtns().length).toBe(0)
  })

  it('既定値と違う項目の分だけ出る', async () => {
    render({ autoPushIntervalSec: 100 })
    await tick()
    expect(resetBtns().length).toBe(1)
    expect(resetOf('auto-push-interval')).not.toBeNull()
    expect(resetOf('remote-check-interval')).toBeNull()
  })

  it('押すとその項目だけ既定値に戻り、もう片方は変わらず、押した分のボタンは消える', async () => {
    render({ autoPushIntervalSec: 100, remoteCheckIntervalMin: 20 })
    await tick()
    resetOf('auto-push-interval')!.click()
    await tick()
    expect(push().value).toBe('42')
    expect(check().value).toBe('20')
    expect(changes).toEqual([{ autoPushIntervalSec: 42 }])
    expect(resetOf('auto-push-interval')).toBeNull()
    expect(resetOf('remote-check-interval')).not.toBeNull()
    resetOf('remote-check-interval')!.click()
    await tick()
    expect(check().value).toBe('5')
    expect(changes[1]).toEqual({ remoteCheckIntervalMin: 5 })
    expect(resetBtns().length).toBe(0)
  })

  it('確定して既定値と同じ値にしたらボタンが消え、違う値にしたら出る', async () => {
    render()
    await tick()
    await typeAndCommit(check(), '10')
    expect(resetOf('remote-check-interval')).not.toBeNull()
    await typeAndCommit(check(), '5')
    expect(resetOf('remote-check-interval')).toBeNull()
  })

  it('入力途中（未確定）の値ではボタンの出し入れをしない', async () => {
    render()
    await tick()
    check().value = '10'
    check().dispatchEvent(new Event('input', { bubbles: true }))
    await tick()
    expect(resetBtns().length).toBe(0)
  })

  it('キーボードで押せる button 要素で、aria-label が項目ごとに付く', async () => {
    render({ autoPushIntervalSec: 100, remoteCheckIntervalMin: 20 })
    await tick()
    const a = resetOf('auto-push-interval')!
    const b = resetOf('remote-check-interval')!
    expect(a.tagName).toBe('BUTTON')
    expect(a.type).toBe('button')
    expect(a.getAttribute('aria-label')).toBe('settings.github.autoPushInterval.resetAria')
    expect(b.getAttribute('aria-label')).toBe('settings.github.remoteCheckInterval.resetAria')
    expect(a.disabled).toBe(false)
  })
})
