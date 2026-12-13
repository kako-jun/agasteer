// @vitest-environment jsdom
/**
 * Push/Pull のボタンのアイコン（#384・設計書 §3.5）。
 * 同期先が GitLab のときだけ Octocat を tanuki に入れ替え、枠（viewBox 900×512）は変えない。
 * 読み上げ（aria-label）は同期先名を差し込む。i18n は本物（`setI18nProvider` で同期先を切り替える）。
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

vi.mock('svelte', async () => await import('../../../node_modules/svelte/src/index-client.js'))
const { mount, unmount, tick } = await import('svelte')

const { initI18n } = await import('../../lib/i18n')
const { setI18nProvider } = await import('../../lib/i18n/provider-name')
const { default: OctocatPushIcon } = await import('./OctocatPushIcon.svelte')
const { default: OctocatPullIcon } = await import('./OctocatPullIcon.svelte')

/** Octocat の頭の輪郭の書き出し（Push は +400 ずらした位置） */
const OCTOCAT_PUSH = 'M859.36,165'
const OCTOCAT_PULL = 'M459.36,165'

let target: HTMLElement
let comp: ReturnType<typeof mount> | null = null

beforeAll(async () => {
  await initI18n('en')
})

afterEach(() => {
  if (comp) unmount(comp)
  comp = null
  target?.remove()
  setI18nProvider(null)
})

function render(Icon: typeof OctocatPushIcon) {
  target = document.createElement('div')
  document.body.appendChild(target)
  comp = mount(Icon, { target })
  return target.querySelector('svg')!
}
const paths = (svg: SVGElement) => Array.from(svg.querySelectorAll('path'))
const tanuki = (svg: SVGElement) => paths(svg).filter((p) => p.hasAttribute('transform'))
const hasOctocat = (svg: SVGElement, head: string) =>
  paths(svg).some((p) => p.getAttribute('d')!.startsWith(head))

describe.each([
  ['Push', OctocatPushIcon, OCTOCAT_PUSH, 'Push to GitLab', 'Push to GitHub'],
  ['Pull', OctocatPullIcon, OCTOCAT_PULL, 'Pull from GitLab', 'Pull from GitHub'],
] as const)('%s のアイコン', (_name, Icon, head, gitlabLabel, githubLabel) => {
  it('GitLab のとき tanuki があり Octocat が無い。枠は 900×512 のまま、読み上げは GitLab', async () => {
    setI18nProvider('gitlab')
    const svg = render(Icon)
    await tick()
    expect(tanuki(svg)).toHaveLength(1)
    expect(hasOctocat(svg, head)).toBe(false)
    expect(svg.getAttribute('viewBox')).toBe('0 0 900 512')
    expect(svg.getAttribute('aria-label')).toBe(gitlabLabel)
  })

  it.each([null, 'github'] as const)(
    '同期先が %s のときは Octocat のまま、読み上げは GitHub',
    async (provider) => {
      setI18nProvider(provider)
      const svg = render(Icon)
      await tick()
      expect(tanuki(svg)).toHaveLength(0)
      expect(hasOctocat(svg, head)).toBe(true)
      expect(svg.getAttribute('viewBox')).toBe('0 0 900 512')
      expect(svg.getAttribute('aria-label')).toBe(githubLabel)
    }
  )

  it('表示中に GitLab → GitHub に戻すと Octocat に戻る', async () => {
    setI18nProvider('gitlab')
    const svg = render(Icon)
    await tick()
    expect(tanuki(svg)).toHaveLength(1)
    setI18nProvider('github')
    await tick()
    const now = target.querySelector('svg')!
    expect(tanuki(now)).toHaveLength(0)
    expect(hasOctocat(now, head)).toBe(true)
    expect(now.getAttribute('aria-label')).toBe(githubLabel)
  })
})

describe('tanuki が枠に収まる（#384・§3.5）', () => {
  /** `translate(tx ty) scale(s)` の 24 単位の図形が占める箱 */
  function boxOf(svg: SVGElement) {
    const t = tanuki(svg)[0].getAttribute('transform')!
    const m = /translate\((\S+) (\S+)\) scale\((\S+)\)/.exec(t)!
    const [tx, ty, s] = [Number(m[1]), Number(m[2]), Number(m[3])]
    return { x0: tx, x1: tx + 24 * s, y0: ty, y1: ty + 24 * s }
  }

  it('tanuki の図形は 24 単位の枠の中にある（パスの絶対座標が 0〜24）', async () => {
    setI18nProvider('gitlab')
    const svg = render(OctocatPushIcon)
    await tick()
    const d = tanuki(svg)[0].getAttribute('d')!
    // 先頭の移動（m）は絶対座標として読まれる。Simple Icons の 24×24 の枠の中
    const [, x, y] = /^m([\d.]+) ([\d.]+)/.exec(d)!
    expect(Number(x)).toBeGreaterThanOrEqual(0)
    expect(Number(x)).toBeLessThanOrEqual(24)
    expect(Number(y)).toBeGreaterThanOrEqual(0)
    expect(Number(y)).toBeLessThanOrEqual(24)
  })

  it('Push: x 437〜875・y は 512 の中（Octocat の枠 x 400〜900 の中）、矢印（x 120〜280）と重ならない', async () => {
    setI18nProvider('gitlab')
    const b = boxOf(render(OctocatPushIcon))
    expect(b.x0).toBe(437)
    expect(b.x1).toBe(875)
    expect(b.x0).toBeGreaterThanOrEqual(400)
    expect(b.x1).toBeLessThanOrEqual(900)
    expect(b.y0).toBeGreaterThanOrEqual(0)
    expect(b.y1).toBeLessThanOrEqual(512)
    // 矢印の右端（280）＋線の太さの半分（20）より右
    expect(b.x0).toBeGreaterThan(300)
  })

  it('Pull: x 37〜475・y は 512 の中、矢印（x 620〜780）と重ならない', async () => {
    setI18nProvider('gitlab')
    const b = boxOf(render(OctocatPullIcon))
    expect(b.x0).toBe(37)
    expect(b.x1).toBe(475)
    expect(b.y0).toBeGreaterThanOrEqual(0)
    expect(b.y1).toBeLessThanOrEqual(512)
    // 矢印の左端（620）−線の太さの半分（20）より左
    expect(b.x1).toBeLessThan(600)
  })

  it('svelte の tanuki のパスは、競合ダイアログの絵（ui/icons.ts の TANUKI_PATH）と同じ', async () => {
    const { GITLAB_PULL_ICON, GITLAB_PUSH_ICON } = await import('../../lib/ui/icons')
    const dOf = (svgText: string) => /<path transform="[^"]+" d="([^"]+)"/.exec(svgText)![1]
    setI18nProvider('gitlab')
    const push = tanuki(render(OctocatPushIcon))[0]
    expect(push.getAttribute('d')).toBe(dOf(GITLAB_PUSH_ICON))
    expect(push.getAttribute('transform')).toBe('translate(437 37) scale(18.25)')
    unmount(comp!)
    target.remove()
    const pull = tanuki(render(OctocatPullIcon))[0]
    expect(pull.getAttribute('d')).toBe(dOf(GITLAB_PULL_ICON))
    expect(pull.getAttribute('transform')).toBe('translate(37 37) scale(18.25)')
    expect(GITLAB_PUSH_ICON).toContain('transform="translate(437 37) scale(18.25)"')
    expect(GITLAB_PULL_ICON).toContain('transform="translate(37 37) scale(18.25)"')
  })
})
