// @vitest-environment jsdom
/**
 * GitHubSettings（#341）: トークン入力の表示・非表示ボタン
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

function render(token: string) {
  comp = mount(GitHubSettings, {
    target,
    props: {
      settings: { token, repoName: 'a/b', repoHistory: [] } as any,
      onSettingsChange: () => {},
      onTestConnection: () => {},
    },
  })
}

const input = () => target.querySelector<HTMLInputElement>('#github-token')!
const eye = () => target.querySelector<HTMLButtonElement>('.token-visibility-button')
const copy = () =>
  Array.from(target.querySelectorAll<HTMLButtonElement>('.copy-button')).find(
    (b) => !b.classList.contains('token-visibility-button')
  )

beforeEach(() => {
  target = document.createElement('div')
  document.body.appendChild(target)
})
afterEach(() => {
  try {
    unmount(comp)
  } catch {}
  target.remove()
  vi.restoreAllMocks()
})

describe('トークンの表示切替', () => {
  it('押すたびに password / text が切り替わり、aria-pressed とラベルが追従する', async () => {
    render('ghp_x')
    await tick()
    expect(input().type).toBe('password')
    expect(eye()!.hasAttribute('aria-pressed')).toBe(false)
    expect(eye()!.getAttribute('title')).toBe('settings.github.showToken')
    expect(eye()!.getAttribute('aria-label')).toBe('settings.github.showToken')
    eye()!.click()
    await tick()
    expect(input().type).toBe('text')
    expect(eye()!.getAttribute('title')).toBe('settings.github.hideToken')
    expect(eye()!.getAttribute('aria-label')).toBe('settings.github.hideToken')
    eye()!.click()
    await tick()
    expect(input().type).toBe('password')
  })

  it('入力欄、目、コピーの順に並ぶ', async () => {
    render('ghp_x')
    await tick()
    const btns = Array.from(target.querySelectorAll('.input-with-button > *'))
    expect(btns[0]).toBe(input())
    expect(btns[1]).toBe(eye())
    expect(btns[2]).toBe(copy())
  })

  it('設定を閉じて開き直すと伏せ字に戻る', async () => {
    render('ghp_x')
    await tick()
    eye()!.click()
    await tick()
    expect(input().type).toBe('text')
    unmount(comp)
    render('ghp_x')
    await tick()
    expect(input().type).toBe('password')
  })

  it('画面が非表示になると伏せ字に戻る', async () => {
    render('ghp_x')
    await tick()
    eye()!.click()
    await tick()
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true })
    document.dispatchEvent(new Event('visibilitychange'))
    await tick()
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true })
    expect(input().type).toBe('password')
  })

  it('入力補助を無効にする属性が type 切替後も維持される', async () => {
    render('ghp_x')
    await tick()
    const check = () => {
      expect(input().getAttribute('autocomplete')).toBe('off')
      expect(input().getAttribute('spellcheck')).toBe('false')
      expect(input().getAttribute('autocapitalize')).toBe('off')
      expect(input().getAttribute('autocorrect')).toBe('off')
    }
    check()
    eye()!.click()
    await tick()
    expect(input().type).toBe('text')
    check()
  })

  it('全消しで伏せ字に戻り、次に貼ったトークンは平文で出ない', async () => {
    const { state, set, get } =
      await import('../../../node_modules/svelte/src/internal/client/index.js')
    const mk = (token: string) => ({ token, repoName: 'a/b', repoHistory: [] }) as any
    const cur = state(mk('ghp_x'))
    comp = mount(GitHubSettings, {
      target,
      props: {
        get settings() {
          return get(cur)
        },
        onSettingsChange: () => {},
        onTestConnection: () => {},
      },
    })
    await tick()
    eye()!.click()
    await tick()
    expect(input().type).toBe('text')
    set(cur, mk(''))
    await tick()
    expect(eye()).toBeNull()
    set(cur, mk('ghp_new'))
    await tick()
    expect(input().type).toBe('password')
    expect(eye()!.getAttribute('title')).toBe('settings.github.showToken')
  })

  it('トークンが空なら目もコピーも出ない', async () => {
    render('')
    await tick()
    expect(eye()).toBeNull()
    expect(copy()).toBeUndefined()
  })

  it('コピーボタンは従来どおりトークンをコピーする', async () => {
    const write = vi.fn(async (_t: string) => {})
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: write },
      configurable: true,
    })
    render('ghp_x')
    await tick()
    copy()!.click()
    await tick()
    expect(write).toHaveBeenCalledWith('ghp_x')
    expect(input().type).toBe('password')
  })
})
