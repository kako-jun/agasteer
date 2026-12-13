// @vitest-environment jsdom
/**
 * Push/Pull のボタンのアイコン（#384・設計書 §3.5）。
 * 同期先が GitLab のときだけ Octocat を tanuki に入れ替え、認識前は 2 つを並べる。枠（viewBox 900×512）は変えない。
 * 読み上げ（aria-label）は同期先名を差し込む。i18n は本物（`setI18nProvider` で同期先を切り替える）。
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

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

  it('同期先が github のときは Octocat のまま（変換なし）、読み上げは GitHub', async () => {
    setI18nProvider('github')
    const svg = render(Icon)
    await tick()
    expect(tanuki(svg)).toHaveLength(0)
    expect(hasOctocat(svg, head)).toBe(true)
    expect(svg.getAttribute('viewBox')).toBe('0 0 900 512')
    expect(svg.getAttribute('aria-label')).toBe(githubLabel)
    // 今の絵のまま: どの要素にも変換が付かない
    expect(svg.querySelectorAll('[transform]')).toHaveLength(0)
  })

  it('認識前（null）は Octocat と tanuki を並べ、読み上げは同期先名なし（#384 PR 12b・§3.5）', async () => {
    setI18nProvider(null)
    const svg = render(Icon)
    await tick()
    expect(tanuki(svg)).toHaveLength(1)
    expect(hasOctocat(svg, head)).toBe(true)
    expect(svg.getAttribute('viewBox')).toBe('0 0 900 512')
    expect(svg.getAttribute('aria-label')).toBe(_name)
  })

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

/**
 * 認識前の 2 つ並べ（#384 PR 12b・§3.5）。図面上で、どの図形も枠（900×512）に収まり、互いに重ならないこと。
 * 外接の箱は、パスの端点と制御点（ベジェ曲線は制御点の凸包の中にある）から求める（円弧は端点だけ。
 * どちらの絵も円弧は小さいので、箱の比べ合いの余白の中に収まる）
 */
