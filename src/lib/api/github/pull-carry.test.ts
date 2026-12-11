// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'

import type { Leaf, Note } from '../../types'
import { carryOverLocalMetadata } from './pull-carry'
import { buildWorldStructure, type TreeEntry } from './pull-map'

const note = (o: Partial<Note> & Pick<Note, 'id' | 'name'>): Note => ({ order: 0, ...o })
const leaf = (o: Partial<Leaf> & Pick<Leaf, 'id' | 'title' | 'noteId'>): Leaf => ({
  content: '',
  updatedAt: 100,
  order: 0,
  ...o,
})
const blob = (path: string): TreeEntry => ({ path, type: 'blob', sha: `sha-${path}` })

const ids = () => {
  let n = 0
  return () => `new-${++n}`
}

// 手元: Work(order 1, バッジ付き) の下に a(order 5, バッジ付き)・b(order 6)、Home(order 0) の下に c(order 3)
const LOCAL_NOTES: Note[] = [
  note({ id: 'n-work', name: 'Work', order: 1, badgeIcon: 'star', badgeColor: '#f00' }),
  note({ id: 'n-home', name: 'Home', order: 0 }),
]
const LOCAL_LEAVES: Leaf[] = [
  leaf({
    id: 'l-a',
    title: 'a',
    noteId: 'n-work',
    order: 5,
    badgeIcon: 'heart',
    badgeColor: '#0f0',
  }),
  leaf({ id: 'l-b', title: 'b', noteId: 'n-work', order: 6 }),
  leaf({ id: 'l-c', title: 'c', noteId: 'n-home', order: 3 }),
]

describe('carryOverLocalMetadata (#394)', () => {
  it('手元が無ければ初期値（引き継ぐものがない）', () => {
    expect(carryOverLocalMetadata(undefined, 'home')).toEqual({
      version: 1,
      notes: {},
      leaves: {},
      pushCount: 0,
    })
    expect(carryOverLocalMetadata({ notes: [], leaves: [] }, 'home')).toEqual({
      version: 1,
      notes: {},
      leaves: {},
      pushCount: 0,
    })
  })

  it('手元の ID・order・バッジをパスをキーに引き継ぐ（pushCount は 0）', () => {
    const m = carryOverLocalMetadata({ notes: LOCAL_NOTES, leaves: LOCAL_LEAVES }, 'home')
    expect(m.pushCount).toBe(0)
    expect(m.notes.Work).toEqual({ id: 'n-work', order: 1, badgeIcon: 'star', badgeColor: '#f00' })
    expect(m.notes.Home).toEqual({ id: 'n-home', order: 0 })
    expect(m.leaves['Work/a.md']).toMatchObject({
      id: 'l-a',
      order: 5,
      badgeIcon: 'heart',
      badgeColor: '#0f0',
    })
    expect(m.leaves['Home/c.md']).toMatchObject({ id: 'l-c', order: 3 })
  })

  it('Priority（仮想リーフ）のバッジは手元の metadata から引き継ぐ（Home だけ）', () => {
    const priority = {
      id: '__priority__',
      updatedAt: 0,
      order: 0,
      badgeIcon: 'star',
      badgeColor: '#ff0000',
    }
    const meta = { version: 1, notes: {}, leaves: { __priority__: priority }, pushCount: 3 }
    const home = carryOverLocalMetadata({ notes: [], leaves: [], metadata: meta }, 'home')
    expect(home.leaves['__priority__']).toMatchObject({ badgeIcon: 'star', badgeColor: '#ff0000' })
    const archive = carryOverLocalMetadata({ notes: [], leaves: [], metadata: meta }, 'archive')
    expect(archive.leaves['__priority__']).toBeUndefined()
  })

  it('同名パスのリーフが手元に 2 つあっても、パスごとに 1 件だけ（後ろが勝つ）', () => {
    const m = carryOverLocalMetadata(
      {
        notes: [note({ id: 'n-work', name: 'Work' })],
        leaves: [
          leaf({ id: 'l-1', title: 'a', noteId: 'n-work', order: 0 }),
          leaf({ id: 'l-2', title: 'a', noteId: 'n-work', order: 1 }),
        ],
      },
      'home'
    )
    expect(Object.keys(m.leaves)).toEqual(['Work/a.md'])
    expect(m.leaves['Work/a.md'].id).toBe('l-2')
  })
})

