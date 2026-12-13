// @vitest-environment jsdom
/**
 * MediaOptimizeToggle（#383 PR 11b、設計書 E-1）: 同期先が GitLab のときだけ、削除したメディアも容量に残る
 * ことを一言添える。容量は開いたときに読み、読めなければ数字なしの文。GitHub のときは何も足さず、通信もしない。
 *
 * 同期先の判定（`getSyncTarget`）は差し替える（表示中の同期先の変更は MediaOptimizeToggle-reload.svelte.test.ts）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Settings } from '../../lib/types'

vi.mock('svelte', async () => await import('../../../node_modules/svelte/src/index-client.js'))
const { mount, unmount, tick } = await import('svelte')

const state = vi.hoisted(() => ({
  provider: 'github' as 'github' | 'gitlab',
  size: null as null | (() => Promise<number | null>),
}))

vi.mock('../../lib/sync/sync-target', () => ({
  getSyncTarget: vi.fn(() => ({ provider: state.provider })),
}))

vi.mock('../../lib/api/media-library', () => ({
  readMediaRepositorySize: vi.fn(() => (state.size ? state.size() : Promise.resolve(null))),
}))

vi.mock('../../lib/i18n', () => ({
  _: {
    subscribe(
      run: (t: (key: string, opts?: { values?: Record<string, unknown> }) => string) => void
    ) {
      run((key, opts) =>
        opts?.values
          ? `${key}{${Object.entries(opts.values)
              .map(([k, v]) => `${k}=${v}`)
              .join(',')}}`
          : key
      )
      return () => {}
    },
  },
}))

const mediaLibrary = await import('../../lib/api/media-library')
const { default: MediaOptimizeToggle } = await import('./MediaOptimizeToggle.svelte')

const SETTINGS = { token: '', repoName: 'owner/repo' } as Settings

let target: HTMLElement
let comp: ReturnType<typeof mount> | null = null

function render() {
  comp = mount(MediaOptimizeToggle, {
    target,
    props: { settings: { ...SETTINGS }, onSettingsChange: () => {} },
  })
}

async function flush() {
  for (let i = 0; i < 3; i++) {
    await Promise.resolve()
    await tick()
  }
}

function note(): string | null {
  return target.querySelector('.media-history-note')?.textContent?.trim() ?? null
}

beforeEach(() => {
  target = document.createElement('div')
  document.body.appendChild(target)
  state.provider = 'github'
  state.size = null
  vi.mocked(mediaLibrary.readMediaRepositorySize).mockClear()
})

afterEach(() => {
  if (comp) unmount(comp)
  comp = null
  target.remove()
})

describe('MediaOptimizeToggle の GitLab の一言', () => {
  it('同期先が GitHub なら何も足さず、容量も読まない', async () => {
    render()
    await flush()
    expect(note()).toBeNull()
    expect(mediaLibrary.readMediaRepositorySize).not.toHaveBeenCalled()
  })

  it('GitLab で容量が読めれば、目安の数字つき（開いたときに 1 回だけ読む）', async () => {
    state.provider = 'gitlab'
    state.size = async () => 3 * 1024 * 1024
    render()
    await flush()
    expect(note()).toBe('settings.gitlab.mediaHistoryNote{size=3.0 MB}')
    expect(mediaLibrary.readMediaRepositorySize).toHaveBeenCalledTimes(1)
  })

  it('容量が 1 GiB 以上なら GB で出す（「10240 MB」にしない）', async () => {
    state.provider = 'gitlab'
    state.size = async () => 10 * 1024 * 1024 * 1024
    render()
    await flush()
    expect(note()).toBe('settings.gitlab.mediaHistoryNote{size=10 GB}')
  })

  it('GitLab で容量が読めなければ、数字なしの文', async () => {
    state.provider = 'gitlab'
    render()
    expect(note()).toBe('settings.gitlab.mediaHistoryNoteNoSize')
    await flush()
    expect(note()).toBe('settings.gitlab.mediaHistoryNoteNoSize')
    expect(mediaLibrary.readMediaRepositorySize).toHaveBeenCalledTimes(1)
  })
})

describe('MediaOptimizeToggle の容量の境目', () => {
  it('容量が 0 なら「0 B」の数字つき（null と取り違えて数字なしにしない）', async () => {
    state.provider = 'gitlab'
    state.size = async () => 0
    render()
    await flush()
    expect(note()).toBe('settings.gitlab.mediaHistoryNote{size=0 B}')
  })

  it('読み終わる前に閉じたら書き込まず、エラーも出さない', async () => {
    state.provider = 'gitlab'
    let resolveSize!: (size: number | null) => void
    state.size = () =>
      new Promise<number | null>((resolve) => {
        resolveSize = resolve
      })
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    render()
    await flush()
    expect(note()).toBe('settings.gitlab.mediaHistoryNoteNoSize')
    unmount(comp!)
    comp = null
    resolveSize(5 * 1024)
    await flush()
    expect(target.querySelector('.media-history-note')).toBeNull()
    expect(errorSpy).not.toHaveBeenCalled()
    errorSpy.mockRestore()
  })
})
