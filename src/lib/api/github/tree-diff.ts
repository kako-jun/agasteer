/**
 * GitHub の `POST /git/trees` を「`base_tree` ＋差分」で送るための差分の組み立て（純粋層・#426）
 *
 * Push の上の層（github.ts）は、今までどおり「できあがる tree の全エントリ」（目標）を組み立てる。
 * ここでは、Push の開始時に読んだ親コミットの tree（`baseEntries`）と目標を比べて、
 * `base_tree` に当てる差分だけを作る。送った結果の tree は、目標を `base_tree` なしで送った場合と同じになる:
 *
 * - 目標のうち、内容（`content`）を持つ項目は、そのまま送る
 * - 目標のうち、SHA だけの項目は、base に同じパス・同じ SHA・同じ mode の blob があれば送らない
 *   （`base_tree` が保持する）。違えば、そのまま送る
 * - base の blob のうち、目標に無いパスは `sha: null` で消す。消すのは base に実在するパスだけ
 *   （存在しないパスの `sha: null` は 422 `GitRPC::BadObjectState`。#426 の実測）。
 *   ディレクトリは、中のファイルが全部消えれば一緒に消える（実測）ので、ディレクトリのパスは送らない
 *
 * 次のときは差分にせず、従来の全エントリ（`base_tree` なし）で送る（`kind: 'full'`）。どれも実データでは稀で、
 * 実 GitHub での `base_tree` の振る舞いを確かめていない組み合わせ:
 * - base が空（初回 Push・全ファイルを消した直後）。差分にしても送る量は変わらない
 * - 目標に同じパスが 2 回ある（どちらを書くかの扱いを従来と変えない）
 * - 目標に blob でない項目、内容も SHA も無い項目がある
 * - base に blob・tree 以外のエントリ（サブモジュール＝`commit`）がある。従来の全エントリ方式は、
 *   これを目標に含めないので消える。`sha: null` で同じ結果になるかは確かめていない
 * - ファイルとディレクトリの入れ替え（リーフ `sub.md` と子ノート `sub.md`）。base のファイルの下に目標のパスがある、
 *   または base のディレクトリと同じパスに目標のファイルがある
 * - 差分が空（変更が無い Push はここに来ないが、空の `tree` を送らない）
 */

import type { RemoteTreeEntry } from '../remote/types'
import type { TreeItem } from './push-tree'

/** 消す項目（`sha: null`）。mode と type は base のエントリの値 */
export interface TreeDeleteItem {
  path: string
  mode: string
  type: 'blob'
  sha: null
}

export type TreeDiffItem = TreeItem | TreeDeleteItem

/** 差分にしなかった理由（診断・テスト用の固定分類） */
export type TreeFullReason =
  | 'no-base'
  | 'duplicate-path'
  | 'malformed-item'
  | 'non-blob-base-entry'
  | 'type-change'
  | 'empty-diff'

export type TreeDiffPlan =
  | { kind: 'diff'; items: TreeDiffItem[] }
  | { kind: 'full'; reason: TreeFullReason }

/** `a/b/c` → [`a`, `a/b`]（自分自身は含めない） */
function parentDirs(path: string): string[] {
  const segs = path.split('/')
  const out: string[] = []
  for (let i = 1; i < segs.length; i++) out.push(segs.slice(0, i).join('/'))
  return out
}

/**
 * 親コミットの tree（`baseEntries`。GitHub の `recursive=1` の一覧。truncated のときは Push 自体が中止なので、
 * ここには来ない）と、目標の全エントリ（`target`）から、`base_tree` に当てる差分を作る。
 *
 * 並び: 送る項目は目標の並びのまま（目標から送らない項目を抜いただけ）、そのあとに消す項目を base の並びで。
 */
export function planTreeDiff(baseEntries: RemoteTreeEntry[], target: TreeItem[]): TreeDiffPlan {
  const baseBlobs = new Map<string, RemoteTreeEntry>()
  const baseDirs = new Set<string>()
  for (const e of baseEntries) {
    if (e.type === 'blob') baseBlobs.set(e.path, e)
    else if (e.type === 'tree') baseDirs.add(e.path)
    else return { kind: 'full', reason: 'non-blob-base-entry' }
  }
  if (baseBlobs.size === 0) return { kind: 'full', reason: 'no-base' }
  // 一覧に tree の行が無くても（応答の形が違っても）、ファイルのパスからディレクトリを補う
  for (const p of baseBlobs.keys()) for (const d of parentDirs(p)) baseDirs.add(d)

  const targetPaths = new Set<string>()
  for (const item of target) {
    if (item.type !== 'blob') return { kind: 'full', reason: 'malformed-item' }
    if (item.content === undefined && !item.sha) return { kind: 'full', reason: 'malformed-item' }
    if (targetPaths.has(item.path)) return { kind: 'full', reason: 'duplicate-path' }
    targetPaths.add(item.path)
    // ファイル ↔ ディレクトリの入れ替え
    if (baseDirs.has(item.path)) return { kind: 'full', reason: 'type-change' }
    for (const d of parentDirs(item.path)) {
      if (baseBlobs.has(d)) return { kind: 'full', reason: 'type-change' }
    }
  }

  const items: TreeDiffItem[] = []
  for (const item of target) {
    if (item.content === undefined) {
      const base = baseBlobs.get(item.path)
      if (base && base.sha === item.sha && base.mode === item.mode) continue
    }
    items.push(item)
  }
  for (const [path, base] of baseBlobs) {
    if (!targetPaths.has(path)) items.push({ path, mode: base.mode, type: 'blob', sha: null })
  }
  if (items.length === 0) return { kind: 'full', reason: 'empty-diff' }
  return { kind: 'diff', items }
}
