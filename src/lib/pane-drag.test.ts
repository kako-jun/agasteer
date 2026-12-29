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
    release(x: number, time: number, cancelled = false, y = 100) {
      return releaseDrag(session, { x, y, time }, cancelled, {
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

// 指の軌跡 position(0..1) を hz の pointermove にして流し、離すまで実行する
function replay(distance: number, ms: number, hz: number, dwell: number, position = minimumJerk) {
  const d = setup({ overflow: 600 })
  const types = new Set<string>()
  let x = 200
  let time = 0
  for (let i = 1; (i - 1) * (1000 / hz) < ms; i++) {
    const elapsed = Math.min(ms, i * (1000 / hz))
    const next = Math.round((200 - distance * position(elapsed / ms)) * 10) / 10
    if (next === x) continue // 動きがなければ pointermove は来ない
    x = next
    time = dwell + elapsed
    types.add(d.move(x, time).type)
  }
  types.delete('none')
  return { types: [...types], target: d.release(x, time)?.target, scrollLeft: d.el.scrollLeft }
}

const minimumJerk = (s: number) => 10 * s ** 3 - 15 * s ** 4 + 6 * s ** 5

const timings = [60, 120].flatMap((hz) => [0, 30, 80].map((dwell) => [hz, dwell]))

describe('動き出しの加速を含めた振り分け（#446）', () => {
  it.each([
    [100, 150],
    [150, 200],
    [200, 200],
    [200, 250],
  ])('加速する払い %ipx/%ims はペイン移動', (distance, ms) => {
    for (const [hz, dwell] of timings) {
      const result = replay(distance, ms, hz, dwell)
      expect(result, `${hz}Hz dwell ${dwell}`).toEqual({
        types: ['pan'],
        target: 'right',
        scrollLeft: 0,
      })
    }
  })

  it.each([
    [90, 300],
    [150, 500],
    [150, 1000],
    [300, 1000],
  ])('平均 0.3px/ms 以下のドラッグ %ipx/%ims は横スクロール', (distance, ms) => {
    for (const position of [minimumJerk, (s: number) => s]) {
      for (const [hz, dwell] of timings) {
        const result = replay(distance, ms, hz, dwell, position)
        expect(result.types, `${hz}Hz dwell ${dwell}`).toEqual(['scroll'])
        expect(result.target).toBeNull()
        expect(result.scrollLeft).toBeCloseTo(distance)
      }
    }
  })

  it('55ms 間隔の遅いドラッグも横スクロールに確定する', () => {
    const d = setup()
    d.move(188, 55)
    d.move(176, 110)
    expect(d.move(164, 165).type).toBe('scroll')
  })

  it('確定までは何も動かさず、確定時に指の位置へ追いつく', () => {
    const d = setup()
    expect(d.move(196, 16).type).toBe('none')
    expect(d.move(188, 48).type).toBe('none') // ロック条件成立
    expect(d.move(182, 64).type).toBe('none')
    expect(d.el.scrollLeft).toBe(0)
    expect(d.move(178, 80).type).toBe('scroll')
    expect(d.el.scrollLeft).toBe(22)
  })

  it('指を置いて揺れてから加速して払ってもペイン移動になる', () => {
    const d = setup()
    for (let t = 16; t <= 500; t += 16) d.move(t % 32 ? 199 : 201, t)
    const types = new Set<string>()
    for (let i = 1; i <= 9; i++) {
      const x = 200 - 100 * minimumJerk(i / 9)
      types.add(d.move(x, 496 + i * 16.7).type)
    }
    types.delete('none')
    expect([...types]).toEqual(['pan'])
  })

  it.each([4, 6, 9])('指を置いて%ipxずれてから払ってもペイン移動になる', (drift) => {
    const d = setup()
    const rest = 200 - drift
    for (let t = 200; t <= 400; t += 16) d.move(rest, t)
    const types = new Set<string>()
    for (let i = 1; i <= 9; i++) {
      const x = rest - 100 * minimumJerk(i / 9)
      types.add(d.move(x, 392 + i * 16.7).type)
    }
    types.delete('none')
    expect([...types]).toEqual(['pan'])
  })

  it('静止後の緩い加速の払いはペイン移動になる', () => {
    const d = setup()
    for (let t = 16; t <= 200; t += 16) d.move(t % 32 ? 199 : 201, t)
    const types = new Set<string>()
    ;[1, 4, 10, 19, 31, 46, 64, 85, 110, 140].forEach((distance, i) => {
      types.add(d.move(200 - distance, 216 + i * 16).type)
    })
    types.delete('none')
    expect([...types]).toEqual(['pan'])
  })

  it('60ms空いて16ms間隔で2回を繰り返す遅いドラッグは横スクロールに確定する', () => {
    const d = setup()
    let type = 'none'
    let time = 0
    let x = 200
    for (let i = 0; i < 12 && type === 'none'; i++) {
      time += i % 3 === 0 ? 60 : 16
      x -= i % 3 === 0 ? 8 : 3
      type = d.move(x, time).type
    }
    expect(type).toBe('scroll')
  })

  it('確定待ちから10px以内へ戻して離すと、何もせず click も抑止しない', () => {
    const d = setup()
    d.move(185, 500)
    expect(d.release(195, 520)).toBeNull()
  })

  it('確定待ちから斜めに流れて離すと払い扱いしない', () => {
    const d = setup()
    d.move(80, 500)
    d.move(150, 510, 180)
    expect(d.release(150, 520, false, 180)).toBeNull()
  })

  it('端を越えた指を戻すと、戻し始めた分だけすぐ動く', () => {
    const d = setup({ overflow: 100 })
    d.move(188, 100)
    d.move(176, 200)
    d.move(20, 300)
    expect(d.el.scrollLeft).toBe(100)
    d.move(30, 400)
    expect(d.el.scrollLeft).toBe(90)
  })
})
