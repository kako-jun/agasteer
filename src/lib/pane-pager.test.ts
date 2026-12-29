import { describe, it, expect } from 'vitest'
import {
  PAGER,
  isEdgeStart,
  shouldAbandonForVertical,
  isHorizontalLock,
  rubberBandOffset,
  decidePagerRelease,
  pagerBaseOffset,
  resolveUnspecifiedPaneTarget,
  pagerAnimationMs,
  innerElementCanScrollHorizontally,
  judgeDragSpeed,
  canScrollTowards,
  type HorizontalScrollCandidate,
} from './pane-pager'

const W = 400

describe('isEdgeStart', () => {
  it('左端・右端の除外ゾーン内は true', () => {
    expect(isEdgeStart(0, W)).toBe(true)
    expect(isEdgeStart(PAGER.edgeExclusionPx - 1, W)).toBe(true)
    expect(isEdgeStart(W - 1, W)).toBe(true)
    expect(isEdgeStart(W - PAGER.edgeExclusionPx + 1, W)).toBe(true)
  })
  it('中央付近は false', () => {
    expect(isEdgeStart(PAGER.edgeExclusionPx, W)).toBe(false)
    expect(isEdgeStart(W / 2, W)).toBe(false)
  })
})

describe('shouldAbandonForVertical', () => {
  it('縦が横の2倍超なら放棄', () => {
    expect(shouldAbandonForVertical(20, 41)).toBe(true)
    expect(shouldAbandonForVertical(0, 30)).toBe(true)
  })
  it('横が勝っていれば放棄しない', () => {
    expect(shouldAbandonForVertical(50, 20)).toBe(false)
    expect(shouldAbandonForVertical(30, 55)).toBe(false) // 2倍未満
  })
  it('微小な動きでは放棄しない', () => {
    expect(shouldAbandonForVertical(0, 5)).toBe(false)
  })
})

describe('isHorizontalLock', () => {
  it('横移動がロック距離を超え縦以上ならロック', () => {
    expect(isHorizontalLock(-30, 10)).toBe(true)
    expect(isHorizontalLock(30, -30)).toBe(true)
  })
  it('移動が小さい／縦が大きいとロックしない', () => {
    expect(isHorizontalLock(5, 0)).toBe(false)
    expect(isHorizontalLock(20, 30)).toBe(false)
  })
})

describe('rubberBandOffset', () => {
  it('左ペインで右へ引くとゴム引きされる', () => {
    expect(rubberBandOffset(100, 'left', W)).toBeCloseTo(100 * PAGER.rubberBandFactor)
  })
  it('左ペインで左へ（行ける方向）はそのまま', () => {
    expect(rubberBandOffset(-100, 'left', W)).toBe(-100)
  })
  it('右ペインで左へ引きすぎるとゴム引きされる', () => {
    expect(rubberBandOffset(-W - 100, 'right', W)).toBeCloseTo(-W - 100 * PAGER.rubberBandFactor)
  })
  it('右ペインで右へ（行ける方向）はそのまま', () => {
    expect(rubberBandOffset(-W + 100, 'right', W)).toBe(-W + 100)
  })
})

describe('decidePagerRelease', () => {
  it('閾値（幅の27%）以上ドラッグしたら切り替わる', () => {
    const at = W * PAGER.thresholdRatio
    expect(
      decidePagerRelease({ offsetPx: -at, velocityPxPerMs: 0, width: W, current: 'left' })
    ).toBe('right')
    expect(
      decidePagerRelease({ offsetPx: -W + at, velocityPxPerMs: 0, width: W, current: 'right' })
    ).toBe('left')
  })
  it('閾値未満では元のペインに戻る', () => {
    expect(
      decidePagerRelease({ offsetPx: -50, velocityPxPerMs: 0, width: W, current: 'left' })
    ).toBe('left')
    expect(
      decidePagerRelease({ offsetPx: -W + 50, velocityPxPerMs: 0, width: W, current: 'right' })
    ).toBe('right')
  })
  it('短い距離でもフリック速度があれば切り替わる', () => {
    expect(
      decidePagerRelease({ offsetPx: -40, velocityPxPerMs: -0.6, width: W, current: 'left' })
    ).toBe('right')
    expect(
      decidePagerRelease({ offsetPx: -W + 40, velocityPxPerMs: 0.6, width: W, current: 'right' })
    ).toBe('left')
  })
  it('逆方向の速度ではフリックにならない', () => {
    expect(
      decidePagerRelease({ offsetPx: -40, velocityPxPerMs: 0.6, width: W, current: 'left' })
    ).toBe('left')
  })
  it('端で外向きに引いて離しても現在地のまま', () => {
    expect(
      decidePagerRelease({ offsetPx: 30, velocityPxPerMs: 0.8, width: W, current: 'left' })
    ).toBe('left')
    expect(
      decidePagerRelease({ offsetPx: -W - 30, velocityPxPerMs: -0.8, width: W, current: 'right' })
    ).toBe('right')
  })
})

describe('judgeDragSpeed', () => {
  const at = (dx: number, dt: number) =>
    judgeDragSpeed([
      { x: 0, time: 0 },
      { x: -dx, time: dt },
    ])
  it('境目は 0.4px/ms（50ms で 20px）', () => {
    expect(at(19, 50)).toBe('slow')
    expect(at(20, 50)).toBe('fast')
    expect(at(21, 50)).toBe('fast')
  })
  it('時間幅は 50ms。超えると最初の1回は null、待った後は1つ前と比べる', () => {
    expect(at(30, 49)).toBe('fast')
    expect(at(30, 50)).toBe('fast')
    const late = [
      { x: 0, time: 0 },
      { x: -30, time: 51 },
    ]
    expect(judgeDragSpeed(late)).toBeNull()
    expect(judgeDragSpeed(late, true)).toBe('fast')
  })
})

