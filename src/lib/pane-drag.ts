/**
 * スマホ縦向きページャーの、ポインター1本分の状態遷移（#437 / #446）。
 *
 * DOM の読み取り（テキスト選択・オーバーレイ・内側の横スクロール・
 * エディタ要素）は引数で受け取り、DOM への反映は戻り値を見て App.svelte が
 * 行う。session は呼び出しのたびに書き換える。
 */

import type { Pane } from './navigation'
import {
  PAGER,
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
  /** #446: 速さ判定用。開始点とすべての pointermove */
  speedSamples: Sample[]
  locked: boolean
  abandoned: boolean
  /** #446: 横ロック条件は満たしたが、横スクロールかペイン移動かが未確定 */
  pending: boolean
  /** #446: 動き始めとみなす時刻。止まっていた時間は含めない */
  movedAt: number
  /** #446: 直前の pointermove の間隔が speedWindowMs より長かったか */
  sparse: boolean
  /**
   * #446: ゆっくりドラッグでエディタを横スクロール中ならその対象。
   * position は丸め前の scrollLeft、lastX は反映済みの指の位置
   */
  scroll: { el: E; position: number; lastX: number } | null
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
    pending: false,
    movedAt: point.time,
    sparse: false,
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
  const previous = session.speedSamples[session.speedSamples.length - 1]
  const waited = session.sparse
  session.sparse = point.time - previous.time > PAGER.speedWindowMs
  // 間が空いた直後は動き直し。間隔の長い移動が続く間は動き始めを保つ
  if (session.sparse && !waited) session.movedAt = point.time
  else if (Math.abs(dx) <= PAGER.restRadiusPx) {
    session.movedAt = Math.max(session.movedAt, point.time - PAGER.restLeadMs)
  }
  pushSample(session.speedSamples, point)

  let justLocked = false
  if (!session.locked) {
    if (shouldAbandonForVertical(dx, dy)) {
      session.abandoned = true
      return { type: 'none' }
    }
    if (!isHorizontalLock(dx, dy)) {
      session.pending = false
      return { type: 'none' }
    }
    // ロック確定時の衝突チェック: テキスト選択中・内側横スクロール優先
    if (env.hasTextSelection() || env.innerCanScroll(dx) || env.isBlocked()) {
      session.abandoned = true
      return { type: 'none' }
    }
    pushSample(session.samples, point)
    // #446: はみ出す行があるエディタ上では、動き出しの速さで横スクロールか
    // ペイン移動かを決め、指を離すまで変えない。速ければ即ペイン移動。
    // 遅ければ動き始めから slowConfirmMs までは何も動かさず、なお遅ければ
    // 横スクロール。速さが測れない（止まった直後）うちも待つ
    const editor = env.editor()
    if (editor && canScrollTowards(editor, dx)) {
      const speed = judgeDragSpeed(session.speedSamples, waited)
      if (speed !== 'fast') {
        if (speed === null || point.time - session.movedAt < PAGER.slowConfirmMs) {
          session.pending = true
          return { type: 'none' }
        }
        session.scroll = { el: editor, position: editor.scrollLeft, lastX: session.startX }
      }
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
    // 指の差分で動かして端で止める。端を越えた指を戻したら、すぐに動き出す。
    // 確定時は開始点からの差分をまとめて反映し、指の位置へ追いつく
    const scroll = session.scroll
    const max = scroll.el.scrollWidth - scroll.el.clientWidth
    scroll.position = Math.max(0, Math.min(max, scroll.position - (point.x - scroll.lastX)))
    scroll.lastX = point.x
    return { type: 'scroll', justLocked, el: scroll.el, scrollLeft: scroll.position }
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
  point: DragPoint,
  cancelled: boolean,
  env: DragReleaseEnv
): DragRelease | null {
  // #446: 横スクロールと確定する前に離した場合は、通常のスワイプと同じく
  // 距離と速度で判定する。ただし離した位置が横ロック条件を満たさない
  // （開始点の近くへ戻した・斜めに流れた）なら何もしない。
  // ロックしていないので、選択やオーバーレイはここで確かめる
  const flicked =
    session.pending &&
    !session.locked &&
    !session.abandoned &&
    !cancelled &&
    isHorizontalLock(point.x - session.startX, point.y - session.startY) &&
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