describe('認識前の 2 つ並べが枠に収まる（#384 PR 12b・§3.5）', () => {
  type Box = { x0: number; x1: number; y0: number; y1: number }

  /** パスの端点と制御点の箱（絶対・相対の M L H V C S Q T A Z） */
  function pathBox(d: string): Box {
    const tokens = d.match(/[a-zA-Z]|-?(?:\d+\.?\d*|\.\d+)(?:e-?\d+)?/g)!
    const xs: number[] = []
    const ys: number[] = []
    let [x, y, sx, sy] = [0, 0, 0, 0]
    let cmd = ''
    let i = 0
    const num = () => Number(tokens[i++])
    const add = (px: number, py: number) => {
      xs.push(px)
      ys.push(py)
    }
    while (i < tokens.length) {
      if (/[a-zA-Z]/.test(tokens[i])) cmd = tokens[i++]
      const rel = cmd === cmd.toLowerCase()
      const C = cmd.toUpperCase()
      const ox = rel ? x : 0
      const oy = rel ? y : 0
      if (C === 'Z') {
        ;[x, y] = [sx, sy]
        continue
      }
      if (C === 'M' || C === 'L' || C === 'T') {
        ;[x, y] = [ox + num(), oy + num()]
        if (C === 'M') {
          ;[sx, sy] = [x, y]
          cmd = rel ? 'l' : 'L'
        }
      } else if (C === 'H') x = ox + num()
      else if (C === 'V') y = (rel ? y : 0) + num()
      else if (C === 'C') {
        add(ox + num(), oy + num())
        add(ox + num(), oy + num())
        ;[x, y] = [ox + num(), oy + num()]
      } else if (C === 'S' || C === 'Q') {
        add(ox + num(), oy + num())
        ;[x, y] = [ox + num(), oy + num()]
      } else if (C === 'A') {
        // 半径・回転・2 つの旗は読み飛ばし、端点だけ。旗は「1」「0」が続けて書かれることがある
        num()
        num()
        num()
        let flags = tokens[i++]
        if (flags.length === 1) flags += tokens[i++]
        else if (flags.length > 2) {
          tokens.splice(i, 0, flags.slice(2))
          flags = flags.slice(0, 2)
        }
        ;[x, y] = [ox + num(), oy + num()]
      } else throw new Error(`unsupported command ${cmd}`)
      add(x, y)
    }
    return { x0: Math.min(...xs), x1: Math.max(...xs), y0: Math.min(...ys), y1: Math.max(...ys) }
  }

  /** `translate(tx ty) scale(s)` を箱にかける（変換が無ければそのまま） */
  function transformBox(b: Box, t: string | null): Box {
    if (!t) return b
    const m = /translate\((\S+) (\S+)\)(?: scale\((\S+)\))?/.exec(t)!
    const [tx, ty, s] = [Number(m[1]), Number(m[2]), m[3] ? Number(m[3]) : 1]
    return { x0: tx + b.x0 * s, x1: tx + b.x1 * s, y0: ty + b.y0 * s, y1: ty + b.y1 * s }
  }

  function union(boxes: Box[]): Box {
    return {
      x0: Math.min(...boxes.map((b) => b.x0)),
      x1: Math.max(...boxes.map((b) => b.x1)),
      y0: Math.min(...boxes.map((b) => b.y0)),
      y1: Math.max(...boxes.map((b) => b.y1)),
    }
  }

  /** 認識前の SVG から、矢印・Octocat・tanuki の箱を取り出す（矢印は線の太さの半分 20 を足す） */
  function boxes(svg: SVGElement) {
    const octocatGroup = svg.querySelector('g:not([fill="none"])')!
    const octocat = transformBox(
      union(
        Array.from(octocatGroup.querySelectorAll('path')).map((p) => pathBox(p.getAttribute('d')!))
      ),
      octocatGroup.getAttribute('transform')
    )
    const t = tanuki(svg)[0]
    const tanukiBox = transformBox(pathBox(t.getAttribute('d')!), t.getAttribute('transform'))
    const arrowGroup = svg.querySelector('g[fill="none"]')!
    const pts: Box[] = []
    for (const l of Array.from(arrowGroup.querySelectorAll('line'))) {
      const [x1, y1, x2, y2] = ['x1', 'y1', 'x2', 'y2'].map((k) => Number(l.getAttribute(k)))
      pts.push({
        x0: Math.min(x1, x2),
        x1: Math.max(x1, x2),
        y0: Math.min(y1, y2),
        y1: Math.max(y1, y2),
      })
    }
    for (const pl of Array.from(arrowGroup.querySelectorAll('polyline'))) {
      const nums = pl.getAttribute('points')!.split(/[ ,]+/).map(Number)
      const px = nums.filter((_, k) => k % 2 === 0)
      const py = nums.filter((_, k) => k % 2 === 1)
      pts.push({
        x0: Math.min(...px),
        x1: Math.max(...px),
        y0: Math.min(...py),
        y1: Math.max(...py),
      })
    }
    const raw = union(pts)
    const half = 20
    const arrow = transformBox(
      { x0: raw.x0 - half, x1: raw.x1 + half, y0: raw.y0 - half, y1: raw.y1 + half },
      arrowGroup.getAttribute('transform')
    )
    return { arrow, octocat, tanuki: tanukiBox }
  }

  const inFrame = (b: Box) => b.x0 >= 0 && b.x1 <= 900 && b.y0 >= 0 && b.y1 <= 512
  const apart = (a: Box, b: Box) => a.x1 < b.x0 || b.x1 < a.x0

  it('Push: 矢印は x 0〜200、Octocat・tanuki はその右に並び、どれも枠の中で重ならない', async () => {
    setI18nProvider(null)
    const b = boxes(render(OctocatPushIcon))
    expect(b.arrow).toEqual({ x0: 0, x1: 200, y0: 80, y1: 400 })
    for (const box of [b.arrow, b.octocat, b.tanuki])
      expect(inFrame(box), JSON.stringify(box)).toBe(true)
    expect(b.arrow.x1).toBeLessThan(b.octocat.x0)
    expect(b.octocat.x1).toBeLessThan(b.tanuki.x0)
    expect(apart(b.octocat, b.tanuki)).toBe(true)
    // 2 つのロゴの高さはおおよそ揃っている（縮めすぎて潰れない: どちらも 200 単位以上）
    for (const box of [b.octocat, b.tanuki]) expect(box.y1 - box.y0).toBeGreaterThan(200)
  })

  it('Pull: Octocat・tanuki が左に並び、矢印は x 700〜900。どれも枠の中で重ならない', async () => {
    setI18nProvider(null)
    const b = boxes(render(OctocatPullIcon))
    expect(b.arrow).toEqual({ x0: 700, x1: 900, y0: 100, y1: 400 })
    for (const box of [b.arrow, b.octocat, b.tanuki])
      expect(inFrame(box), JSON.stringify(box)).toBe(true)
    expect(b.octocat.x1).toBeLessThan(b.tanuki.x0)
    expect(b.tanuki.x1).toBeLessThan(b.arrow.x0)
    for (const box of [b.octocat, b.tanuki]) expect(box.y1 - box.y0).toBeGreaterThan(200)
  })

  it('GitHub の Octocat の箱は今と同じ（Push は x 416〜896 付近。変換なし）', async () => {
    setI18nProvider('github')
    const svg = render(OctocatPushIcon)
    const g = svg.querySelector('g:not([fill="none"])')!
    expect(g.hasAttribute('transform')).toBe(false)
    const b = union(
      Array.from(g.querySelectorAll('path')).map((p) => pathBox(p.getAttribute('d')!))
    )
    expect(b.x0).toBeCloseTo(416, 0)
    expect(b.x1).toBeCloseTo(896, 0)
  })

  it('ボタンの外寸の CSS（32×20px）は Push・Pull とも変えていない', () => {
    for (const [file, cls] of [
      ['../buttons/PushButton.svelte', 'push-button'],
      ['../buttons/PullButton.svelte', 'pull-button'],
    ] as const) {
      const src = readFileSync(fileURLToPath(new URL(file, import.meta.url)), 'utf8')
      const rule = new RegExp(
        `\\.${cls} :global\\(svg\\) \\{\\s*width: 32px;\\s*height: 20px;\\s*\\}`
      )
      expect(src, file).toMatch(rule)
    }
  })
})

