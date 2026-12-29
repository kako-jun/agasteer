/**
 * スマホ縦向きページャー（#437）の純粋ロジックと定数。
 *
 * 縦向きでは左・右ペインを横に並べて常時マウントし、横スワイプで
 * もう片方のペインへ切り替える。判定ロジックは DOM に触れない
 * 純粋関数として切り出し、単体テストで検証する。定数はここに集約し、
 * 実機の感触で後から調整できるようにする。
 */

import type { Pane } from './navigation'

/** ページャーの定数（調整はここだけ） */
export const PAGER = {
  /** 切り替えと判定するドラッグ距離（ペイン幅に対する比率） */
  thresholdRatio: 0.27,
  /** フリックと判定する最小距離（px）。速度と併用する */
  flickMinDistancePx: 24,
  /** フリックと判定する最小速度（px/ms） */
  flickVelocityPxPerMs: 0.35,
  /**
   * #446: はみ出す行があるエディタ上で、動き出しの速さがこれ以上になれば
   * ペイン移動、slowConfirmMs の間ずっと未満ならエディタの横スクロール
   * （px/ms）。読むためのドラッグは平均 0.3 px/ms 以下、払うスワイプは
   * 平均 0.5 px/ms 以上。
   */
  editorSwipeVelocityPxPerMs: 0.4,
  /**
   * #446: 速さを測る直近の時間幅（ms）。60Hz の pointermove 約3回分。
   * これより前のサンプル（指を置いて止まっていた間）は速さに含めない。
   */
  speedWindowMs: 50,
  /**
   * #446: 動き始めから横スクロールと確定するまでの時間（ms）。払いは加速中に
   * ロック距離へ届くので、すぐには遅いと決めない。
   */
  slowConfirmMs: 65,
  /** #446: 直近 speedWindowMs 内の変位がこの距離（px）以内なら、指は止まっているとみなす */
  restRadiusPx: 3,
  /** 縦の動きが横のこの倍数を超えたら縦スクロールとみなして放棄する */
  verticalDominanceRatio: 2,
  /** 画面端からこの距離（px）以内で始まったドラッグは OS ジェスチャーに譲る */
  edgeExclusionPx: 24,
  /** 横方向ロック（ページャー開始）と判定する最小移動量（px） */
  lockDistancePx: 10,
  /** 端のペインでそれ以上行けない方向へ引いたときのゴム引き係数（0〜1） */
  rubberBandFactor: 0.35,
  /** スナップ／戻りのアニメーション時間（ms） */
  animationMs: 280,
  /** prefers-reduced-motion 時のアニメーション時間（ms） */
  reducedMotionAnimationMs: 40,
} as const

export type PagerDirection = 'left' | 'right'

/**
 * ドラッグ開始位置が画面端の除外ゾーン内か。
 * Android の戻るジェスチャー等、OS 側に譲るために使う。
 */
export function isEdgeStart(clientX: number, viewportWidth: number): boolean {
  if (viewportWidth <= 0) return false
  return clientX < PAGER.edgeExclusionPx || clientX > viewportWidth - PAGER.edgeExclusionPx
}

/**
 * 縦スクロールとして放棄すべき動きか。
 * 縦の移動量が横の verticalDominanceRatio 倍を超えたら放棄する。
 */
export function shouldAbandonForVertical(deltaX: number, deltaY: number): boolean {
  const ax = Math.abs(deltaX)
  const ay = Math.abs(deltaY)
  if (ay <= PAGER.lockDistancePx) return false
  return ay > ax * PAGER.verticalDominanceRatio
}

/** 横方向にロック（ページャーとして扱う）できる動きか */
export function isHorizontalLock(deltaX: number, deltaY: number): boolean {
  const ax = Math.abs(deltaX)
  if (ax <= PAGER.lockDistancePx) return false
  return ax >= Math.abs(deltaY)
}

