import { describe, it, expect } from 'vitest'
import { startDrag, moveDrag, releaseDrag, type DragSession, type ScrollTarget } from './pane-drag'
import type { Pane } from './navigation'

const W = 390

function setup(opts: { overflow?: number; scrollLeft?: number; current?: Pane } = {}) {
  const el: ScrollTarget = {
    clientWidth: 300,
    scrollWidth: 300 + (opts.overflow ?? 500),
    scrollLeft: opts.scrollLeft ?? 0,
  }
  const state = { selected: false, blocked: false }
  const session: DragSession<ScrollTarget> = startDrag(1, { x: 200, y: 100, time: 0 })
  const hasTextSelection = () => state.selected
  const isBlocked = () => state.blocked
  return {
    el,
    state,
    session,
    move(x: number, time: number, y = 100) {
      const move = moveDrag(
        session,
        { x, y, time },
        { hasTextSelection, isBlocked, innerCanScroll: () => false, editor: () => el }
      )
      if (move.type === 'scroll') move.el.scrollLeft = move.scrollLeft
      return move
    },
    release(x: number, time: number, cancelled = false) {
      return releaseDrag(session, { x, time }, cancelled, {
        width: W,
        current: opts.current ?? 'left',
        hasTextSelection,
        isBlocked,
      })
    },
  }
}

describe('ゆっくりドラッグと素早いスワイプの振り分け（#446）', () => {
  it('50ms超の間隔で続く遅いドラッグは横スクロールになり、ペインは切り替わらない', () => {
    const d = setup()
    expect(d.move(180, 100).type).toBe('none')
    expect(d.move(160, 200).type).toBe('scroll')
    d.move(20, 900)
    expect(d.el.scrollLeft).toBe(180)
    expect(d.release(20, 900)).toEqual({ suppressClick: true, target: null })
  })

  it('止まってから払うとペイン移動になる', () => {
    const d = setup()
    d.move(197, 20) // ロック距離未満の揺れ
    expect(d.move(180, 600).type).toBe('none')
    expect(d.move(150, 616).type).toBe('pan')
    expect(d.release(100, 650)?.target).toBe('right')
  })

  it('slow 確定後は加速しても端に着いても横スクロールのまま', () => {
    const d = setup({ overflow: 100 })
    d.move(185, 100)
    d.move(170, 200)
    expect(d.move(20, 216).type).toBe('scroll')
    expect(d.move(10, 232).type).toBe('scroll')
    expect(d.release(10, 232)?.target).toBeNull()
  })

  it('判定前の1回だけで離すと払い扱い。閾値未満なら戻る', () => {
    const far = setup()
    far.move(80, 500)
    expect(far.release(80, 510)?.target).toBe('right')
    const near = setup()
    near.move(185, 500)
    expect(near.release(185, 800)?.target).toBe('left')
  })

  it('判定待ちの cancel・縦移動・選択・オーバーレイではペインに触らない', () => {
    const cancelled = setup()
    cancelled.move(80, 500)
    expect(cancelled.release(80, 510, true)).toBeNull()

    const vertical = setup()
    vertical.move(180, 500)
    vertical.move(180, 600, 200)
    expect(vertical.release(80, 610)).toBeNull()

    for (const key of ['selected', 'blocked'] as const) {
      const d = setup()
      d.move(80, 500)
      d.state[key] = true
      expect(d.release(80, 510)).toBeNull()
    }
  })

  it('スクロール中に選択が始まったら止め、click も抑止しない', () => {
    const d = setup()
    d.move(185, 100)
    d.move(170, 200)
    d.state.selected = true
    expect(d.move(100, 300)).toEqual({ type: 'revert', settle: false })
    expect(d.move(50, 400).type).toBe('none')
    expect(d.el.scrollLeft).toBe(30)
    expect(d.release(50, 400)).toEqual({ suppressClick: false, target: null })
  })

  it('はみ出しなし・端では遅くても即ロックしてペイン移動', () => {
    expect(setup({ overflow: 0 }).move(185, 500).type).toBe('pan')
    expect(setup({ scrollLeft: 500 }).move(185, 500).type).toBe('pan')
    expect(setup({ scrollLeft: 0 }).move(215, 500).type).toBe('pan')
  })

  it('解放時の速度にはロック前の点を含めない', () => {
    // ロック前の点(195)を含めると速度が足りず戻ってしまう
    const d = setup({ overflow: 0 })
    d.move(195, 500)
    d.move(188, 590)
    expect(d.release(160, 600)?.target).toBe('right')
  })
})