describe('壊れたリモートの構造を手元で引き継いで buildWorldStructure に渡す (#394)', () => {
  const entries: TreeEntry[] = [
    blob('.agasteer/notes/Work/a.md'),
    blob('.agasteer/notes/Work/b.md'),
    blob('.agasteer/notes/Home/c.md'),
  ]

  it('全パスが手元と対応する: ID・order・バッジが手元のまま', () => {
    const metadata = carryOverLocalMetadata({ notes: LOCAL_NOTES, leaves: LOCAL_LEAVES }, 'home')
    const { notes, leafTargets } = buildWorldStructure({
      entries,
      basePath: '.agasteer/notes',
      metadata,
      idGenerator: ids(),
    })
    // order 昇順: Home(0) → Work(1)
    expect(notes.map((n) => [n.name, n.id, n.order, n.badgeIcon])).toEqual([
      ['Home', 'n-home', 0, undefined],
      ['Work', 'n-work', 1, 'star'],
    ])
    const byTitle = Object.fromEntries(leafTargets.map((t) => [t.title, t.leafMeta]))
    expect(byTitle.a).toMatchObject({ id: 'l-a', order: 5, badgeIcon: 'heart' })
    expect(byTitle.b).toMatchObject({ id: 'l-b', order: 6 })
    expect(byTitle.c).toMatchObject({ id: 'l-c', order: 3 })
  })

  it('一部のパスだけ手元と対応する: 無いパスだけ新しい ID（既存の ID は動かない）', () => {
    // 手元には Work/a だけ（b と c と Home はリモートで増えた）
    const metadata = carryOverLocalMetadata(
      { notes: [LOCAL_NOTES[0]], leaves: [LOCAL_LEAVES[0]] },
      'home'
    )
    const { notes, leafTargets } = buildWorldStructure({
      entries,
      basePath: '.agasteer/notes',
      metadata,
      idGenerator: ids(),
    })
    const work = notes.find((n) => n.name === 'Work')!
    const home = notes.find((n) => n.name === 'Home')!
    expect(work).toMatchObject({ id: 'n-work', order: 1, badgeIcon: 'star' })
    expect(home.id).toMatch(/^new-/)
    const byTitle = Object.fromEntries(leafTargets.map((t) => [t.title, t.leafMeta]))
    expect(byTitle.a).toMatchObject({ id: 'l-a', order: 5, badgeIcon: 'heart' })
    expect(byTitle.b.id).toMatch(/^new-/)
    expect(byTitle.c.id).toMatch(/^new-/)
    // 本文の対象（リモートの tree のリーフ）は 3 件とも残る
    expect(leafTargets.map((t) => t.title).sort()).toEqual(['a', 'b', 'c'])
  })

  it('手元が空（初回 Pull）: 従来どおり、すべて新しい ID・パス順の order', () => {
    const metadata = carryOverLocalMetadata({ notes: [], leaves: [] }, 'home')
    const { notes, leafTargets } = buildWorldStructure({
      entries,
      basePath: '.agasteer/notes',
      metadata,
      idGenerator: ids(),
    })
    expect(notes.every((n) => n.id.startsWith('new-'))).toBe(true)
    expect(leafTargets.every((t) => t.leafMeta.id.startsWith('new-'))).toBe(true)
    expect(leafTargets.map((t) => t.leafMeta.order)).toEqual([0, 1, 2])
  })

  it('2 階層のノート（親/子）の ID・order・バッジとその配下のリーフも引き継ぐ', () => {
    const localNotes: Note[] = [
      note({ id: 'n-p', name: 'Parent', order: 2 }),
      note({ id: 'n-c', name: 'Child', parentId: 'n-p', order: 4, badgeIcon: 'star' }),
    ]
    const localLeaves: Leaf[] = [
      leaf({ id: 'l-x', title: 'x', noteId: 'n-c', order: 8, badgeColor: '#00f' }),
    ]
    const metadata = carryOverLocalMetadata({ notes: localNotes, leaves: localLeaves }, 'home')
    expect(Object.keys(metadata.notes).sort()).toEqual(['Parent', 'Parent/Child'])
    const { notes, leafTargets } = buildWorldStructure({
      entries: [blob('.agasteer/notes/Parent/Child/x.md')],
      basePath: '.agasteer/notes',
      metadata,
      idGenerator: ids(),
    })
    const parent = notes.find((n) => n.name === 'Parent')!
    const child = notes.find((n) => n.name === 'Child')!
    expect(parent).toMatchObject({ id: 'n-p', order: 2 })
    expect(child).toMatchObject({ id: 'n-c', parentId: 'n-p', order: 4, badgeIcon: 'star' })
    expect(leafTargets[0]).toMatchObject({ noteId: 'n-c' })
    expect(leafTargets[0].leafMeta).toMatchObject({ id: 'l-x', order: 8, badgeColor: '#00f' })
  })

  it('手元にあってリモートに無いパスは取り込まれない（本文はリモートの tree が正）', () => {
    const metadata = carryOverLocalMetadata({ notes: LOCAL_NOTES, leaves: LOCAL_LEAVES }, 'home')
    const { leafTargets } = buildWorldStructure({
      entries: [blob('.agasteer/notes/Work/a.md')],
      basePath: '.agasteer/notes',
      metadata,
      idGenerator: ids(),
    })
    expect(leafTargets.map((t) => t.title)).toEqual(['a'])
  })
})