describe('canScrollTowards', () => {
  const m = (overflow: number, scrollLeft: number) => ({
    clientWidth: 300,
    scrollWidth: 300 + overflow,
    scrollLeft,
  })
  it('はみ出し 1px 以下は対象外、2px から', () => {
    expect(canScrollTowards(m(0, 0), -20)).toBe(false)
    expect(canScrollTowards(m(1, 0), -20)).toBe(false)
    expect(canScrollTowards(m(2, 0), -20)).toBe(true)
  })
  it('左右の端はどちらも残り 1px 以下を端とする', () => {
    expect(canScrollTowards(m(100, 99), -20)).toBe(false)
    expect(canScrollTowards(m(100, 98), -20)).toBe(true)
    expect(canScrollTowards(m(100, 1), 20)).toBe(false)
    expect(canScrollTowards(m(100, 2), 20)).toBe(true)
  })
})

describe('innerElementCanScrollHorizontally', () => {
  function cand(opts: Partial<HorizontalScrollCandidate>): HorizontalScrollCandidate {
    return {
      scrollWidth: 100,
      clientWidth: 100,
      scrollLeft: 0,
      isEditorElement: false,
      isHorizontalScrollContainer: false,
      touchAllowsHorizontalPan: false,
      ...opts,
    }
  }
  // pre（コードブロック）: 実スクロールコンテナ＋横パン可
  const pre = (scrollLeft: number) =>
    cand({
      scrollWidth: 900,
      clientWidth: 300,
      scrollLeft,
      isHorizontalScrollContainer: true,
      touchAllowsHorizontalPan: true,
    })
  // ページャーが横を握る pan-y のコンテナ（main-pane / preview-section 等）
  it('pre は残り 1px 未満でも右へ戻れる', () => {
    expect(innerElementCanScrollHorizontally([pre(1)], 20)).toBe(true)
  })

  const panYContainer = (scrollLeft = 0) =>
    cand({
      scrollWidth: 4800,
      clientWidth: 390,
      scrollLeft,
      isHorizontalScrollContainer: true,
      touchAllowsHorizontalPan: false,
    })

  it('pre がドラッグ方向にスクロールできるなら true（優先）', () => {
    expect(innerElementCanScrollHorizontally([pre(0)], -50)).toBe(true)
    expect(innerElementCanScrollHorizontally([pre(100)], 50)).toBe(true)
  })

  it('pre がその方向にはもうスクロールできないなら false', () => {
    expect(innerElementCanScrollHorizontally([pre(600)], -50)).toBe(false)
    expect(innerElementCanScrollHorizontally([pre(0)], 50)).toBe(false)
  })

  it('pre の内側の code からでも pre で判定する', () => {
    const code = cand({ scrollWidth: 900, clientWidth: 900 })
    expect(innerElementCanScrollHorizontally([code, pre(0)], -50)).toBe(true)
  })

  it('cm-scroller が横に溢れていても false（エディタはペイン切替が優先）', () => {
    const scroller = cand({
      scrollWidth: 2000,
      clientWidth: 300,
      scrollLeft: 0,
      isEditorElement: true,
      isHorizontalScrollContainer: true,
      touchAllowsHorizontalPan: false,
    })
    expect(innerElementCanScrollHorizontally([scroller], -50)).toBe(false)
    expect(innerElementCanScrollHorizontally([scroller], 50)).toBe(false)
  })

  it('エディタ配下の要素（長行）からでも false', () => {
    const line = cand({})
    const content = cand({ scrollWidth: 2000, clientWidth: 300 })
    const scroller = cand({
      scrollWidth: 2000,
      clientWidth: 300,
      isEditorElement: true,
      isHorizontalScrollContainer: true,
    })
    expect(innerElementCanScrollHorizontally([line, content, scroller], -50)).toBe(false)
  })

  it('pan-y のコンテナが長い段落で膨らんでいても false（プレビューの余白など）', () => {
    expect(innerElementCanScrollHorizontally([panYContainer()], -50)).toBe(false)
  })

  it('スクロールコンテナでない長い段落の上からでも false', () => {
    const paragraph = cand({ scrollWidth: 4800, clientWidth: 358 })
    expect(innerElementCanScrollHorizontally([paragraph, panYContainer()], -50)).toBe(false)
  })

  it('横スクロール可能な要素がなければ false', () => {
    expect(innerElementCanScrollHorizontally([cand({})], -50)).toBe(false)
    expect(innerElementCanScrollHorizontally([], -50)).toBe(false)
  })
})

describe('pagerBaseOffset / resolveUnspecifiedPaneTarget / pagerAnimationMs', () => {
  it('base offset', () => {
    expect(pagerBaseOffset('left', W)).toBe(0)
    expect(pagerBaseOffset('right', W)).toBe(-W)
  })
  it('ペイン指定なしは横向き=左、縦向き=見えているペイン', () => {
    expect(resolveUnspecifiedPaneTarget(true, 'right')).toBe('left')
    expect(resolveUnspecifiedPaneTarget(false, 'right')).toBe('right')
    expect(resolveUnspecifiedPaneTarget(false, 'left')).toBe('left')
  })
  it('reduced motion では短縮', () => {
    expect(pagerAnimationMs(true)).toBe(PAGER.reducedMotionAnimationMs)
    expect(pagerAnimationMs(false)).toBe(PAGER.animationMs)
  })
})
