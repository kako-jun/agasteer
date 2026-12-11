/**
 * 壊れたリモートの metadata.json から、手元の構造を引き継ぐ（#394）
 *
 * `pull-map.ts` は fetch・settings・stores に触れない純粋層なので、`buildPushMetadata`
 * （push-tree.ts。仮想リーフの定数を通じて stores を読み込む）を使うこの関数は別ファイルに置く。
 */

import type { Leaf, Metadata, Note } from '../../types'
import { buildPushMetadata } from './push-tree'

/**
 * リモートの metadata.json が壊れているとき（#394）に、Pull の構造づくりへ渡す metadata を返す。
 *
 * 本文はリモートの tree から取り込み、ノート・リーフの ID・order・バッジは手元のものを引き継ぐ
 * （`buildWorldStructure` がパスで引き当てる。手元に無いパスだけ新規の ID になる）。
 * 手元のノート・リーフから、Push が書くのと同じ規則（`buildPushMetadata`）でパスをキーにした metadata を作る。
 * 手元が空（初回 Pull）や未指定なら、引き継ぐものがないので初期値。pushCount は壊れたリモートの値が
 * 分からないので 0（従来の初期値と同じ）。`localMetadata` は、Git にファイルの無い仮想リーフ
 * （Priority）のバッジを引き継ぐための手元の metadata（Home だけ）。
 */
export function carryOverLocalMetadata(
  local: LocalStructure | undefined,
  world: 'home' | 'archive'
): Metadata {
  if (!local) return { version: 1, notes: {}, leaves: {}, pushCount: 0 }
  return buildPushMetadata({
    notes: local.notes,
    leaves: local.leaves,
    localMetadata: local.metadata,
    existingMetadata: local.metadata ?? { version: 1, notes: {}, leaves: {}, pushCount: 0 },
    pushCount: 0,
    world,
  })
}

/** Pull の前の、手元のノート・リーフ（壊れたリモートの metadata.json から構造を引き継ぐ元。#394） */
export interface LocalStructure {
  notes: Note[]
  leaves: Leaf[]
  /** 手元の metadata（Priority のバッジの引き継ぎ用。Home だけ） */
  metadata?: Metadata
}
