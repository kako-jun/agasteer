import { describe, expect, it, beforeEach } from 'vitest'

import type { Leaf, Note } from '../types'

// 実際の dirty-tracking（detectDirtyIds を通す）で、Push が「変更なし」で終わったあとの
// ベースライン更新を確かめる（#400）。core-state は localStorage に触れるのでスタブしてから動的 import する。
const store = new Map<string, string>()
;(globalThis as any).localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
  clear: () => store.clear(),
  key: (i: number) => Array.from(store.keys())[i] ?? null,
  get length() {
    return store.size
  },
}

const { notes, leaves, isDirty } = await import('./core-state.svelte')
const { setLastPushedSnapshot, refreshDirtyState, clearAllChanges } =
  await import('./dirty-tracking')

const note: Note = { id: 'n1', name: 'Note', parentId: null, order: 0 } as Note
const leaf = (content: string): Leaf =>
  ({ id: 'l1', noteId: 'n1', title: 'Doc', content, updatedAt: 1, order: 0 }) as Leaf

/** git-push.ts の noChanges 分岐と同じ呼び方（固定 snapshot でベースラインを揃えて再計算） */
function alignBaselineWithSnapshot(snapshot: { notes: Note[]; leaves: Leaf[] }) {
  setLastPushedSnapshot(snapshot.notes, snapshot.leaves)
  refreshDirtyState()
}

describe('noChanges 後のベースライン更新（実 store・#400）', () => {
  beforeEach(() => {
    notes.value = [note]
    leaves.value = [leaf('orig')]
    setLastPushedSnapshot([], [])
    clearAllChanges()
  })

  it('ベースラインが古くて dirty だった端末が、リモートと同じ snapshot で揃えると dirty でなくなる', () => {
    refreshDirtyState()
    expect(isDirty.value).toBe(true)

    alignBaselineWithSnapshot({ notes: [note], leaves: [leaf('orig')] })

    expect(isDirty.value).toBe(false)
  })

  it('await 中の編集は snapshot に吸収されず、dirty のまま残る', () => {
    const snapshot = { notes: [note], leaves: [leaf('orig')] }
    leaves.value = [leaf('orig + new')]

    alignBaselineWithSnapshot(snapshot)

    expect(isDirty.value).toBe(true)
  })
})
