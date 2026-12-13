// @vitest-environment jsdom
/**
 * 設定画面のトークンのリンクのアンカーと、手順書の「2.」の見出しの突き合わせ（#384 PR 12b・設計書 §4.14）。
 *
 * 画面の href の `#` 以降が、`docs/user-guide/{ja,en}/{gitlab,github}-setup.md` の `## 2.` の見出しから GitHub の規則で
 * 作ったアンカーと一致すること。見出しを書き換えたのに画面を直し忘れると、リンクが節の頭に飛ばなくなる。
 */
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { githubSlug, headingsOf, readText } from '../../lib/__tests__/markdown-anchors'

vi.mock('svelte', async () => await import('../../../node_modules/svelte/src/index-client.js'))
const { mount, unmount, tick } = await import('svelte')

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

const GUIDE = resolve(dirname(fileURLToPath(import.meta.url)), '../../../docs/user-guide')

let target: HTMLElement
let comp: ReturnType<typeof mount> | undefined

beforeEach(() => {
  target = document.createElement('div')
  document.body.appendChild(target)
})
afterEach(() => {
  if (comp) unmount(comp)
  comp = undefined
  target.remove()
  lang.value = 'en'
})

/** 画面のトークンのリンクの `#` 以降（デコード済み） */
async function tokenAnchor(repoName: string): Promise<{ file: string; anchor: string }> {
  comp = mount(GitHubSettings, {
    target,
    props: {
      settings: { token: '', repoName, repoHistory: [] } as any,
      onSettingsChange: () => {},
      onTestConnection: () => {},
    },
  })
  await tick()
  const href = target.querySelector<HTMLAnchorElement>('.help-icon')!.href
  const [path, hash] = decodeURIComponent(href).split('#')
  return { file: path.split('/').slice(-2).join('/'), anchor: hash }
}

/** 手順書の `## 2.` の見出しのアンカー */
function sectionTwoAnchor(file: string): string {
  const heading = headingsOf(readText(join(GUIDE, file))).find(
    (h) => h.level === 2 && h.text.startsWith('2.')
  )
  expect(heading, `${file} に「## 2.」の見出しがある`).toBeDefined()
  return githubSlug(heading!.text)
}

describe('トークンのリンクのアンカーと手順書の「2.」の見出し', () => {
  it.each([
    ['ja', 'https://gitlab.com/g/p', 'ja/gitlab-setup.md'],
    ['en', 'https://gitlab.com/g/p', 'en/gitlab-setup.md'],
    ['ja', 'https://github.com/a/b', 'ja/github-setup.md'],
    ['en', 'https://github.com/a/b', 'en/github-setup.md'],
  ])('%s・%s → %s', async (locale, repoName, file) => {
    lang.value = locale
    const link = await tokenAnchor(repoName)
    expect(link.file).toBe(file)
    expect(link.anchor).toBe(sectionTwoAnchor(file))
  })
})
