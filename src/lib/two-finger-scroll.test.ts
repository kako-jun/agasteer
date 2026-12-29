import { describe, it, expect, vi } from 'vitest'
import {
  createTwoFingerScroll,
  cancelDragForMultiTouch,
  EDGE_PARTNER_WAIT_MS,
  type ScrollTarget,
} from './two-finger-scroll'

function setup(scrollLeft = 0) {
  const el: ScrollTarget = { clientWidth: 300, scrollWidth: 800, scrollLeft }
  return { el, fingers: createTwoFingerScroll<ScrollTarget>() }
}

describe('2本指の横スクロール（#446）', () => {
  it('指の中心の移動量だけ scrollLeft を動かし、端で止まる', () => {
    const { el, fingers } = setup()
    expect(fingers.down(1, true, 200, el, false, 0)).toBe(1)
    expect(fingers.down(2, false, 300, el, false, 0)).toBe(2)
    fingers.move(1, 140)
    expect(el.scrollLeft).toBe(30)
    fingers.move(2, 240)
    expect(el.scrollLeft).toBe(60)
    fingers.move(1, -2000)
    expect(el.scrollLeft).toBe(500)
    // 端を越えた分は持ち越さず、戻せばすぐ動く
    fingers.move(1, -1980)
    expect(el.scrollLeft).toBe(490)
  })

  it('1本指では動かさない', () => {
    const { el, fingers } = setup()
    fingers.down(1, true, 200, el, false, 0)
    fingers.move(1, 100)
    expect(el.scrollLeft).toBe(0)
  })

  it('片方が離れたら、残った指では動かない', () => {
    const { el, fingers } = setup()
    fingers.down(1, true, 200, el, false, 0)
    fingers.down(2, false, 300, el, false, 0)
    fingers.up(2)
    fingers.move(1, 100)
    expect(el.scrollLeft).toBe(0)
    // 指を置き直せば再び2本
    expect(fingers.down(3, false, 300, el, false, 0)).toBe(2)
    fingers.move(3, 260)
    expect(el.scrollLeft).toBe(20)
  })

  it('3本目が触れたら止める', () => {
    const { el, fingers } = setup()
    fingers.down(1, true, 200, el, false, 0)
    fingers.down(2, false, 300, el, false, 0)
    expect(fingers.down(3, false, 250, el, false, 0)).toBe(3)
    fingers.move(1, 100)
    expect(el.scrollLeft).toBe(0)
  })

  it.each([0, 1])('%i番目の指がエディタの外でも、もう片方のエディタを動かす', (outside) => {
    const { el, fingers } = setup()
    const targets = [el, el].map((e, i) => (i === outside ? null : e))
    fingers.down(1, true, 200, targets[0], false, 0)
    fingers.down(2, false, 300, targets[1], false, 0)
    fingers.move(2, 260)
    expect(el.scrollLeft).toBe(20)
  })

  it('どちらの指もエディタの外なら動かさない', () => {
    const { el, fingers } = setup()
    fingers.down(1, true, 200, null, false, 0)
    fingers.down(2, false, 300, null, false, 0)
    fingers.move(2, 100)
    expect(el.scrollLeft).toBe(0)
  })

  it('離れたイベントを取りこぼしても、次の最初の指で数え直す', () => {
    const { el, fingers } = setup()
    fingers.down(1, true, 200, el, false, 0)
    expect(fingers.down(2, true, 200, el, false, 0)).toBe(1)
  })
})

describe('画面端から始まった指（#446）', () => {
  it('端でない指が触れていれば、端の指は2本目', () => {
    const { el, fingers } = setup()
    fingers.down(1, true, 200, el, false, 0)
    // 相手を待つ時間は関係ない
    expect(fingers.down(2, false, 295, null, true, 5000)).toBe(2)
    fingers.move(2, 255)
    expect(el.scrollLeft).toBe(20)
    fingers.up(2)
    fingers.move(1, 100)
    expect(el.scrollLeft).toBe(20)
  })

  it.each([EDGE_PARTNER_WAIT_MS - 1, EDGE_PARTNER_WAIT_MS])(
    '端の指が先でも、%ims 後の指とで2本指になる',
    (delay) => {
      const { el, fingers } = setup()
      expect(fingers.down(1, true, 5, el, true, 1000)).toBeNull()
      // 待つ間の移動は、2本指になる前なので scrollLeft に含めない
      fingers.move(1, 25)
      expect(fingers.down(2, false, 200, el, false, 1000 + delay)).toBe(2)
      expect(el.scrollLeft).toBe(0)
      fingers.move(1, -15)
      expect(el.scrollLeft).toBe(20)
    }
  )

  it('長く端に置いた指は無視し、次の指は1本目', () => {
    const { el, fingers } = setup()
    fingers.down(1, true, 5, el, true, 1000)
    const late = 1000 + EDGE_PARTNER_WAIT_MS + 1
    expect(fingers.down(2, false, 200, el, false, late)).toBe(1)
    fingers.move(2, 100)
    fingers.move(1, 100)
    expect(el.scrollLeft).toBe(0)
    fingers.up(1)
    expect(fingers.down(3, false, 300, el, false, late)).toBe(2)
  })

  it('待つ間に離れた端の指（up / cancel）は数えない', () => {
    const { el, fingers } = setup()
    fingers.down(1, true, 5, el, true, 0)
    fingers.up(1)
    expect(fingers.down(2, false, 200, el, false, 10)).toBe(1)
  })

  it('2本指の最中に端に指が触れても、横スクロールは続く', () => {
    const { el, fingers } = setup()
    fingers.down(1, true, 200, el, false, 0)
    fingers.down(2, false, 300, el, false, 0)
    expect(fingers.down(3, false, 5, el, true, 0)).toBeNull()
    fingers.move(2, 260)
    expect(el.scrollLeft).toBe(20)
  })

  it('端の指が isPrimary なら、取りこぼした指を数え直す', () => {
    const { el, fingers } = setup()
    fingers.down(1, true, 200, el, false, 0)
    expect(fingers.down(2, true, 5, el, true, 0)).toBeNull()
    expect(fingers.down(3, false, 200, el, false, EDGE_PARTNER_WAIT_MS + 1)).toBe(1)
  })
})

describe('2本目の指でペインのドラッグを取り消す（#446）', () => {
  it.each([
    [{ locked: true }, 1],
    [{ locked: false }, 0],
    [null, 0],
  ])('%o は %i 回戻して捨てる', (drag, times) => {
    const restore = vi.fn()
    expect(cancelDragForMultiTouch(drag, restore)).toBeNull()
    expect(restore).toHaveBeenCalledTimes(times)
  })
})
