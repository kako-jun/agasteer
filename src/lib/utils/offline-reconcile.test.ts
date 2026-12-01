import { describe, expect, it } from 'vitest'
import type { Leaf } from '../types'
import { reconcileOfflineLeaf } from './offline-reconcile'

const leaf = (content: string, badgeIcon = ''): Leaf => ({
  id: '__offline__',
  title: 'Offline',
  noteId: '',
  content,
  order: -1,
  updatedAt: 1,
  badgeIcon,
  badgeColor: '',
})

describe('reconcileOfflineLeaf (#325)', () => {
  it.each([
    ['相手だけが変えた', 'a', 'a', 'b', 'b'],
    ['自分だけが変えた', 'a', 'b', 'a', 'b'],
    ['同じ内容になった', 'a', 'b', 'b', 'b'],
    ['相手が自分の内容を含む', 'a', 'ab', 'abc', 'abc'],
    ['自分が相手の内容を含む', 'a', 'abc', 'ab', 'abc'],
    ['両方が別々に変えた', 'a', 'x', 'y', 'x\n\n---\n\ny'],
  ])('本文: %s', (_name, base, mine, theirs, expected) => {
    expect(reconcileOfflineLeaf(leaf(base), leaf(mine), leaf(theirs)).content).toBe(expected)
  })

  it('レコードがなかった場合、空と初期文言は変更なしとして扱う', () => {
    expect(reconcileOfflineLeaf(null, leaf(''), leaf('memo')).content).toBe('memo')
    expect(reconcileOfflineLeaf(null, leaf('# Offline\n\n'), leaf('memo')).content).toBe('memo')
  })

  it('バッジは自分が変えていれば自分、そうでなければ相手', () => {
    const base = leaf('a', 'old')
    expect(reconcileOfflineLeaf(base, leaf('a', 'old'), leaf('a', 'theirs')).badgeIcon).toBe(
      'theirs'
    )
    expect(reconcileOfflineLeaf(base, leaf('a', 'mine'), leaf('a', 'theirs')).badgeIcon).toBe(
      'mine'
    )
  })
})