describe.each([
  ['Push', OctocatPushIcon, 'translate(-100 0)', 'push', 'Push to GitLab', 'Push to GitHub'],
  ['Pull', OctocatPullIcon, 'translate(100 0)', 'pull', 'Pull from GitLab', 'Pull from GitHub'],
] as const)(
  '%s のアイコンの遷移 null → gitlab → null → github（#384 PR 12b・§3.5）',
  (name, Icon, arrowShift, key, gitlabLabel, githubLabel) => {
    // 図面の値（sync-icon-layout.ts）。ここでは数字で固定する
    const NEUTRAL_TANUKI = {
      push: 'translate(588.9 112.6) scale(11.9)',
      pull: 'translate(368.9 112.6) scale(11.9)',
    }
    const tanukiAt = {
      push: 'translate(437 37) scale(18.25)',
      pull: 'translate(37 37) scale(18.25)',
    }[key]
    const svg = () => target.querySelector('svg')!
    const arrow = () => svg().querySelector('g[fill="none"]')!

    it('矢印の g・tanuki の変換・読み上げが状態ごとに入れ替わる', async () => {
      setI18nProvider(null)
      render(Icon)
      await tick()
      const expectNeutral = () => {
        expect(arrow().getAttribute('transform')).toBe(arrowShift)
        expect(tanuki(svg())[0].getAttribute('transform')).toBe(NEUTRAL_TANUKI[key])
        expect(svg().getAttribute('aria-label')).toBe(name)
      }
      expectNeutral()

      setI18nProvider('gitlab')
      await tick()
      // GitLab では矢印を詰めない（12a のまま）
      expect(arrow().hasAttribute('transform')).toBe(false)
      expect(tanuki(svg())[0].getAttribute('transform')).toBe(tanukiAt)
      expect(svg().getAttribute('aria-label')).toBe(gitlabLabel)

      setI18nProvider(null)
      await tick()
      expectNeutral()

      setI18nProvider('github')
      await tick()
      expect(svg().querySelectorAll('[transform]')).toHaveLength(0)
      expect(tanuki(svg())).toHaveLength(0)
      expect(svg().getAttribute('aria-label')).toBe(githubLabel)
    })
  }
)

describe('日本語の画面の認識前の読み上げ（#384 PR 12b）', () => {
  afterEach(async () => {
    const { locale } = await import('../../lib/i18n')
    locale.set('en')
    await tick()
  })

  it('認識前は「Push」「Pull」（同期先名を付けない）', async () => {
    const { locale } = await import('../../lib/i18n')
    const { waitLocale } = await import('svelte-i18n')
    locale.set('ja')
    await waitLocale('ja')
    setI18nProvider(null)
    expect(render(OctocatPushIcon).getAttribute('aria-label')).toBe('Push')
    unmount(comp!)
    comp = null
    target.remove()
    expect(render(OctocatPullIcon).getAttribute('aria-label')).toBe('Pull')
  })
})