/**
 * 端のペインで「それ以上行けない」方向へ引いた分をゴム引きする。
 * current='left' で右方向（offset>0）、current='right' で左方向に
 * ペイン幅を超える分が対象。行ける方向はそのまま返す。
 */
export function rubberBandOffset(offsetPx: number, current: Pane, width: number): number {
  if (width <= 0) return offsetPx
  const base = current === 'left' ? 0 : -width
  const beyond = offsetPx - base
  const outward = current === 'left' ? beyond > 0 : beyond < 0
  if (!outward) return offsetPx
  return base + beyond * PAGER.rubberBandFactor
}

/**
 * 指を離したときにどちらのペインへ落ち着くかを決める。
 * - 距離がペイン幅の thresholdRatio 以上 → 移動先
 * - 最小距離以上かつフリック速度以上 → 移動先
 * - それ以外 → 現在のペインに戻る
 * offsetPx はトラックの translateX（左ペイン表示時 0、右ペイン表示時 -width）。
 */
export function decidePagerRelease(input: {
  offsetPx: number
  velocityPxPerMs: number
  width: number
  current: Pane
}): Pane {
  const { offsetPx, velocityPxPerMs, width, current } = input
  if (width <= 0) return current
  const base = current === 'left' ? 0 : -width
  const delta = offsetPx - base // >0: 右へ引いた（左ペイン方向）, <0: 左へ引いた
  if (delta === 0) return current

  const target: Pane = delta < 0 ? 'right' : 'left'
  if (target === current) return current

  const distance = Math.abs(delta)
  const velocityTowardTarget = target === 'right' ? -velocityPxPerMs : velocityPxPerMs
  const byDistance = distance >= width * PAGER.thresholdRatio
  const byFlick =
    distance >= PAGER.flickMinDistancePx && velocityTowardTarget >= PAGER.flickVelocityPxPerMs
  return byDistance || byFlick ? target : current
}

/**
 * #446: 直近の動きの比較元。samples は古い順で、末尾が現在位置。
 * 直近 speedWindowMs 内の最も古いサンプル。末尾しかなければ末尾自身だが、
 * waited（直前の pointermove も間隔が空いていた）なら1つ前を返す。
 */
export function recentSample(
  samples: { x: number; time: number }[],
  waited: boolean
): { x: number; time: number } | undefined {
  const last = samples[samples.length - 1]
  if (!last) return undefined
  const ref = samples.find((sm) => sm.time >= last.time - PAGER.speedWindowMs)
  return waited && ref === last ? samples[samples.length - 2] : ref
}

/**
 * #446: 現在のドラッグの速さ。samples は古い順で、末尾が現在位置。
 * pointerdown からの平均ではなく直近 speedWindowMs 内だけで測るので、
 * 指を置いて止まってから払っても「速い」になる。
 * 直近の時間幅に比較できるサンプルがない（止まった直後の最初の1回で、
 * いつ動き始めたか分からない）ときは null。次の pointermove を待つ。
 * waited（直前の pointermove も間隔が空いていた）なら、間隔が時間幅より
 * 長くても1つ前のサンプルと比べて判定する。
 */
export function judgeDragSpeed(
  samples: { x: number; time: number }[],
  waited = false
): 'fast' | 'slow' | null {
  const last = samples[samples.length - 1]
  if (!last) return null
  const ref = recentSample(samples, waited)
  if (!ref || last.time <= ref.time) return null
  const velocity = Math.abs(last.x - ref.x) / (last.time - ref.time)
  return velocity >= PAGER.editorSwipeVelocityPxPerMs ? 'fast' : 'slow'
}

/**
 * #446: 指の動き（deltaX）の向きに、まだ横スクロールできるか。
 * 指を左へ（deltaX<0）動かすと右側の続きが見える。
 * エディタ用。端数の丸めを吸収するため、左右とも残り1px以下は端とみなす。
 */
