/**
 * 複数タブで変わったオフラインリーフを合わせる（#325、純粋関数）
 */

import type { Leaf } from '../types'
import { getOfflineLeafInitialContent } from './offline'

export const OFFLINE_CONTENT_SEPARATOR = '\n\n---\n\n'

/** 空の内容は初期文言として表示・保存されるので、同じものとして扱う */
const normalize = (content: string | undefined) => content || getOfflineLeafInitialContent()
const badgeOf = (leaf: Leaf | null) => `${leaf?.badgeIcon ?? ''}\n${leaf?.badgeColor ?? ''}`

export function isSameOfflineLeaf(a: Leaf, b: Leaf): boolean {
  return normalize(a.content) === normalize(b.content) && badgeOf(a) === badgeOf(b)
}

function reconcileContent(base: string, mine: string, theirs: string): string {
  if (mine === theirs || theirs === base) return mine
  if (mine === base) return theirs
  // 片方がもう片方を含むなら、重ねない
  if (theirs.includes(mine)) return theirs
  if (mine.includes(theirs)) return mine
  return mine + OFFLINE_CONTENT_SEPARATOR + theirs
}

/**
 * base から mine（このタブ）と theirs（他のタブ）に分かれた内容を合わせる。
 * 片方だけが変わっていればそちら。両方の本文が変わっていれば、どちらも残す。
 * バッジは 1 つなので、このタブが変えていればこのタブのもの。
 */
export function reconcileOfflineLeaf(base: Leaf | null, mine: Leaf, theirs: Leaf): Leaf {
  const badge = badgeOf(mine) === badgeOf(base) ? theirs : mine
  return {
    ...mine,
    content: reconcileContent(
      normalize(base?.content),
      normalize(mine.content),
      normalize(theirs.content)
    ),
    badgeIcon: badge.badgeIcon ?? '',
    badgeColor: badge.badgeColor ?? '',
    updatedAt: Math.max(mine.updatedAt, theirs.updatedAt),
  }
}
