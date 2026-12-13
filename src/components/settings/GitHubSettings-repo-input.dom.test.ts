// @vitest-environment jsdom
/**
 * GitHubSettings（#378・設計書 §3.1）: リポジトリ欄の「入力の確定」
 *
 * 打っている途中では設定に書かない（URL は途中でも認識できる形になるので、1 打鍵ごとに書くと
 * リポの切替が走る）。確定（blur・Enter・履歴の選択）で、認識できた値だけを書く。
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
let onChange: ReturnType<typeof vi.fn>

function render(repoName: string, repoHistory: string[] = []) {
  onChange = vi.fn()
  comp = mount(GitHubSettings, {
    target,
    props: {
      settings: { token: 'tok', repoName, repoHistory } as any,
      onSettingsChange: onChange,
      onTestConnection: () => {},
    },
  })
}

const repoInput = () => target.querySelector<HTMLInputElement>('#repo-name')!
const hint = () =>
  Array.from(target.querySelectorAll<HTMLElement>('.repo-change-warning')).map((e) =>
    e.textContent?.trim()
  )
const repoCalls = () => onChange.mock.calls.map((c) => c[0]).filter((p) => 'repoName' in p)

async function type(value: string) {
  const el = repoInput()
  el.focus()
  el.value = value
  el.dispatchEvent(new Event('input', { bubbles: true }))
  await tick()
}

async function blur() {
  repoInput().dispatchEvent(new FocusEvent('blur'))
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
  vi.restoreAllMocks()
})

describe('リポジトリ欄の入力の確定', () => {
  it('打っている途中では設定に書かない（1 打鍵ごとのリポ切替を起こさない）', async () => {
    render('')
    for (const partial of ['h', 'https://github.com/o', 'https://github.com/owner/re']) {
      await type(partial)
    }
    expect(repoCalls()).toEqual([])
  })

  it('blur で、認識できた URL を正規形（https・.git 等なし）で書く', async () => {
    render('')
    await type('http://GitHub.com/owner/repo.git/')
    await blur()
    expect(repoCalls()).toEqual([{ repoName: 'https://github.com/owner/repo' }])
    expect(repoInput().value).toBe('https://github.com/owner/repo')
  })

  it('Enter でも確定する', async () => {
    render('')
    await type('https://github.com/owner/repo')
    repoInput().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await tick()
    expect(repoCalls()).toEqual([{ repoName: 'https://github.com/owner/repo' }])
  })

  it('IME の変換確定の Enter（isComposing・keyCode 229）では確定しない', async () => {
    render('')
    await type('https://github.com/owner/re')
    for (const init of [{ isComposing: true }, { keyCode: 229 }]) {
      repoInput().dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, ...init })
      )
      await tick()
    }
    expect(repoCalls()).toEqual([])
    expect(hint()).toEqual([])
  })

  it('案内行は role=status で、入力欄の aria-describedby から参照される', async () => {
    render('')
    await type('foo/bar/baz')
    await blur()
    const el = target.querySelector<HTMLElement>('#repo-hint')!
    expect(el.getAttribute('role')).toBe('status')
    expect(el.getAttribute('aria-live')).toBe('polite')
    expect(repoInput().getAttribute('aria-describedby')).toBe('repo-hint')
  })

  it('前後の空白は除いて確定する', async () => {
    render('')
    await type('  https://github.com/owner/repo  ')
    await blur()
    expect(repoCalls()).toEqual([{ repoName: 'https://github.com/owner/repo' }])
  })

  it('URL でない owner/repo は、打った形のまま書く（読みの互換 R1。URL への書き換えは R2）', async () => {
    render('')
    await type('Owner/Repo')
    await blur()
    expect(repoCalls()).toEqual([{ repoName: 'Owner/Repo' }])
  })

  it('変わっていなければ書かない', async () => {
    render('owner/repo')
    await type('owner/repo')
    await blur()
    expect(repoCalls()).toEqual([])
  })

  it('認識できない値は書かず、欄に残して案内を出す（入力中は案内を出さない）', async () => {
    render('owner/repo')
    await type('https://github.com/owner/repo/tree/main')
    expect(hint()).toEqual([])
    await blur()
    expect(repoCalls()).toEqual([])
    expect(repoInput().value).toBe('https://github.com/owner/repo/tree/main')
    expect(hint()).toEqual(['settings.sync.unrecognizedUrl'])
  })

  it('未対応のホストは書かず、専用の案内を出す', async () => {
    render('')
    await type('https://git.example.com/owner/repo')
    await blur()
    expect(repoCalls()).toEqual([])
    expect(hint()).toEqual(['settings.sync.unsupportedHost'])
  })

  it('認証情報つきの URL は、設定にも履歴にも一度も書かない', async () => {
    render('')
    await type('https://user:ghp_SECRET@github.com/owner/repo')
    await blur()
    expect(onChange).not.toHaveBeenCalled()
    expect(hint()).toEqual(['settings.sync.credentialsInUrl'])
  })

  it('空にしたら空を書く', async () => {
    render('owner/repo', ['owner/repo'])
    await type('')
    await blur()
    expect(repoCalls()).toEqual([{ repoName: '' }])
  })

  it('入力中のまま閉じても（blur が来なくても）確定する', async () => {
    render('')
    await type('https://github.com/owner/repo')
    unmount(comp)
    expect(repoCalls()).toEqual([{ repoName: 'https://github.com/owner/repo' }])
  })

  it('履歴には、保存キーが同じリポを重ねて足さない', async () => {
    render('owner/repo', ['owner/repo'])
    await type('https://github.com/owner/repo.git')
    await blur()
    const historyCalls = onChange.mock.calls.map((c) => c[0]).filter((p) => 'repoHistory' in p)
    expect(historyCalls).toEqual([])
  })

  it('履歴に無い別のリポは先頭に足す', async () => {
    render('owner/repo', ['owner/repo'])
    await type('https://github.com/owner/other')
    await blur()
    const historyCalls = onChange.mock.calls.map((c) => c[0]).filter((p) => 'repoHistory' in p)
    expect(historyCalls).toEqual([
      { repoHistory: ['https://github.com/owner/other', 'owner/repo'] },
    ])
  })

  it('リポを開くリンクは、URL（旧形式は GitHub の URL）を開く。認識できない値では出さない', async () => {
    render('owner/repo')
    expect(target.querySelector<HTMLAnchorElement>('.repo-link-button')?.href).toBe(
      'https://github.com/owner/repo'
    )
    unmount(comp)
    render('owner/repo/')
    expect(target.querySelector('.repo-link-button')).toBeNull()
    expect(hint()).toEqual(['settings.sync.unrecognizedUrl'])
  })
})

describe('GitLab の URL の確定（#384・設計書 §3.1）', () => {
  it('スキームなし・ホストの大文字・.git は、https と小文字のホストに整えて書く（パスの大文字小文字は保つ）', async () => {
    render('')
    await type('GitLab.com/G/Sub/P.git')
    await blur()
    expect(repoCalls()).toEqual([{ repoName: 'https://gitlab.com/G/Sub/P' }])
    expect(repoInput().value).toBe('https://gitlab.com/G/Sub/P')
  })

  it('`/-/` 以降・クエリ・フラグメントは落として、プロジェクトの URL を書く', async () => {
    render('')
    await type('https://gitlab.com/g/p/-/tree/main?x=1#y')
    await blur()
    expect(repoCalls()).toEqual([{ repoName: 'https://gitlab.com/g/p' }])
  })

  it('認証情報つきの GitLab の URL は、設定にも履歴にも一度も書かない', async () => {
    render('')
    await type('https://oauth2:glpat-SECRET@gitlab.com/g/p')
    await blur()
    expect(onChange).not.toHaveBeenCalled()
    expect(hint()).toEqual(['settings.sync.credentialsInUrl'])
  })

  it('1 階層だけの GitLab の URL は書かず、未認識の案内を出す', async () => {
    render('')
    await type('https://gitlab.com/p')
    await blur()
    expect(repoCalls()).toEqual([])
    expect(hint()).toEqual(['settings.sync.unrecognizedUrl'])
  })

  it('www.gitlab.com は書かず、未対応のホストの案内を出す', async () => {
    render('')
    await type('https://www.gitlab.com/g/p')
    await blur()
    expect(repoCalls()).toEqual([])
    expect(hint()).toEqual(['settings.sync.unsupportedHost'])
  })

  it('リポを開くリンクは、GitLab のプロジェクトの URL を開く', async () => {
    render('https://gitlab.com/g/sub/p')
    expect(target.querySelector<HTMLAnchorElement>('.repo-link-button')?.href).toBe(
      'https://gitlab.com/g/sub/p'
    )
  })

  it('履歴から GitLab の URL を選ぶと確定する', async () => {
    render('https://github.com/o/r', ['https://github.com/o/r', 'https://gitlab.com/g/p'])
    target.querySelector<HTMLButtonElement>('.dropdown-toggle')!.click()
    await tick()
    const item = Array.from(
      target.querySelectorAll<HTMLButtonElement>('.dropdown-item-select')
    ).find((b) => b.textContent?.trim() === 'https://gitlab.com/g/p')!
    item.click()
    await tick()
    expect(repoCalls()).toEqual([{ repoName: 'https://gitlab.com/g/p' }])
    expect(repoInput().value).toBe('https://gitlab.com/g/p')
  })
})