export function canScrollTowards(
  metrics: { scrollWidth: number; clientWidth: number; scrollLeft: number },
  deltaX: number
): boolean {
  const { scrollWidth, clientWidth, scrollLeft } = metrics
  if (scrollWidth <= clientWidth + 1) return false
  if (deltaX < 0) return scrollLeft < scrollWidth - clientWidth - 1
  if (deltaX > 0) return scrollLeft > 1
  return false
}

/** ペインに対応するトラックの translateX（px） */
export function pagerBaseOffset(pane: Pane, width: number): number {
  return pane === 'left' ? 0 : -width
}

/**
 * ペイン指定なしの入口（検索結果クリック／Enter 等）が開くべきペイン。
 * 横向き（2ペイン表示）では従来どおり左、縦向きでは今見えているペイン。
 */
export function resolveUnspecifiedPaneTarget(isDualPane: boolean, visiblePane: Pane): Pane {
  return isDualPane ? 'left' : visiblePane
}

/** アニメーション時間。prefers-reduced-motion では短縮する */
export function pagerAnimationMs(reducedMotion: boolean): number {
  return reducedMotion ? PAGER.reducedMotionAnimationMs : PAGER.animationMs
}

/** innerElementCanScrollHorizontally が見る、祖先チェーン各要素の要約 */
export interface HorizontalScrollCandidate {
  scrollWidth: number
  clientWidth: number
  scrollLeft: number
  /** CodeMirror のエディタ配下の要素か（.cm-scroller / .cm-editor） */
  isEditorElement: boolean
  /** overflow-x が auto / scroll の実スクロールコンテナか */
  isHorizontalScrollContainer: boolean
  /** computed touch-action が横パンを許すか（auto / manipulation / pan-x を含む） */
  touchAllowsHorizontalPan: boolean
}

/**
 * ドラッグ開始点の内側にある横スクロール可能要素が、ドラッグ方向に
 * まだスクロールできるか。できるならページャーよりそちらを優先する。
 * chain は開始点の要素から外側へ辿った祖先の列。
 *
 * 優先の対象は「タッチで実際に横スクロールできる要素」だけにする:
 * 実スクロールコンテナ（overflow-x: auto/scroll）であり、かつ
 * touch-action が横パンを許すもの。pre（コードブロック）が該当する。
 * 次のものは対象外で、優先させると「ページャーは放棄したのに何も
 * 起きない」無反応ジェスチャーになる（#440）:
 * - エディタ（CodeMirror）配下: ブラウザには横スクロールさせない
 *   （させると pointercancel になりスワイプが効かなくなる）。長行は
 *   ページャー側が動き出しの速さで振り分けて scrollLeft を動かす
 *   （judgeDragSpeed / canScrollTowards、状態遷移は pane-drag.ts。#446）。
 * - ページャーが横を握る pan-y のコンテナ（.main-pane / .view-container /
 *   .preview-section / .cm-scroller）: ブラウザは横スクロールしない。
 *   長い段落などで scrollWidth が膨らんでいても優先させない。
 * - スクロールコンテナでない要素（overflow: visible の長い段落など）:
 *   scrollWidth が大きくてもそもそもスクロールできない。
 */
export function innerElementCanScrollHorizontally(
  chain: HorizontalScrollCandidate[],
  deltaX: number
): boolean {
  // エディタ配下なら内側横スクロール優先の対象外
  if (chain.some((c) => c.isEditorElement)) return false
  // 最も内側の「タッチで実際に横スクロールできるコンテナ」だけで決める
  for (const c of chain) {
    if (!c.isHorizontalScrollContainer || !c.touchAllowsHorizontalPan) continue
    if (c.scrollWidth <= c.clientWidth + 1) continue
    if (deltaX < 0) return c.scrollLeft < c.scrollWidth - c.clientWidth - 1
    if (deltaX > 0) return c.scrollLeft > 0
    return false
  }
  return false
}
