import { describe, it, expect } from 'vitest'
import { createTwoFingerScroll, type ScrollTarget } from './two-finger-scroll'

function setup(scrollLeft = 0) {
  const el: ScrollTarget = { clientWidth: 300, scrollWidth: 800, scrollLeft }
  return { el, fingers: createTwoFingerScroll<ScrollTarget>() }
}

describe('2本指の横スクロール（#446）', () => {
  it('指の中心の移動量だけ scrollLeft を動かし、端で止まる', () => {
    const { el, fingers } = setup()
    expect(fingers.down(1, true, 200, el)).toBe(1)
    expect(fingers.down(2, false, 300, el)).toBe(2)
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
    fingers.down(1, true, 200, el)
    fingers.move(1, 100)
    expect(el.scrollLeft).toBe(0)
  })

  it('片方が離れたら、残った指では動かない', () => {
    const { el, fingers } = setup()
    fingers.down(1, true, 200, el)
    fingers.down(2, false, 300, el)
    fingers.up(2)
    fingers.move(1, 100)
    expect(el.scrollLeft).toBe(0)
    // 指を置き直せば再び2本
    expect(fingers.down(3, false, 300, el)).toBe(2)
    fingers.move(3, 260)
    expect(el.scrollLeft).toBe(20)
  })

  it('3本目が触れたら止める', () => {
    const { el, fingers } = setup()
    fingers.down(1, true, 200, el)
    fingers.down(2, false, 300, el)
    expect(fingers.down(3, false, 250, el)).toBe(3)
    fingers.move(1, 100)
    expect(el.scrollLeft).toBe(0)
  })

  it.each([0, 1])('%i番目の指がエディタの外でも、もう片方のエディタを動かす', (outside) => {
    const { el, fingers } = setup()
    const targets = [el, el].map((e, i) => (i === outside ? null : e))
    fingers.down(1, true, 200, targets[0])
    fingers.down(2, false, 300, targets[1])
    fingers.move(2, 260)
    expect(el.scrollLeft).toBe(20)
  })

  it('どちらの指もエディタの外なら動かさない', () => {
    const { el, fingers } = setup()
    fingers.down(1, true, 200, null)
    fingers.down(2, false, 300, null)
    fingers.move(2, 100)
    expect(el.scrollLeft).toBe(0)
  })

  it('離れたイベントを取りこぼしても、次の最初の指で数え直す', () => {
    const { el, fingers } = setup()
    fingers.down(1, true, 200, el)
    expect(fingers.down(2, true, 200, el)).toBe(1)
  })
})
