/**
 * #446: 2本指の横ドラッグで、縦向きエディタの長い行を横スクロールする。
 *
 * 1本指の横ドラッグは常にペイン移動（pane-pager.ts）なので、横スクロールは
 * 指の本数で分ける。画面上の指を数え、エディタに触れた指を含む2本の間だけ
 * 指の中心の移動量で scrollLeft を動かす。
 */

/** 画面端から先に触れた指を、2本指の1本目とみなして待つ時間（ms） */
export const EDGE_PARTNER_WAIT_MS = 300

export interface ScrollTarget {
  scrollWidth: number
  clientWidth: number
  scrollLeft: number
}

interface Finger<E> {
  x: number
  editor: E | null
}

/**
 * 2本目の指が触れたときに、1本指で始めたペインのドラッグを捨てる。
 * ロック済み（トラックが指に追従中）なら restore で元の位置へ戻す。
 * 戻り値は新しいドラッグ状態（常に null）
 */
export function cancelDragForMultiTouch(
  drag: { locked: boolean } | null,
  restore: () => void
): null {
  if (drag?.locked) restore()
  return null
}

export function createTwoFingerScroll<E extends ScrollTarget>() {
  const fingers = new Map<number, Finger<E>>()
  // position は丸め前の scrollLeft
  let scroll: { el: E; ids: number[]; center: number; position: number } | null = null

  // 画面端から先に触れた指。次の指がすぐ来るまでは数えない
  let edge: (Finger<E> & { id: number; time: number }) | null = null

  const centerOf = (ids: number[]) =>
    ids.reduce((sum, id) => sum + fingers.get(id)!.x, 0) / ids.length

  return {
    /**
     * 指が触れた。戻り値は数えている指の本数。isPrimary は最初の指なので、
     * 離れたイベントを取りこぼしていてもそこで数え直す。
     * 画面端（atEdge）から始まった指は、端でない指が1本触れていれば2本目に
     * 数える。先に触れた場合は OS のジェスチャーに譲って null を返し、
     * EDGE_PARTNER_WAIT_MS 以内に次の指が来たら2本指にする。それを過ぎたら
     * 無視する（次の指が1本指としてペインを動かせるように）
     */
    down(
      id: number,
      isPrimary: boolean,
      x: number,
      editor: E | null,
      atEdge: boolean,
      time: number
    ): number | null {
      if (isPrimary) {
        fingers.clear()
        scroll = null
        edge = null
      }
      // 端の指を数えるのは相手がいるときだけ
      const partner = edge && time - edge.time <= EDGE_PARTNER_WAIT_MS ? edge : null
      if (atEdge && !partner && fingers.size !== 1) {
        if (fingers.size === 0) edge = { id, x, editor, time }
        return null
      }
      if (partner) fingers.set(partner.id, partner)
      edge = null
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
      if (edge?.id === id) edge.x = x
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
      if (edge?.id === id) edge = null
      fingers.delete(id)
    },
  }
}
