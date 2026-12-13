// @vitest-environment jsdom
/**
 * GitHubSettings（#384・設計書 §3.3）: 表示中に同期先が変わったときのトークン欄。
 * 欄は認識した同期先の値だけを出し、平文表示は同期先が変わったら解除する。認識前は無効（打てない）。
 * props は `$state` で持ち、画面を開いたまま設定だけを差し替える。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Settings } from '../../lib/types'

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
let comp: ReturnType<typeof mount> | null = null

const GITHUB = 'https://github.com/o/r'
const GITLAB = 'https://gitlab.com/g/p'

function render(repoName: string) {
  const onSettingsChange = vi.fn()
  const props = $state({
    settings: {
      token: 'ghp_x',
      gitlabToken: 'glpat-y',
      repoName,
      repoHistory: [],
    } as unknown as Settings,
    onSettingsChange,
    onTestConnection: () => {},
  })
  comp = mount(GitHubSettings, { target, props })
  return { props, onSettingsChange }
}

const tokenInput = () => target.querySelector<HTMLInputElement>('#github-token, #gitlab-token')!
const eye = () => target.querySelector<HTMLButtonElement>('.token-visibility-button')
const heading = () => target.querySelector('h3')!.textContent
/** トークンのキーを書いた呼び出しだけ（開いたときの履歴の追加などは除く） */
const tokenCalls = (fn: ReturnType<typeof vi.fn>) =>
  fn.mock.calls.map((c) => c[0]).filter((p) => 'token' in p || 'gitlabToken' in p)

async function typeToken(value: string) {
  const el = tokenInput()
  el.value = value
  el.dispatchEvent(new Event('input', { bubbles: true }))
  await tick()
}

beforeEach(() => {
  target = document.createElement('div')
  document.body.appendChild(target)
})
afterEach(() => {
  if (comp) unmount(comp)
  comp = null
  target.remove()
})

describe('表示中に同期先が変わったときのトークン欄', () => {
  it('GitHub で平文表示中に GitLab の URL になると、gitlab-token の欄に替わり伏せ字に戻る', async () => {
    const { props } = render(GITHUB)
    await tick()
    eye()!.click()
    await tick()
    expect(tokenInput().type).toBe('text')

    props.settings = { ...props.settings, repoName: GITLAB }
    await tick()
    expect(tokenInput().id).toBe('gitlab-token')
    expect(tokenInput().type).toBe('password')
    expect(tokenInput().value).toBe('glpat-y')
  })

  it('GitLab で平文表示中に GitHub の URL に戻すと、github-token の欄・token の値・伏せ字になる', async () => {
    const { props } = render(GITLAB)
    await tick()
    eye()!.click()
    await tick()
    expect(tokenInput().type).toBe('text')

    props.settings = { ...props.settings, repoName: GITHUB }
    await tick()
    expect(tokenInput().id).toBe('github-token')
    expect(tokenInput().value).toBe('ghp_x')
    expect(tokenInput().type).toBe('password')
  })

  it('GitLab から空にすると中立の見出しになり、欄は無効・伏せ字・案内つき', async () => {
    const { props } = render(GITLAB)
    await tick()
    eye()!.click()
    await tick()

    props.settings = { ...props.settings, repoName: '' }
    await tick()
    expect(heading()).toBe('settings.sync.title')
    expect(tokenInput().disabled).toBe(true)
    expect(tokenInput().type).toBe('password')
    expect(eye()).toBeNull()
    expect(target.querySelector('#token-hint')).not.toBeNull()
  })

  it('打った値は、GitLab のときは gitlabToken だけ、GitHub のときは token だけに書く', async () => {
    const { props, onSettingsChange } = render(GITLAB)
    await tick()
    await typeToken('glpat-new')
    expect(tokenCalls(onSettingsChange)).toEqual([{ gitlabToken: 'glpat-new' }])

    onSettingsChange.mockClear()
    props.settings = { ...props.settings, repoName: GITHUB }
    await tick()
    await typeToken('ghp_new')
    expect(tokenCalls(onSettingsChange)).toEqual([{ token: 'ghp_new' }])
  })

  it('未入力に変わると欄は無効になり、打てない', async () => {
    const { props } = render(GITHUB)
    await tick()
    props.settings = { ...props.settings, repoName: '' }
    await tick()
    expect(tokenInput().disabled).toBe(true)
    // 無効な欄は利用者の操作を受けない（ブラウザは input を発火しない）。属性で固定する
    expect(tokenInput().hasAttribute('disabled')).toBe(true)
  })
})
