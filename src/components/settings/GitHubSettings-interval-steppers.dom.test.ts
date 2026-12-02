// @vitest-environment jsdom
/**
 * GitHubSettings（#348）: 間隔の入力欄の「−」「＋」ボタン（増減・境界・下書き基準・補正・共存）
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
const field = (id: string) => target.querySelector(`#${id}`)!.closest('.interval-field')!
const dec = (id: string) =>
  field(id).querySelector<HTMLButtonElement>('.step-button[aria-label*="decreaseAria"]')!
const inc = (id: string) =>
  field(id).querySelector<HTMLButtonElement>('.step-button[aria-label*="increaseAria"]')!

function type(el: HTMLInputElement, text: string) {
  el.value = text
  el.dispatchEvent(new Event('input', { bubbles: true }))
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

describe('間隔の「−」「＋」ボタン（#348）', () => {
  it('2 項目それぞれに、常に表示される button が 2 つあり、aria-label に項目名と増減幅が入る', async () => {
    render()
    await tick()
    for (const [id, key, step] of [
      ['auto-push-interval', 'autoPushInterval', 1],
      ['remote-check-interval', 'remoteCheckInterval', 1],
    ] as const) {
      expect(field(id).querySelectorAll('.step-button').length).toBe(2)
      expect(dec(id).type).toBe('button')
      expect(dec(id).getAttribute('aria-label')).toBe(
        `settings.github.${key}.decreaseAria:${JSON.stringify({ step })}`
      )
      expect(inc(id).getAttribute('aria-label')).toBe(
        `settings.github.${key}.increaseAria:${JSON.stringify({ step })}`
      )
      expect(dec(id).disabled).toBe(false)
      expect(inc(id).disabled).toBe(false)
    }
  })

  it('保存値を基準に増減して直ちに保存する（自動 Push は 1 秒、リモート確認は 1 分）', async () => {
    render()
    await tick()
    inc('auto-push-interval').click()
    await tick()
    expect(push().value).toBe('43')
    dec('auto-push-interval').click()
    await tick()
    dec('auto-push-interval').click()
    await tick()
    expect(push().value).toBe('41')
    inc('remote-check-interval').click()
    await tick()
    expect(check().value).toBe('6')
    expect(changes).toEqual([
      { autoPushIntervalSec: 43 },
      { autoPushIntervalSec: 42 },
      { autoPushIntervalSec: 41 },
      { remoteCheckIntervalMin: 6 },
    ])
  })

  it('未確定の下書きがあればそれを基準にし、押した結果を保存する', async () => {
    render({ autoPushIntervalSec: 100 })
    await tick()
    type(push(), '200')
    await tick()
    expect(changes).toEqual([])
    inc('auto-push-interval').click()
    await tick()
    expect(push().value).toBe('201')
    expect(changes).toEqual([{ autoPushIntervalSec: 201 }])
  })

  it('全角の下書きも基準にできる', async () => {
    render({ remoteCheckIntervalMin: 20 })
    await tick()
    type(check(), '３０')
    dec('remote-check-interval').click()
    await tick()
    expect(check().value).toBe('29')
    expect(changes).toEqual([{ remoteCheckIntervalMin: 29 }])
  })

  it('範囲外の下書きは補正してから増減する（最も近い許容値が基準）', async () => {
    render({ autoPushIntervalSec: 100 })
    await tick()
    type(push(), '9999')
    dec('auto-push-interval').click()
    await tick()
    expect(push().value).toBe('599')
    expect(changes).toEqual([{ autoPushIntervalSec: 599 }])
  })

  it.each(['abc', '', '20秒', '0x20'])(
    '不正な下書き %j のときは、直前の保存値を基準にする',
    async (typed) => {
      render({ autoPushIntervalSec: 100 })
      await tick()
      type(push(), typed)
      inc('auto-push-interval').click()
      await tick()
      expect(push().value).toBe('101')
      expect(changes).toEqual([{ autoPushIntervalSec: 101 }])
    }
  )

  it('最大・最小で止まり、その側のボタンだけが disabled になる。範囲外へは出ない', async () => {
    render({ autoPushIntervalSec: 599, remoteCheckIntervalMin: 2 })
    await tick()
    inc('auto-push-interval').click()
    await tick()
    expect(push().value).toBe('600')
    expect(inc('auto-push-interval').disabled).toBe(true)
    expect(dec('auto-push-interval').disabled).toBe(false)
    inc('auto-push-interval').click() // disabled なので何も起きない
    await tick()
    expect(changes).toEqual([{ autoPushIntervalSec: 600 }])

    dec('remote-check-interval').click()
    await tick()
    expect(check().value).toBe('1')
    expect(dec('remote-check-interval').disabled).toBe(true)
    expect(inc('remote-check-interval').disabled).toBe(false)
    // もう片方の項目は影響を受けない
    expect(dec('auto-push-interval').disabled).toBe(false)
    expect(inc('remote-check-interval').disabled).toBe(false)
  })

  it('最小・最大の状態で始まるときも無効になっている', async () => {
    render({ autoPushIntervalSec: 15, remoteCheckIntervalMin: 60 })
    await tick()
    expect(dec('auto-push-interval').disabled).toBe(true)
    expect(inc('auto-push-interval').disabled).toBe(false)
    expect(inc('remote-check-interval').disabled).toBe(true)
    expect(dec('remote-check-interval').disabled).toBe(false)
  })

  it('端で押したボタンが無効になったら、フォーカスは反対側のボタンに移る', async () => {
    render({ autoPushIntervalSec: 599 })
    await tick()
    inc('auto-push-interval').focus()
    inc('auto-push-interval').click()
    await tick()
    await tick()
    expect(inc('auto-push-interval').disabled).toBe(true)
    expect(document.activeElement).toBe(dec('auto-push-interval'))
  })

  it('下書きが範囲の外でも、端に当たったら 1 回の押下で端の値になる', async () => {
    render({ autoPushIntervalSec: 16 })
    await tick()
    dec('auto-push-interval').click()
    await tick()
    expect(push().value).toBe('15')
    expect(dec('auto-push-interval').disabled).toBe(true)
  })

  it('連打しても同じ値を二重に保存しない（値が変わった時だけ保存）', async () => {
    render({ autoPushIntervalSec: 599 })
    await tick()
    // tick を挟まずに連打（親の更新反映前）
    inc('auto-push-interval').click()
    inc('auto-push-interval').click()
    inc('auto-push-interval').click()
    await tick()
    expect(push().value).toBe('600')
    expect(changes).toEqual([{ autoPushIntervalSec: 600 }])
  })

  it('片方のボタンはもう片方の値・設定に影響しない', async () => {
    render({ autoPushIntervalSec: 100, remoteCheckIntervalMin: 20 })
    await tick()
    inc('auto-push-interval').click()
    await tick()
    expect(check().value).toBe('20')
    dec('remote-check-interval').click()
    await tick()
    expect(push().value).toBe('101')
    expect(changes).toEqual([{ autoPushIntervalSec: 101 }, { remoteCheckIntervalMin: 19 }])
  })

  it('入力欄は type=text / inputmode=numeric のまま', async () => {
    render()
    await tick()
    expect(push().type).toBe('text')
    expect(push().getAttribute('inputmode')).toBe('numeric')
  })

  it('「デフォルトに戻す」と共存し、押すと既定値に戻って増減ボタンも更新される', async () => {
    render({ autoPushIntervalSec: 600 })
    await tick()
    const reset = field('auto-push-interval').querySelector<HTMLButtonElement>('.reset-button')!
    expect(reset).not.toBeNull()
    expect(inc('auto-push-interval').disabled).toBe(true)
    reset.click()
    await tick()
    expect(push().value).toBe('42')
    expect(inc('auto-push-interval').disabled).toBe(false)
    expect(changes).toEqual([{ autoPushIntervalSec: 42 }])
    // 増減で既定値に戻ると、戻すボタンは消える
    inc('auto-push-interval').click()
    await tick()
    expect(field('auto-push-interval').querySelector('.reset-button')).not.toBeNull()
    dec('auto-push-interval').click()
    await tick()
    expect(field('auto-push-interval').querySelector('.reset-button')).toBeNull()
  })

  it('タブ順は「−」→ 入力欄 → 「＋」→（あれば）戻すボタン', async () => {
    render({ autoPushIntervalSec: 100 })
    await tick()
    const els = Array.from(
      field('auto-push-interval').querySelectorAll<HTMLElement>('button, input')
    )
    expect(
      els.map((e) =>
        e.tagName === 'INPUT' ? 'input' : e.classList.contains('step-button') ? 'step' : 'reset'
      )
    ).toEqual(['step', 'input', 'step', 'reset'])
    expect(els[0]).toBe(dec('auto-push-interval'))
    expect(els[2]).toBe(inc('auto-push-interval'))
  })

  it('既存の確定（フォーカスを外す・Enter）はそのまま動く', async () => {
    render({ autoPushIntervalSec: 100 })
    await tick()
    type(push(), '９０')
    push().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await tick()
    expect(changes).toEqual([{ autoPushIntervalSec: 90 }])
  })
})
