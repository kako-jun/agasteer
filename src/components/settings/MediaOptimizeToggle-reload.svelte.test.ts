// @vitest-environment jsdom
/**
 * MediaOptimizeToggle（#384）: 表示中に同期先（GitLab のプロジェクト・トークン）が変わったら容量を読み直す。
 * ほかの設定の変更（画像の最適化の切り替え）では読み直さない。同期先の判定は本物の `getSyncTarget`。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Settings } from '../../lib/types'

vi.mock('svelte', async () => await import('../../../node_modules/svelte/src/index-client.js'))
const { mount, unmount, tick } = await import('svelte')

vi.mock('../../lib/api/media-library', () => ({
  readMediaRepositorySize: vi.fn(async (s: Settings) =>
    s.gitlabToken === 'glpat-b' ? 2048 : 1024
  ),
}))
vi.mock('../../lib/i18n', () => ({
  _: {
    subscribe(run: (t: (key: string, o?: { values?: { size?: string } }) => string) => void) {
      run((key, o) => (o?.values ? `${key}:${o.values.size}` : key))
      return () => {}
    },
  },
}))

const mediaLibrary = await import('../../lib/api/media-library')
const { default: MediaOptimizeToggle } = await import('./MediaOptimizeToggle.svelte')

let comp: ReturnType<typeof mount> | null = null
const target = document.createElement('div')
document.body.appendChild(target)

async function flush() {
  for (let i = 0; i < 3; i++) {
    await Promise.resolve()
    await tick()
  }
}
const note = () => target.querySelector('.media-history-note')?.textContent?.trim() ?? null

afterEach(() => {
  if (comp) unmount(comp)
  comp = null
})

describe('表示中の同期先の変更', () => {
  it('GitHub → GitLab → 別のプロジェクト・トークンで読み直し、最適化の切り替えでは読まない', async () => {
    const props = $state({
      settings: {
        token: 't',
        gitlabToken: 'glpat-a',
        repoName: 'https://github.com/o/r',
      } as Settings,
      onSettingsChange: () => {},
    })
    comp = mount(MediaOptimizeToggle, { target, props })
    await flush()
    const read = vi.mocked(mediaLibrary.readMediaRepositorySize)
    expect(read).not.toHaveBeenCalled()
    expect(note()).toBeNull()

    props.settings = { ...props.settings, repoName: 'https://gitlab.com/g/p' }
    await flush()
    expect(read).toHaveBeenCalledTimes(1)
    expect(note()).toBe('settings.gitlab.mediaHistoryNote:1.0 KB')

    props.settings = { ...props.settings, mediaOptimizeImages: false }
    await flush()
    expect(read).toHaveBeenCalledTimes(1)

    props.settings = { ...props.settings, gitlabToken: 'glpat-b' }
    await flush()
    expect(read).toHaveBeenCalledTimes(2)
    expect(note()).toBe('settings.gitlab.mediaHistoryNote:2.0 KB')

    props.settings = { ...props.settings, repoName: 'https://gitlab.com/g/q' }
    await flush()
    expect(read).toHaveBeenCalledTimes(3)
  })
})
