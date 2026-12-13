// @vitest-environment jsdom
/**
 * MediaOptimizeToggle（#384）: 表示中に同期先（GitLab のプロジェクト・トークン）が変わったら容量を読み直す。
 * ほかの設定の変更（画像の最適化の切り替え）では読み直さない。同期先の判定は本物の `getSyncTarget`。
 * 表示中の変更は 500ms 止まってから読む（途中までのトークンで通信しない）。開いたときはすぐ読む。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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
/** 表示中の変更の読み直しの待ち（コンポーネントの RELOAD_DELAY_MS）を過ぎるまで進める */
async function settle() {
  await flush()
  vi.advanceTimersByTime(500)
  await flush()
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
})

afterEach(() => {
  if (comp) unmount(comp)
  comp = null
  vi.mocked(mediaLibrary.readMediaRepositorySize).mockClear()
  vi.unstubAllGlobals()
  vi.useRealTimers()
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
    await settle()
    expect(read).toHaveBeenCalledTimes(1)
    expect(note()).toBe('settings.gitlab.mediaHistoryNote:1.0 KB')

    props.settings = { ...props.settings, mediaOptimizeImages: false }
    await settle()
    expect(read).toHaveBeenCalledTimes(1)

    props.settings = { ...props.settings, gitlabToken: 'glpat-b' }
    await settle()
    expect(read).toHaveBeenCalledTimes(2)
    expect(note()).toBe('settings.gitlab.mediaHistoryNote:2.0 KB')

    props.settings = { ...props.settings, repoName: 'https://gitlab.com/g/q' }
    await settle()
    expect(read).toHaveBeenCalledTimes(3)
  })

  it('トークンを 1 文字ずつ打つ間は読まず、止まってから最後のトークンで 1 回だけ読む', async () => {
    const props = $state({
      settings: {
        token: '',
        gitlabToken: 'glpat-a',
        repoName: 'https://gitlab.com/g/p',
      } as Settings,
      onSettingsChange: () => {},
    })
    comp = mount(MediaOptimizeToggle, { target, props })
    await flush()
    const read = vi.mocked(mediaLibrary.readMediaRepositorySize)
    // 開いたときはすぐ読む
    expect(read).toHaveBeenCalledTimes(1)

    for (const token of ['g', 'gl', 'glp', 'glpat-', 'glpat-b']) {
      props.settings = { ...props.settings, gitlabToken: token }
      await flush()
      vi.advanceTimersByTime(200)
      await flush()
    }
    expect(read).toHaveBeenCalledTimes(1)
    expect(note()).toBe('settings.gitlab.mediaHistoryNoteNoSize')

    await settle()
    expect(read).toHaveBeenCalledTimes(2)
    expect(read.mock.calls[1][0].gitlabToken).toBe('glpat-b')
    expect(note()).toBe('settings.gitlab.mediaHistoryNote:2.0 KB')
  })
})

describe('読み直しの順序と、読まない場面', () => {
  it('古い同期先の応答が後から届いても、新しい同期先の表示を上書きしない', async () => {
    const read = vi.mocked(mediaLibrary.readMediaRepositorySize)
    const pending: Record<string, (n: number) => void> = {}
    read.mockImplementation(
      (s: Settings) =>
        new Promise<number | null>((resolve) => {
          pending[s.gitlabToken!] = resolve
        })
    )
    const props = $state({
      settings: {
        token: '',
        gitlabToken: 'glpat-a',
        repoName: 'https://gitlab.com/g/p',
      } as Settings,
      onSettingsChange: () => {},
    })
    comp = mount(MediaOptimizeToggle, { target, props })
    await flush()
    props.settings = { ...props.settings, gitlabToken: 'glpat-b' }
    await settle()
    expect(read).toHaveBeenCalledTimes(2)
    // 新しい応答（b）が先、古い応答（a）が後に届く
    pending['glpat-b'](2048)
    await flush()
    pending['glpat-a'](1024)
    await flush()
    expect(note()).toBe('settings.gitlab.mediaHistoryNote:2.0 KB')
    read.mockReset()
    read.mockImplementation(async (s: Settings) => (s.gitlabToken === 'glpat-b' ? 2048 : 1024))
  })

  it('GitLab → GitHub に変えると一言が消え、容量は読まない', async () => {
    const props = $state({
      settings: {
        token: 't',
        gitlabToken: 'glpat-a',
        repoName: 'https://gitlab.com/g/p',
      } as Settings,
      onSettingsChange: () => {},
    })
    comp = mount(MediaOptimizeToggle, { target, props })
    await flush()
    const read = vi.mocked(mediaLibrary.readMediaRepositorySize)
    expect(read).toHaveBeenCalledTimes(1)
    expect(note()).not.toBeNull()
    props.settings = { ...props.settings, repoName: 'https://github.com/o/r' }
    await settle()
    expect(note()).toBeNull()
    expect(read).toHaveBeenCalledTimes(1)
  })

  it('読み直しの待ちの間に画面を閉じたら（unmount）、あとで時間が来ても読まない', async () => {
    const props = $state({
      settings: {
        token: '',
        gitlabToken: 'glpat-a',
        repoName: 'https://gitlab.com/g/p',
      } as Settings,
      onSettingsChange: () => {},
    })
    comp = mount(MediaOptimizeToggle, { target, props })
    await flush()
    const read = vi.mocked(mediaLibrary.readMediaRepositorySize)
    expect(read).toHaveBeenCalledTimes(1)
    props.settings = { ...props.settings, gitlabToken: 'glpat-b' }
    await flush()
    vi.advanceTimersByTime(200)
    unmount(comp)
    comp = null
    vi.advanceTimersByTime(1000)
    await flush()
    expect(read).toHaveBeenCalledTimes(1)
  })

  it('GitLab で gitlabToken が空なら、通信せずに数字なしの文', async () => {
    const actual = await vi.importActual<typeof import('../../lib/api/media-library')>(
      '../../lib/api/media-library'
    )
    const read = vi.mocked(mediaLibrary.readMediaRepositorySize)
    read.mockImplementationOnce(actual.readMediaRepositorySize)
    const fetchSpy = vi.fn(async () => new Response(null, { status: 500 }))
    vi.stubGlobal('fetch', fetchSpy)
    const props = $state({
      settings: { token: 't', gitlabToken: '', repoName: 'https://gitlab.com/g/p' } as Settings,
      onSettingsChange: () => {},
    })
    comp = mount(MediaOptimizeToggle, { target, props })
    await flush()
    expect(note()).toBe('settings.gitlab.mediaHistoryNoteNoSize')
    expect(fetchSpy).not.toHaveBeenCalled()
  })
})
