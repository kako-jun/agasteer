// @vitest-environment jsdom
/**
 * GitHubSettings（#341）: トークン入力の表示・非表示ボタン
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('svelte', async () => await import('../../../node_modules/svelte/src/index-client.js'))
const { mount, unmount, tick } = await import('svelte')

/** 画面の言語（テストごとに切り替える。手順書のリンクの言語の確認に使う） */
const lang = vi.hoisted(() => ({ value: 'en' }))
vi.mock('../../lib/i18n', () => ({
  _: {
    subscribe(run: (t: (key: string) => string) => void) {
      run((key) => key)
      return () => {}
    },
  },
  locale: {
    subscribe(run: (v: string) => void) {
      run(lang.value)
      return () => {}
    },
  },
}))

const { default: GitHubSettings } = await import('./GitHubSettings.svelte')

let target: HTMLElement
let comp: ReturnType<typeof mount> | undefined

/** マウント中のものだけを外す（二重に unmount して svelte の警告を出さない） */
function unmountComp() {
  if (comp) unmount(comp)
  comp = undefined
}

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
  unmountComp()
  target.remove()
  vi.restoreAllMocks()
  lang.value = 'en'
})

describe('トークンの表示切替', () => {
  it('押すたびに password / text が切り替わり、ラベルとタイトルが追従する', async () => {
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
    unmountComp()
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

describe('同期先ごとの見出しとトークン欄（#384・設計書 §3.3）', () => {
  function renderWith(settings: Record<string, unknown>, onSettingsChange = vi.fn()) {
    comp = mount(GitHubSettings, {
      target,
      props: {
        settings: { repoHistory: [], ...settings } as any,
        onSettingsChange,
        onTestConnection: () => {},
      },
    })
    return onSettingsChange
  }
  const heading = () => target.querySelector('h3')!.textContent

  it('URL が未入力なら中立の見出し。トークン欄は無効で、先に URL を入れる案内を出す（GitHub の利用者にも見える変化）', async () => {
    renderWith({ token: '', repoName: '' })
    await tick()
    expect(heading()).toBe('settings.sync.title')
    const el = target.querySelector<HTMLInputElement>('#github-token')!
    expect(el.disabled).toBe(true)
    expect(el.getAttribute('aria-describedby')).toBe('token-hint')
    expect(target.querySelector('#token-hint')!.textContent?.trim()).toBe(
      'settings.sync.enterUrlFirst'
    )
  })

  it('GitHub の URL なら GitHub の見出しと token の欄', async () => {
    renderWith({ token: 'ghp_x', gitlabToken: 'glpat-y', repoName: 'https://github.com/a/b' })
    await tick()
    expect(heading()).toBe('settings.github.title')
    expect(input().value).toBe('ghp_x')
    expect(input().placeholder).toBe('settings.github.tokenPlaceholder')
    expect(target.querySelector<HTMLInputElement>('#repo-name')!.placeholder).toBe(
      'settings.github.repoPlaceholder'
    )
  })

  it('GitLab の URL なら gitlabToken の欄。打った値は gitlabToken に書く', async () => {
    const onChange = renderWith({
      token: 'ghp_x',
      gitlabToken: 'glpat-y',
      repoName: 'https://gitlab.com/g/sub/p',
    })
    await tick()
    expect(heading()).toBe('settings.github.title')
    const gl = target.querySelector<HTMLInputElement>('#gitlab-token')!
    expect(target.querySelector('#github-token')).toBeNull()
    expect(gl.value).toBe('glpat-y')
    expect(gl.placeholder).toBe('settings.gitlab.tokenPlaceholder')
    // リポジトリ欄の例も GitLab の形（§3.4。#384 PR 12b）
    expect(target.querySelector<HTMLInputElement>('#repo-name')!.placeholder).toBe(
      'settings.gitlab.repoPlaceholder'
    )
    expect(target.querySelector(`label[for="gitlab-token"]`)).not.toBeNull()
    gl.value = 'glpat-z'
    gl.dispatchEvent(new Event('input', { bubbles: true }))
    expect(onChange).toHaveBeenCalledWith({ gitlabToken: 'glpat-z' })
  })
})

describe('認識前のトークン欄（#384・設計書 §3.3）', () => {
  function renderWith(settings: Record<string, unknown>, onSettingsChange = vi.fn()) {
    comp = mount(GitHubSettings, {
      target,
      props: {
        settings: { repoHistory: [], ...settings } as any,
        onSettingsChange,
        onTestConnection: () => {},
      },
    })
    return onSettingsChange
  }

  it('未認識の値（保存済み）でも無効になり、案内を出す', async () => {
    renderWith({ token: '', repoName: 'https://example.com/a/b' })
    await tick()
    expect(target.querySelector<HTMLInputElement>('#github-token')!.disabled).toBe(true)
    expect(target.querySelector('#token-hint')).not.toBeNull()
  })

  it('GitHub・GitLab と認識していれば有効で、案内は出ない（既存の GitHub の利用者の画面は変わらない）', async () => {
    for (const repoName of ['a/b', 'https://github.com/a/b', 'https://gitlab.com/g/p']) {
      renderWith({ token: 'ghp_x', gitlabToken: 'glpat-y', repoName })
      await tick()
      const el = target.querySelector<HTMLInputElement>('#github-token, #gitlab-token')!
      expect(el.disabled).toBe(false)
      expect(target.querySelector('#token-hint')).toBeNull()
      if (repoName.startsWith('https://gitlab.com/')) {
        // GitLab のときだけ、トークンの説明の 1 行を出して欄から参照する（§3.3 の 4。#384 PR 12b）
        expect(el.getAttribute('aria-describedby')).toBe('gitlab-token-note')
        expect(target.querySelector('#gitlab-token-note')?.textContent).toBe(
          'settings.gitlab.tokenNote'
        )
      } else {
        expect(el.hasAttribute('aria-describedby')).toBe(false)
        expect(target.querySelector('#gitlab-token-note')).toBeNull()
      }
      unmountComp()
    }
  })

  it('保存済みのトークンは消さず伏せたまま出し、目・コピーのボタンは出さない', async () => {
    const onChange = renderWith({ token: 'ghp_saved', repoName: '' })
    await tick()
    const el = target.querySelector<HTMLInputElement>('#github-token')!
    expect(el.value).toBe('ghp_saved')
    expect(el.type).toBe('password')
    expect(eye()).toBeNull()
    expect(copy()).toBeUndefined()
    expect(onChange).not.toHaveBeenCalledWith(expect.objectContaining({ token: '' }))
  })
})

describe('コピー・目のボタンは表示中の欄の値で決まる（#384）', () => {
  function renderWith(settings: Record<string, unknown>) {
    comp = mount(GitHubSettings, {
      target,
      props: {
        settings: { repoHistory: [], ...settings } as any,
        onSettingsChange: () => {},
        onTestConnection: () => {},
      },
    })
  }

  it('GitLab の URL で GitHub の token だけがあれば、目もコピーも出ない', async () => {
    renderWith({ token: 'ghp_x', repoName: 'https://gitlab.com/g/p' })
    await tick()
    expect(eye()).toBeNull()
    expect(copy()).toBeUndefined()
  })

  it('GitLab の URL で gitlabToken があれば、コピーは glpat- だけを書く', async () => {
    const write = vi.fn(async (_t: string) => {})
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: write },
      configurable: true,
    })
    renderWith({ token: 'ghp_x', gitlabToken: 'glpat-y', repoName: 'https://gitlab.com/g/p' })
    await tick()
    expect(eye()).not.toBeNull()
    copy()!.click()
    await tick()
    expect(write).toHaveBeenCalledTimes(1)
    expect(write).toHaveBeenCalledWith('glpat-y')
  })

  it('GitHub の URL で gitlabToken だけがあれば、目もコピーも出ない', async () => {
    renderWith({ token: '', gitlabToken: 'glpat-y', repoName: 'https://github.com/a/b' })
    await tick()
    expect(eye()).toBeNull()
    expect(copy()).toBeUndefined()
  })
})

describe('手順書のリンク（#384）', () => {
  const BASE = 'https://github.com/kako-jun/agasteer/blob/main/docs/user-guide'
  function links(repoName: string) {
    comp = mount(GitHubSettings, {
      target,
      props: {
        settings: { token: '', repoName, repoHistory: [] } as any,
        onSettingsChange: () => {},
        onTestConnection: () => {},
      },
    })
    return Array.from(target.querySelectorAll<HTMLAnchorElement>('.help-icon')).map((a) => a.href)
  }

  it('GitLab ならトークン・リポの 2 つとも gitlab-setup.md（トークンは「2.」の節のアンカー）', async () => {
    const [token, repo] = links('https://gitlab.com/g/p')
    expect(token).toBe(`${BASE}/en/gitlab-setup.md#2-create-a-personal-access-token`)
    expect(repo).toBe(`${BASE}/en/gitlab-setup.md`)
  })

  it('日本語の画面: GitLab は日本語の手順書の「2.」の節', async () => {
    lang.value = 'ja'
    const [token, repo] = links('https://gitlab.com/g/p')
    expect(decodeURIComponent(token)).toBe(
      `${BASE}/ja/gitlab-setup.md#2-personal-access-token-を作る`
    )
    expect(repo).toBe(`${BASE}/ja/gitlab-setup.md`)
  })

  it.each(['https://github.com/a/b', ''])(
    '日本語の画面: GitHub と未入力（%j）は今と同じ日本語の github-setup.md の節',
    async (repoName) => {
      lang.value = 'ja'
      const [token, repo] = links(repoName)
      expect(decodeURIComponent(token)).toBe(
        `${BASE}/ja/github-setup.md#2-personal-access-tokenを取得する`
      )
      expect(repo).toBe(`${BASE}/ja/github-setup.md`)
    }
  )

  it.each(['https://github.com/a/b', ''])(
    'GitHub と未入力（%j）は今と同じ github-setup.md と、トークンの節のアンカー',
    async (repoName) => {
      const [token, repo] = links(repoName)
      expect(token).toBe(`${BASE}/en/github-setup.md#2-obtain-a-personal-access-token`)
      expect(repo).toBe(`${BASE}/en/github-setup.md`)
    }
  )
})

describe('トークンの説明の 1 行とリポジトリ欄の例（#384 PR 12b・設計書 §3.3）', () => {
  const tokenInput = () => target.querySelector<HTMLInputElement>('#github-token, #gitlab-token')!
  const repoPlaceholder = () => target.querySelector<HTMLInputElement>('#repo-name')!.placeholder

  it.each(['', 'https://example.com/a/b'])(
    '同期先が決まらない（%j）: 説明の 1 行は出さず、欄は先に URL を入れる案内を参照し、例は GitHub の形',
    async (repoName) => {
      comp = mount(GitHubSettings, {
        target,
        props: {
          settings: { token: '', gitlabToken: 'glpat-y', repoName, repoHistory: [] } as any,
          onSettingsChange: () => {},
          onTestConnection: () => {},
        },
      })
      await tick()
      expect(target.querySelector('#gitlab-token-note')).toBeNull()
      expect(tokenInput().getAttribute('aria-describedby')).toBe('token-hint')
      expect(repoPlaceholder()).toBe('settings.github.repoPlaceholder')
    }
  )

  it('GitLab ↔ GitHub を行き来すると、説明の 1 行・欄の参照・例が追従する', async () => {
    const { state, set, get } =
      await import('../../../node_modules/svelte/src/internal/client/index.js')
    const mk = (repoName: string) =>
      ({ token: 'ghp_x', gitlabToken: 'glpat-y', repoName, repoHistory: [] }) as any
    const cur = state(mk('https://gitlab.com/g/p'))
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
    const expectGitLab = () => {
      expect(target.querySelector('#gitlab-token-note')?.textContent).toBe(
        'settings.gitlab.tokenNote'
      )
      expect(tokenInput().id).toBe('gitlab-token')
      expect(tokenInput().getAttribute('aria-describedby')).toBe('gitlab-token-note')
      expect(repoPlaceholder()).toBe('settings.gitlab.repoPlaceholder')
    }
    const expectGitHub = () => {
      expect(target.querySelector('#gitlab-token-note')).toBeNull()
      expect(tokenInput().id).toBe('github-token')
      expect(tokenInput().hasAttribute('aria-describedby')).toBe(false)
      expect(repoPlaceholder()).toBe('settings.github.repoPlaceholder')
    }
    await tick()
    expectGitLab()
    set(cur, mk('https://github.com/a/b'))
    await tick()
    expectGitHub()
    set(cur, mk('https://gitlab.com/g/p'))
    await tick()
    expectGitLab()
  })
})
