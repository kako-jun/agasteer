/**
 * #446: 2本指の横ドラッグで、縦向きエディタの長い行を横スクロールする。
 *
 * 1本指の横ドラッグは常にペイン移動（pane-pager.ts）なので、横スクロールは
 * 指の本数で分ける。画面上の指を数え、エディタに触れた指を含む2本の間だけ
 * 指の中心の移動量で scrollLeft を動かす。
 */

export interface ScrollTarget {
  scrollWidth: number
  clientWidth: number
  scrollLeft: number
}

interface Finger<E> {
  x: number
  editor: E | null
}

export function createTwoFingerScroll<E extends ScrollTarget>() {
  const fingers = new Map<number, Finger<E>>()
  // position は丸め前の scrollLeft
  let scroll: { el: E; ids: number[]; center: number; position: number } | null = null

  const centerOf = (ids: number[]) =>
    ids.reduce((sum, id) => sum + fingers.get(id)!.x, 0) / ids.length

  return {
    /**
     * 指が触れた。戻り値は画面に触れている指の本数。isPrimary は最初の指なので、
     * 離れたイベントを取りこぼしていてもそこで数え直す
     */
    down(id: number, isPrimary: boolean, x: number, editor: E | null): number {
      if (isPrimary) fingers.clear()
      scroll = null
      fingers.set(id, { x, editor })
      if (fingers.size === 2) {
        const [first, second] = fingers.values()
        // 1本指のドラッグ中はカラムが inert なので、2本目はエディタに当たらない
        const el = first.editor ?? second.editor
        if (el) {
          const ids = [...fingers.keys()]
          scroll = { el, ids, center: centerOf(ids), position: el.scrollLeft }
        }
      }
      return fingers.size
    },

    move(id: number, x: number) {
      const finger = fingers.get(id)
      if (!finger) return
      finger.x = x
      if (!scroll || !scroll.ids.includes(id)) return
      const center = centerOf(scroll.ids)
      const max = scroll.el.scrollWidth - scroll.el.clientWidth
      scroll.position = Math.max(0, Math.min(max, scroll.position - (center - scroll.center)))
      scroll.center = center
      scroll.el.scrollLeft = scroll.position
    },

    /** 指が離れた／打ち切られた。2本の片方でも離れたら終わり */
    up(id: number) {
      if (scroll?.ids.includes(id)) scroll = null
      fingers.delete(id)
    },
  }
}
