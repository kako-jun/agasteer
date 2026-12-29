/**
 * スマホ縦向きページャーの、ポインター1本分の状態遷移（#437 / #446）。
 *
 * DOM の読み取り（テキスト選択・オーバーレイ・内側の横スクロール・
 * エディタ要素）は引数で受け取り、DOM への反映は戻り値を見て App.svelte が
 * 行う。session は呼び出しのたびに書き換える。
 */

import type { Pane } from './navigation'
import {
  shouldAbandonForVertical,
  isHorizontalLock,
  judgeDragSpeed,
  canScrollTowards,
  decidePagerRelease,
  pagerBaseOffset,
} from './pane-pager'

export interface ScrollTarget {
  scrollWidth: number
  clientWidth: number
  scrollLeft: number
}

interface Sample {
  x: number
  time: number
}

export interface DragSession<E extends ScrollTarget> {
  pointerId: number
  startX: number
  startY: number
  /** 解放時の速度用。開始点と、横ロックの条件を満たして以降の点 */
  samples: Sample[]
  /** #446: ロック時の速さ判定用。開始点とすべての pointermove */
  speedSamples: Sample[]
  locked: boolean
  abandoned: boolean
  /** #446: 速さがまだ測れず、次の pointermove を待っている */
  awaitingSpeed: boolean
  /** #446: ゆっくりドラッグでエディタを横スクロール中ならその対象 */
  scroll: { el: E; startLeft: number } | null
}

export interface DragPoint {
  x: number
  y: number
  time: number
}

export interface DragMoveEnv<E extends ScrollTarget> {
  hasTextSelection: () => boolean
  isBlocked: () => boolean
  /** ドラッグ方向にまだ横スクロールできる内側要素（pre 等）があるか */
  innerCanScroll: (deltaX: number) => boolean
  /** ドラッグ開始点を含むエディタのスクローラ */
  editor: () => E | null
}

export type DragMove<E extends ScrollTarget> =
  | { type: 'none' }
  /** ロック後にテキスト選択が始まった。settle ならペインを元の位置へ戻す */
  | { type: 'revert'; settle: boolean }
  | { type: 'scroll'; justLocked: boolean; el: E; scrollLeft: number }
  | { type: 'pan'; justLocked: boolean; deltaX: number }

export function startDrag<E extends ScrollTarget>(
  pointerId: number,
  point: DragPoint
): DragSession<E> {
  const sample = { x: point.x, time: point.time }
  return {
    pointerId,
    startX: point.x,
    startY: point.y,
    samples: [sample],
    speedSamples: [sample],
    locked: false,
    abandoned: false,
    awaitingSpeed: false,
    scroll: null,
  }
}

function pushSample(samples: Sample[], point: DragPoint) {
  samples.push({ x: point.x, time: point.time })
  if (samples.length > 20) samples.shift()
}

export function moveDrag<E extends ScrollTarget>(
  session: DragSession<E>,
  point: DragPoint,
  env: DragMoveEnv<E>
): DragMove<E> {
  if (session.abandoned) return { type: 'none' }
  const dx = point.x - session.startX
  const dy = point.y - session.startY
  pushSample(session.speedSamples, point)

  let justLocked = false
  if (!session.locked) {
    if (shouldAbandonForVertical(dx, dy)) {
      session.abandoned = true
      return { type: 'none' }
    }
    if (!isHorizontalLock(dx, dy)) return { type: 'none' }
    // ロック確定時の衝突チェック: テキスト選択中・内側横スクロール優先
    if (env.hasTextSelection() || env.innerCanScroll(dx) || env.isBlocked()) {
      session.abandoned = true
      return { type: 'none' }
    }
    pushSample(session.samples, point)
    // #446: はみ出す行があるエディタ上では、ロック時の速さで
    // 横スクロールかペイン移動かを決め、指を離すまで変えない
    const editor = env.editor()
    if (editor && canScrollTowards(editor, dx)) {
      const speed = judgeDragSpeed(session.speedSamples, session.awaitingSpeed)
      session.awaitingSpeed = speed === null
      if (speed === null) return { type: 'none' }
      if (speed === 'slow') session.scroll = { el: editor, startLeft: editor.scrollLeft }
    }
    session.locked = true
    justLocked = true
  } else if (env.hasTextSelection()) {
    // ドラッグ中にテキスト選択が始まったら切り替えをやめて戻す
    session.abandoned = true
    return { type: 'revert', settle: !session.scroll }
  } else {
    pushSample(session.samples, point)
  }

  if (session.scroll) {
    const { el, startLeft } = session.scroll
    return { type: 'scroll', justLocked, el, scrollLeft: startLeft - dx }
  }
  return { type: 'pan', justLocked, deltaX: dx }
}

// 解放時点の速度は直近100msのサンプルから求める（途中で止めてから離した
// ケースで古い速度がフリック判定に残らないように）
function releaseVelocity(samples: Sample[], endX: number, endTime: number): number {
  const windowStart = endTime - 100
  const first = samples.find((sm) => sm.time >= windowStart)
  if (!first || endTime <= first.time) return 0
  return (endX - first.x) / (endTime - first.time)
}

export interface DragReleaseEnv {
  width: number
  current: Pane
  hasTextSelection: () => boolean
  isBlocked: () => boolean
}

export interface DragRelease {
  /** 直後の click を抑止するか */
  suppressClick: boolean
  /** 落ち着き先のペイン。null はペインに触らない（横スクロールの終了） */
  target: Pane | null
}

/** 指を離した／打ち切られたとき。null は何もしない */
export function releaseDrag<E extends ScrollTarget>(
  session: DragSession<E>,
  point: { x: number; time: number },
  cancelled: boolean,
  env: DragReleaseEnv
): DragRelease | null {
  // #446: 止まってから1回の pointermove だけで離れた場合は、払ったとみなす。
  // ロックしていないので、選択やオーバーレイはここで確かめる
  const flicked =
    session.awaitingSpeed &&
    !session.locked &&
    !session.abandoned &&
    !cancelled &&
    !env.hasTextSelection() &&
    !env.isBlocked()
  if (!session.locked && !flicked) return null
  // pointercancel後はclickが来ないため抑止しない（立てると次の正規タップを食う）
  const suppressClick = !cancelled && !session.abandoned
  if (session.scroll) return { suppressClick, target: null }
  const { width, current } = env
  const target =
    cancelled || session.abandoned
      ? current
      : decidePagerRelease({
          offsetPx: pagerBaseOffset(current, width) + point.x - session.startX,
          velocityPxPerMs: releaseVelocity(session.samples, point.x, point.time),
          width,
          current,
        })
  return { suppressClick, target }
}
