import { describe, expect, it } from 'vitest'
import type { Leaf, Note } from '../types'
import {
  matchLines,
  mergeLines,
  mergeText,
  mergeWorld,
  mergeWorldPreferRemote,
  sameWorldContent,
  worldOrderDiffers,
  type WorldSnapshot,
} from './three-way-merge'

function note(id: string, name: string, extra: Partial<Note> = {}): Note {
  return { id, name, order: 0, ...extra }
}

function leaf(
  id: string,
  noteId: string,
  title: string,
  content: string,
  extra: Partial<Leaf> = {}
): Leaf {
  return { id, noteId, title, content, updatedAt: 1, order: 0, ...extra }
}

const lines = (...xs: string[]) => xs.join('\n')

describe('matchLines (Myers)', () => {
  it('一致行を単調増加の対応として返す', () => {
    const a = ['a', 'b', 'c', 'd', 'e']
    const b = ['a', 'x', 'c', 'e', 'y']
    const m = Array.from(matchLines(a, b))
    expect(m).toEqual([0, -1, 2, -1, 3])
  })

  it('完全一致・空配列', () => {
    expect(Array.from(matchLines(['a', 'b'], ['a', 'b']))).toEqual([0, 1])
    expect(Array.from(matchLines([], ['a']))).toEqual([])
    expect(Array.from(matchLines(['a'], []))).toEqual([-1])
  })

  it('最長の共通部分を見つける（先頭・末尾が違っても中間を対応づける）', () => {
    const a = ['x', 'a', 'b', 'c', 'y']
    const b = ['p', 'a', 'b', 'c', 'q']
    expect(Array.from(matchLines(a, b))).toEqual([-1, 1, 2, 3, -1])
  })
})

describe('mergeText (diff3)', () => {
  const base = lines('1', '2', '3', '4', '5', '6', '7')

  it('離れた行の編集は両方を残す', () => {
    const local = lines('1', 'L2', '3', '4', '5', '6', '7')
    const remote = lines('1', '2', '3', '4', '5', 'R6', '7')
    expect(mergeText(base, local, remote)).toEqual({
      merged: lines('1', 'L2', '3', '4', '5', 'R6', '7'),
      conflicts: [],
    })
  })

  it('片側の追加と他方の離れた削除を両方残す', () => {
    const local = lines('0', '1', '2', '3', '4', '5', '6', '7')
    const remote = lines('1', '2', '3', '4', '5', '7')
    expect(mergeText(base, local, remote).merged).toBe(lines('0', '1', '2', '3', '4', '5', '7'))
  })

  it('双方が同じ変更をしたら1つにまとめる', () => {
    const both = lines('1', '2', 'X', '4', '5', '6', '7')
    expect(mergeText(base, both, both)).toEqual({ merged: both, conflicts: [] })
    const local = lines('1', '2', 'X', '4', '5', '6', 'L7')
    const remote = lines('1', '2', 'X', '4', '5', '6', '7')
    expect(mergeText(base, local, remote).merged).toBe(local)
  })

  it('同じ行の相反する編集は競合（該当行と双方の内容を返す）', () => {
    const local = lines('1', '2', 'L3', '4', '5', '6', '7')
    const remote = lines('1', '2', 'R3', '4', '5', '6', '7')
    const result = mergeText(base, local, remote)
    expect(result.merged).toBeNull()
    expect(result.conflicts).toEqual([
      { baseStart: 2, baseEnd: 3, base: ['3'], local: ['L3'], remote: ['R3'] },
    ])
  })

  it('隣接行の編集も安全側で競合にする', () => {
    const local = lines('1', 'L2', '3', '4', '5', '6', '7')
    const remote = lines('1', '2', 'R3', '4', '5', '6', '7')
    expect(mergeText(base, local, remote).merged).toBeNull()
  })

  it('同じ位置への別々の挿入は競合（挿入位置を返す）', () => {
    const local = lines('1', '2', 'L', '3', '4', '5', '6', '7')
    const remote = lines('1', '2', 'R', '3', '4', '5', '6', '7')
    const result = mergeText(base, local, remote)
    expect(result.merged).toBeNull()
    expect(result.conflicts[0]).toMatchObject({
      baseStart: 2,
      baseEnd: 2,
      local: ['L'],
      remote: ['R'],
    })
  })

  it('行の削除と同じ行の編集は競合', () => {
    const local = lines('1', '2', '4', '5', '6', '7')
    const remote = lines('1', '2', 'R3', '4', '5', '6', '7')
    const result = mergeText(base, local, remote)
    expect(result.merged).toBeNull()
    expect(result.conflicts[0]).toMatchObject({ local: [], remote: ['R3'] })
  })

  it('末尾改行の有無を保つ', () => {
    expect(mergeText('a\nb\n', 'A\nb\n', 'a\nb\nc\n').merged).toBe('A\nb\nc\n')
  })

  it('片側だけの変更・どちらも未変更', () => {
    expect(mergeText('a', 'a', 'b').merged).toBe('b')
    expect(mergeText('a', 'b', 'a').merged).toBe('b')
    expect(mergeText('a', 'a', 'a').merged).toBe('a')
  })

  it('大きな書き換えでも結果は安全側（競合）に倒れ、例外にならない', () => {
    const big = Array.from({ length: 3000 }, (_, i) => `line ${i}`)
    const local = big.map((l) => `${l} local`)
    const remote = big.map((l) => `${l} remote`)
    const result = mergeLines(big, local, remote)
    expect(result.merged).toBeNull()
    expect(result.conflicts.length).toBeGreaterThan(0)
  })

  it('大きなファイルの離れた編集はマージできる', () => {
    const big = Array.from({ length: 5000 }, (_, i) => `line ${i}`)
    const local = [...big]
    local[10] = 'local edit'
    const remote = [...big]
    remote[4000] = 'remote edit'
    const result = mergeLines(big, local, remote)
    expect(result.conflicts).toEqual([])
    expect(result.merged?.[10]).toBe('local edit')
    expect(result.merged?.[4000]).toBe('remote edit')
    expect(result.merged?.length).toBe(5000)
  })
})

describe('mergeWorld', () => {
  const base: WorldSnapshot = {
    notes: [note('n1', 'Work'), note('n2', 'Home', { order: 1 })],
    leaves: [
      leaf('a', 'n1', 'Todo', lines('one', 'two', 'three', 'four', 'five')),
      leaf('b', 'n1', 'Memo', 'memo'),
      leaf('c', 'n2', 'Shop', 'milk'),
    ],
  }
  const clone = (w: WorldSnapshot): WorldSnapshot => JSON.parse(JSON.stringify(w))

  it('追加・削除を含む複数ファイルの変更と、同一ファイルの離れた編集を両方残す', () => {
    const local = clone(base)
    local.leaves[0].content = lines('ONE', 'two', 'three', 'four', 'five')
    local.leaves.push(leaf('d', 'n2', 'New local', 'L'))
    local.leaves = local.leaves.filter((l) => l.id !== 'c') // ローカルで Shop を削除

    const remote = clone(base)
    remote.leaves[0].content = lines('one', 'two', 'three', 'four', 'FIVE')
    remote.leaves[1].content = 'memo edited'
    remote.notes.push(note('n3', 'Ideas', { order: 2 }))
    remote.leaves.push(leaf('e', 'n3', 'New remote', 'R'))

    const result = mergeWorld(base, local, remote)
    expect(result.conflicts).toEqual([])
    const merged = result.merged!
    const byId = new Map(merged.leaves.map((l) => [l.id, l]))
    expect(byId.get('a')?.content).toBe(lines('ONE', 'two', 'three', 'four', 'FIVE'))
    expect(byId.get('b')?.content).toBe('memo edited')
    expect(byId.has('c')).toBe(false)
    expect(byId.get('d')?.content).toBe('L')
    expect(byId.get('e')?.content).toBe('R')
    expect(merged.notes.map((n) => n.id).sort()).toEqual(['n1', 'n2', 'n3'])
  })

  it('同じ行の相反編集は競合（対象のパス・行を返し、マージ結果は出さない）', () => {
    const local = clone(base)
    local.leaves[0].content = lines('one', 'LOCAL', 'three', 'four', 'five')
    const remote = clone(base)
    remote.leaves[0].content = lines('one', 'REMOTE', 'three', 'four', 'five')
    const result = mergeWorld(base, local, remote)
    expect(result.merged).toBeNull()
    expect(result.conflicts).toHaveLength(1)
    expect(result.conflicts[0]).toMatchObject({
      kind: 'content',
      target: 'leaf',
      path: 'Work/Todo',
    })
    expect(result.conflicts[0].lines?.[0]).toMatchObject({
      baseStart: 1,
      baseEnd: 2,
      local: ['LOCAL'],
      remote: ['REMOTE'],
    })
  })

  it('片側削除＋他方編集は競合（どちらが削除したかを返す）', () => {
    const local = clone(base)
    local.leaves = local.leaves.filter((l) => l.id !== 'b')
    const remote = clone(base)
    remote.leaves[1].content = 'memo edited'
    expect(mergeWorld(base, local, remote).conflicts).toEqual([
      { kind: 'deleteEdit', target: 'leaf', path: 'Work/Memo', deletedBy: 'local' },
    ])
    expect(mergeWorld(base, remote, local).conflicts).toEqual([
      { kind: 'deleteEdit', target: 'leaf', path: 'Work/Memo', deletedBy: 'remote' },
    ])
  })

  it('片側の削除だけなら削除を採る', () => {
    const local = clone(base)
    local.leaves = local.leaves.filter((l) => l.id !== 'b')
    const result = mergeWorld(base, local, clone(base))
    expect(result.conflicts).toEqual([])
    expect(result.merged!.leaves.some((l) => l.id === 'b')).toBe(false)
  })

  it('名前の相反変更は競合、片側だけの改名は採る', () => {
    const local = clone(base)
    local.leaves[2].title = 'Groceries'
    const remote = clone(base)
    remote.leaves[2].title = 'Market'
    expect(mergeWorld(base, local, remote).conflicts[0]).toMatchObject({
      kind: 'attribute',
      field: 'name',
      localValue: 'Groceries',
      remoteValue: 'Market',
    })
    const onlyLocal = mergeWorld(base, local, clone(base))
    expect(onlyLocal.merged!.leaves.find((l) => l.id === 'c')?.title).toBe('Groceries')
  })

  it('マージ後に同じ場所へ同じ名前ができるなら競合', () => {
    const local = clone(base)
    local.leaves.push(leaf('x', 'n1', 'Same', 'L'))
    const remote = clone(base)
    remote.leaves.push(leaf('y', 'n1', 'Same', 'R'))
    expect(mergeWorld(base, local, remote).conflicts).toEqual([
      { kind: 'pathCollision', target: 'leaf', path: 'Work/Same' },
    ])
  })

  it('リモートで削除されたノートにローカルで追加したら競合', () => {
    const local = clone(base)
    local.leaves.push(leaf('x', 'n2', 'Added', 'L'))
    const remote = clone(base)
    remote.notes = remote.notes.filter((n) => n.id !== 'n2')
    remote.leaves = remote.leaves.filter((l) => l.noteId !== 'n2')
    const result = mergeWorld(base, local, remote)
    expect(result.merged).toBeNull()
    expect(result.conflicts).toEqual([{ kind: 'structure', target: 'leaf', path: 'Home/Added' }])
  })

  it('並び順だけの食い違いは競合にせず、手元が並べ替えていれば手元の順を採る', () => {
    const local = clone(base)
    local.leaves[0].order = 5
    const remote = clone(base)
    remote.leaves[0].order = 9
    const result = mergeWorld(base, local, remote)
    expect(result.conflicts).toEqual([])
    // 手元が a を b の後ろへ → 手元の順（b, a）を 0 から振り直す
    const inN1 = result.merged!.leaves.filter((l) => l.noteId === 'n1')
    expect(inN1.map((l) => l.id)).toEqual(['b', 'a'])
    expect(inN1.map((l) => l.order)).toEqual([0, 1])
  })

  it('本文がリモートと同じときだけ blobSha を引き継ぐ', () => {
    const local = clone(base)
    local.leaves[0].content = lines('ONE', 'two', 'three', 'four', 'five')
    const remote = clone(base)
    remote.leaves.forEach((l) => (l.blobSha = `sha-${l.id}`))
    const merged = mergeWorld(base, local, remote).merged!
    expect(merged.leaves.find((l) => l.id === 'a')?.blobSha).toBeUndefined()
    expect(merged.leaves.find((l) => l.id === 'b')?.blobSha).toBe('sha-b')
  })

  it('双方で同じものを削除しても競合にしない', () => {
    const local = clone(base)
    local.leaves = local.leaves.filter((l) => l.id !== 'c')
    const remote = clone(local)
    const result = mergeWorld(base, local, remote)
    expect(result.conflicts).toEqual([])
    expect(result.merged!.leaves.map((l) => l.id).sort()).toEqual(['a', 'b'])
  })
})

describe('matchLines / mergeLines の性質（固定シードの乱数）', () => {
  // 小さな線形合同法（再現性のため Math.random を使わない）
  let seed = 321
  const rand = (n: number) => {
    seed = (seed * 1103515245 + 12345) % 2147483648
    return seed % n
  }
  const randomLines = () => Array.from({ length: rand(12) }, () => 'abcd'[rand(4)])
  const lcsLength = (a: string[], b: string[]) => {
    const dp = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0))
    for (let i = 1; i <= a.length; i++)
      for (let j = 1; j <= b.length; j++)
        dp[i][j] =
          a[i - 1] === b[j - 1] ? dp[i - 1][j - 1] + 1 : Math.max(dp[i - 1][j], dp[i][j - 1])
    return dp[a.length][b.length]
  }

  it('一致は有効な共通部分列で、長さは最長共通部分列と等しい', () => {
    for (let t = 0; t < 300; t++) {
      const a = randomLines()
      const b = randomLines()
      const m = Array.from(matchLines(a, b))
      let last = -1
      let count = 0
      m.forEach((j, i) => {
        if (j < 0) return
        expect(j).toBeGreaterThan(last)
        expect(a[i]).toBe(b[j])
        last = j
        count++
      })
      expect(count).toBe(lcsLength(a, b))
    }
  })

  it('片側だけが変わったときは、その側がそのまま結果になる', () => {
    for (let t = 0; t < 300; t++) {
      const base = randomLines()
      const other = randomLines()
      expect(mergeLines(base, other, base).merged).toEqual(other)
      expect(mergeLines(base, base, other).merged).toEqual(other)
      expect(mergeLines(base, other, other).merged).toEqual(other)
    }
  })
})

describe('mergeWorld: ドットだけのノート名の同名衝突 (#372)', () => {
  it('ノート「.」と「-」は Push で同じディレクトリになるので pathCollision', () => {
    const base: WorldSnapshot = { notes: [], leaves: [] }
    const local: WorldSnapshot = { notes: [note('a', '.')], leaves: [] }
    const remote: WorldSnapshot = { notes: [note('b', '-')], leaves: [] }
    const result = mergeWorld(base, local, remote)
    expect(result.merged).toBeNull()
    expect(result.conflicts).toEqual([{ kind: 'pathCollision', target: 'note', path: '-' }])
  })
})

describe('mergeWorld: Push の実パスでの同名衝突 (M1)', () => {
  const base: WorldSnapshot = { notes: [note('n1', 'Work')], leaves: [] }
  const clone = (w: WorldSnapshot): WorldSnapshot => JSON.parse(JSON.stringify(w))
  const bothAdd = (localTitle: string, remoteTitle: string) => {
    const local = clone(base)
    local.leaves.push(leaf('x', 'n1', localTitle, 'L'))
    const remote = clone(base)
    remote.leaves.push(leaf('y', 'n1', remoteTitle, 'R'))
    return mergeWorld(base, local, remote)
  }

  it('「TODO: x」と「TODO- x」は Push で同じファイル名になるので競合', () => {
    const result = bothAdd('TODO: x', 'TODO- x')
    expect(result.merged).toBeNull()
    expect(result.conflicts).toEqual([
      { kind: 'pathCollision', target: 'leaf', path: 'Work/TODO- x' },
    ])
  })

  it('80文字を超えて先頭80文字が同じ名前は競合', () => {
    const head = 'a'.repeat(80)
    expect(bothAdd(`${head}-local`, `${head}-remote`).conflicts[0]).toMatchObject({
      kind: 'pathCollision',
    })
  })

  it('空白の数だけが違う名前は競合', () => {
    expect(bothAdd('a  b', 'a b').conflicts[0]).toMatchObject({ kind: 'pathCollision' })
  })

  it('サニタイズ後も違う名前なら両方残す', () => {
    const result = bothAdd('TODO x', 'TODO y')
    expect(result.conflicts).toEqual([])
    expect(result.merged!.leaves).toHaveLength(2)
  })
})

describe('mergeWorld: 並び順は手元が優先（#360 T13）', () => {
  const n = (id: string, order: number, extra: Partial<Note> = {}) =>
    note(id, id.toUpperCase(), { order, ...extra })
  const lf = (id: string, noteId: string, order: number, extra: Partial<Leaf> = {}) =>
    leaf(id, noteId, id.toUpperCase(), '', { order, ...extra })
  const base: WorldSnapshot = { notes: [n('a', 0), n('b', 1), n('c', 2)], leaves: [] }
  const idsOf = (xs: { id: string }[]) => xs.map((x) => x.id)
  const ordersOf = (xs: { order: number }[]) => xs.map((x) => x.order)

  it('基準 A0 B1 C2、手元 B0 A1 C2、リモート A0 C1 B2 → 手元の順 B A C を 0,1,2 で', () => {
    const local: WorldSnapshot = { notes: [n('a', 1), n('b', 0), n('c', 2)], leaves: [] }
    const remote: WorldSnapshot = { notes: [n('a', 0), n('b', 2), n('c', 1)], leaves: [] }
    const result = mergeWorld(base, local, remote)
    expect(result.conflicts).toEqual([])
    expect(idsOf(result.merged!.notes)).toEqual(['b', 'a', 'c'])
    expect(ordersOf(result.merged!.notes)).toEqual([0, 1, 2])
  })

  it('手元が並べ替えていなければリモートの順', () => {
    const remote: WorldSnapshot = { notes: [n('a', 0), n('b', 2), n('c', 1)], leaves: [] }
    const result = mergeWorld(base, base, remote)
    expect(idsOf(result.merged!.notes)).toEqual(['a', 'c', 'b'])
    expect(ordersOf(result.merged!.notes)).toEqual([0, 1, 2])
  })

  it('手元が並べ替え、リモートが同じ親にノートを追加 → 手元の順の末尾に足す', () => {
    const local: WorldSnapshot = { notes: [n('a', 1), n('b', 0), n('c', 2)], leaves: [] }
    const remote: WorldSnapshot = {
      notes: [n('d', 0), n('a', 1), n('b', 2), n('c', 3), n('e', 4)],
      leaves: [],
    }
    const result = mergeWorld(base, local, remote)
    expect(idsOf(result.merged!.notes)).toEqual(['b', 'a', 'c', 'd', 'e'])
    expect(ordersOf(result.merged!.notes)).toEqual([0, 1, 2, 3, 4])
  })

  it('手元は削除だけ（詰め直しで値が変わる）、リモートが並べ替え → リモートの順', () => {
    const local: WorldSnapshot = { notes: [n('b', 0), n('c', 1)], leaves: [] }
    const remote: WorldSnapshot = { notes: [n('a', 0), n('b', 2), n('c', 1)], leaves: [] }
    const result = mergeWorld(base, local, remote)
    // a は手元で削除（未編集）→ 削除を採る。b, c はリモートの順
    expect(result.conflicts).toEqual([])
    expect(idsOf(result.merged!.notes)).toEqual(['c', 'b'])
  })

  it('リーフ: リモートでこの親へ移されたリーフは末尾、手元でこの親から出したリーフは並びに出ない', () => {
    const notes = [n('p', 0), n('q', 1)]
    const baseW: WorldSnapshot = {
      notes,
      leaves: [lf('x', 'p', 0), lf('y', 'p', 1), lf('z', 'p', 2), lf('w', 'q', 0)],
    }
    // 手元: z を q へ移し、x と y を入れ替え
    const local: WorldSnapshot = {
      notes,
      leaves: [lf('x', 'p', 1), lf('y', 'p', 0), lf('z', 'q', 1), lf('w', 'q', 0)],
    }
    // リモート: w を p へ移す
    const remote: WorldSnapshot = {
      notes,
      leaves: [lf('x', 'p', 0), lf('y', 'p', 1), lf('z', 'p', 2), lf('w', 'p', 3)],
    }
    const result = mergeWorld(baseW, local, remote)
    expect(result.conflicts).toEqual([])
    const inP = result.merged!.leaves.filter((l) => l.noteId === 'p')
    expect(idsOf(inP)).toEqual(['y', 'x', 'w'])
    expect(ordersOf(inP)).toEqual([0, 1, 2])
    const inQ = result.merged!.leaves.filter((l) => l.noteId === 'q')
    expect(inQ.map((l) => l.id)).toEqual(['z'])
  })

  it('別の親は独立に決める（片方の親だけ手元が並べ替え）', () => {
    const notes = [n('p', 0), n('q', 1)]
    const baseW: WorldSnapshot = {
      notes,
      leaves: [lf('x', 'p', 0), lf('y', 'p', 1), lf('u', 'q', 0), lf('v', 'q', 1)],
    }
    const local: WorldSnapshot = {
      notes,
      leaves: [lf('x', 'p', 1), lf('y', 'p', 0), lf('u', 'q', 0), lf('v', 'q', 1)],
    }
    const remote: WorldSnapshot = {
      notes,
      leaves: [lf('x', 'p', 0), lf('y', 'p', 1), lf('u', 'q', 1), lf('v', 'q', 0)],
    }
    const result = mergeWorld(baseW, local, remote)
    const seq = (id: string) =>
      idsOf(result.merged!.leaves.filter((l) => l.noteId === id).sort((a, b) => a.order - b.order))
    expect(seq('p')).toEqual(['y', 'x']) // 手元
    expect(seq('q')).toEqual(['v', 'u']) // リモート
  })

  it('同順位（全て order 0）の基準でも、手元が並べ替えていれば手元の順', () => {
    const baseW: WorldSnapshot = { notes: [n('a', 0), n('b', 0)], leaves: [] }
    const local: WorldSnapshot = { notes: [n('a', 1), n('b', 0)], leaves: [] }
    const remote: WorldSnapshot = { notes: [n('a', 0), n('b', 0), n('c', 0)], leaves: [] }
    const result = mergeWorld(baseW, local, remote)
    expect(idsOf(result.merged!.notes)).toEqual(['b', 'a', 'c'])
    expect(ordersOf(result.merged!.notes)).toEqual([0, 1, 2])
  })

  it('空・1件でも壊れない', () => {
    const empty: WorldSnapshot = { notes: [], leaves: [] }
    expect(mergeWorld(empty, empty, empty).merged).toEqual(empty)
    const one: WorldSnapshot = { notes: [n('a', 0)], leaves: [] }
    const result = mergeWorld(one, one, { notes: [n('a', 0), n('b', 1)], leaves: [] })
    expect(idsOf(result.merged!.notes)).toEqual(['a', 'b'])
  })

  it('並びが変わっても本文・名前の競合の規則は変わらない', () => {
    const baseW: WorldSnapshot = {
      notes: [n('p', 0)],
      leaves: [lf('x', 'p', 0, { content: 'a' }), lf('y', 'p', 1)],
    }
    const local: WorldSnapshot = {
      notes: [n('p', 0)],
      leaves: [lf('x', 'p', 1, { content: 'L' }), lf('y', 'p', 0)],
    }
    const remote: WorldSnapshot = {
      notes: [n('p', 0)],
      leaves: [lf('x', 'p', 0, { content: 'R' }), lf('y', 'p', 1)],
    }
    const result = mergeWorld(baseW, local, remote)
    expect(result.merged).toBeNull()
    expect(result.conflicts.map((c) => c.kind)).toEqual(['content'])
  })
})

describe('mergeWorld: 並び順のレビュー指摘（#360 T13）', () => {
  const n = (id: string, order: number, extra: Partial<Note> = {}) =>
    note(id, id.toUpperCase(), { order, ...extra })
  const lf = (id: string, noteId: string, order: number) =>
    leaf(id, noteId, id.toUpperCase(), '', { order })
  const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x))

  it('入力（local / remote）の order を書き換えない', () => {
    const base: WorldSnapshot = { notes: [n('a', 0), n('b', 1), n('c', 2)], leaves: [] }
    const local: WorldSnapshot = { notes: [n('a', 1), n('b', 0), n('c', 2)], leaves: [] }
    const remote: WorldSnapshot = {
      notes: [n('d', 0), n('a', 1), n('b', 2), n('c', 3)],
      leaves: [],
    }
    const [lb, ll, lr] = [clone(base), clone(local), clone(remote)]
    mergeWorld(base, local, remote)
    expect([base, local, remote]).toEqual([lb, ll, lr])
  })

  it('基準に同順位があり、手元は配列の順だけ違う（値は同じ）なら、並べ替えとは見なさない', () => {
    const base: WorldSnapshot = { notes: [n('a', 0), n('b', 0)], leaves: [] }
    const local: WorldSnapshot = { notes: [n('b', 0), n('a', 0)], leaves: [] }
    const remote: WorldSnapshot = { notes: [n('a', 1), n('b', 0)], leaves: [] }
    const result = mergeWorld(base, local, remote)
    // 手元は未変更扱い → リモートの順（b, a）
    expect(result.merged!.notes.map((x) => x.id)).toEqual(['b', 'a'])
    expect(worldOrderDiffers(result.merged!, remote)).toBe(false)
  })

  it('リモート増分の位置だけが差のときも並びは違う（dirty の対象）', () => {
    const base: WorldSnapshot = { notes: [n('a', 0), n('b', 1), n('c', 2)], leaves: [] }
    const local: WorldSnapshot = { notes: [n('a', 0), n('c', 1), n('b', 2)], leaves: [] }
    const remote: WorldSnapshot = {
      notes: [n('d', 0), n('a', 1), n('c', 2), n('b', 3)],
      leaves: [],
    }
    const merged = mergeWorld(base, local, remote).merged!
    expect(merged.notes.map((x) => x.id)).toEqual(['a', 'c', 'b', 'd'])
    expect(worldOrderDiffers(merged, remote)).toBe(true)
  })

  it('手元で別の親から移してきたリーフの order がリモートの追加と重なっても、重複を残さない', () => {
    const notes = [n('p', 0), n('q', 1)]
    const base: WorldSnapshot = {
      notes,
      leaves: [lf('x', 'p', 0), lf('y', 'p', 1), lf('w', 'q', 0)],
    }
    const local: WorldSnapshot = {
      notes,
      leaves: [lf('x', 'p', 0), lf('y', 'p', 1), lf('w', 'p', 2)],
    }
    const remote: WorldSnapshot = {
      notes,
      leaves: [lf('x', 'p', 0), lf('y', 'p', 1), lf('w', 'q', 0), lf('v', 'p', 2)],
    }
    const result = mergeWorld(base, local, remote)
    const inP = result.merged!.leaves.filter((l) => l.noteId === 'p')
    expect(inP.map((l) => l.id)).toEqual(['x', 'y', 'w', 'v'])
    expect(inP.map((l) => l.order)).toEqual([0, 1, 2, 3])
  })
})

describe('mergeWorld: 並び順の重複（#360 T13）', () => {
  const n = (id: string, order: number) => note(id, id.toUpperCase(), { order })

  it('手元とリモートが同じ order の新規項目を追加しても、重複を残さず手元を先にする', () => {
    const base: WorldSnapshot = { notes: [n('a', 0), n('b', 1)], leaves: [] }
    const local: WorldSnapshot = { notes: [n('a', 0), n('b', 1), n('e', 2)], leaves: [] }
    const remote: WorldSnapshot = { notes: [n('a', 0), n('b', 1), n('d', 2)], leaves: [] }
    const merged = mergeWorld(base, local, remote).merged!
    expect(merged.notes.map((x) => x.id)).toEqual(['a', 'b', 'e', 'd'])
    expect(merged.notes.map((x) => x.order)).toEqual([0, 1, 2, 3])
  })

  it('元から order が重複している項目は、別の並べ替えのあとも配列の順を保つ', () => {
    // 基準: a0 b1 c1 d1（b・c・d が重複。配列の順は d, c, b）
    const base: WorldSnapshot = {
      notes: [n('a', 0), n('d', 1), n('c', 1), n('b', 1)],
      leaves: [],
    }
    // 手元: a を最後へ（b/c/d の重複はそのまま）
    const local: WorldSnapshot = {
      notes: [n('d', 0), n('c', 0), n('b', 0), n('a', 1)],
      leaves: [],
    }
    const merged = mergeWorld(base, local, base).merged!
    expect(merged.notes.map((x) => x.id)).toEqual(['d', 'c', 'b', 'a'])
  })
})

describe('worldOrderDiffers', () => {
  const n = (id: string, order: number) => note(id, id, { order })
  it('同じ並びなら false、入れ替わっていれば true、片側にしかない項目は無視', () => {
    const a: WorldSnapshot = { notes: [n('a', 0), n('b', 1)], leaves: [] }
    expect(worldOrderDiffers(a, { notes: [n('a', 5), n('b', 9)], leaves: [] })).toBe(false)
    expect(worldOrderDiffers(a, { notes: [n('a', 1), n('b', 0)], leaves: [] })).toBe(true)
    expect(worldOrderDiffers(a, { notes: [n('b', 0), n('z', 1)], leaves: [] })).toBe(false)
  })
})

describe('sameWorldContent', () => {
  it('sameWorldContent は並び・updatedAt・blobSha の違いを無視し、内容の違いを検出する', () => {
    const a: WorldSnapshot = {
      notes: [note('n1', 'Work'), note('n2', 'Home')],
      leaves: [leaf('a', 'n1', 'A', 'x'), leaf('b', 'n2', 'B', 'y')],
    }
    const b: WorldSnapshot = {
      notes: [a.notes[1], a.notes[0]],
      leaves: [{ ...a.leaves[1], updatedAt: 99, blobSha: 's' }, a.leaves[0]],
    }
    expect(sameWorldContent(a, b)).toBe(true)
    expect(sameWorldContent(a, { ...b, leaves: [a.leaves[0]] })).toBe(false)
    expect(
      sameWorldContent(a, { ...b, leaves: [{ ...a.leaves[0], content: 'z' }, a.leaves[1]] })
    ).toBe(false)
  })
})

describe('mergeWorld: tree から読んだ名前（サニタイズ済み）とローカルの元の名前 (should-1)', () => {
  // base / リモートはファイル名から読むので「a-b」、ローカルは元の「a/b」のまま
  const base: WorldSnapshot = { notes: [note('n1', 'Work')], leaves: [leaf('a', 'n1', 'a-b', 'x')] }
  const local: WorldSnapshot = {
    notes: [note('n1', 'Work')],
    leaves: [leaf('a', 'n1', 'a/b', 'x')],
  }

  it('リモートの改名は偽の改名競合にならずに取り込む', () => {
    const remote: WorldSnapshot = JSON.parse(JSON.stringify(base))
    remote.leaves[0].title = 'renamed'
    const result = mergeWorld(base, local, remote)
    expect(result.conflicts).toEqual([])
    expect(result.merged!.leaves[0].title).toBe('renamed')
  })

  it('リモートの削除は「削除と編集」の競合にならずに削除を採る', () => {
    const remote: WorldSnapshot = { notes: [note('n1', 'Work')], leaves: [] }
    const result = mergeWorld(base, local, remote)
    expect(result.conflicts).toEqual([])
    expect(result.merged!.leaves).toEqual([])
  })

  it('どちらも改名していなければローカルの元の表記を残す', () => {
    const result = mergeWorld(base, local, base)
    expect(result.merged!.leaves[0].title).toBe('a/b')
  })

  it('sameWorldContent も正規化して比べる（11/25 memo・90文字・空白2つ）', () => {
    const raw: WorldSnapshot = {
      notes: [note('n1', 'Work')],
      leaves: [
        leaf('p', 'n1', '11/25 memo', 'p'),
        leaf('q', 'n1', 'y'.repeat(90), 'q'),
        leaf('r', 'n1', 'a  b', 'r'),
      ],
    }
    const readBack: WorldSnapshot = {
      notes: [note('n1', 'Work')],
      leaves: [
        leaf('p', 'n1', '11-25 memo', 'p'),
        leaf('q', 'n1', 'y'.repeat(80), 'q'),
        leaf('r', 'n1', 'a b', 'r'),
      ],
    }
    expect(sameWorldContent(raw, readBack)).toBe(true)
  })
})

// #360 T27: 「Pull で上書き」。衝突した項目だけをリモートの状態にし、衝突していない手元の変更は残す
describe('mergeWorldPreferRemote', () => {
  const N = [note('n1', 'Work', { order: 0 })]
  const baseW = (): WorldSnapshot => ({
    notes: N,
    leaves: [
      leaf('x', 'n1', 'X', 'a\nb\nc', { order: 0 }),
      leaf('y', 'n1', 'Y', 'y0', { order: 1 }),
      leaf('z', 'n1', 'Z', 'z0', { order: 2 }),
    ],
  })
  const clone = (w: WorldSnapshot): WorldSnapshot => JSON.parse(JSON.stringify(w))
  const byId = (w: WorldSnapshot, id: string) => w.leaves.find((l) => l.id === id)

  it('衝突なしなら通常の mergeWorld と同じ結果で、衝突は空', () => {
    const base = baseW()
    const local = clone(base)
    local.leaves[1].content = 'Y-local'
    const remote = clone(base)
    remote.leaves[2].content = 'Z-remote'
    const r = mergeWorldPreferRemote(base, local, remote)
    expect(r.conflicts).toEqual([])
    expect(r.merged).toEqual(mergeWorld(base, local, remote).merged)
  })

  it('本文が衝突したリーフはリーフ単位でリモートの版に、衝突していない手元の編集・追加は残る', () => {
    const base = baseW()
    const local = clone(base)
    local.leaves[0].content = 'L\nb\nc'
    local.leaves[0].content = 'L1\nL2\nL3' // 全行が衝突
    local.leaves[1].content = 'Y-local'
    local.leaves.push(leaf('new', 'n1', 'New', 'mine', { order: 3 }))
    const remote = clone(base)
    remote.leaves[0].content = 'R1\nR2\nR3'
    const r = mergeWorldPreferRemote(base, local, remote)
    expect(r.conflicts).toHaveLength(1)
    expect(byId(r.merged, 'x')?.content).toBe('R1\nR2\nR3')
    expect(byId(r.merged, 'y')?.content).toBe('Y-local')
    expect(byId(r.merged, 'new')?.content).toBe('mine')
  })

  it('衝突したリーフの中の、手元だけの行は残らない（行単位ではなくリーフ単位）', () => {
    const base: WorldSnapshot = { notes: N, leaves: [leaf('x', 'n1', 'X', '1\n2\n3\n4\n5\n6\n7')] }
    const local = clone(base)
    local.leaves[0].content = 'L1\n2\n3\n4\n5\n6\nL7' // 先頭は衝突、末尾は手元だけ
    const remote = clone(base)
    remote.leaves[0].content = 'R1\n2\n3\n4\n5\n6\n7'
    const r = mergeWorldPreferRemote(base, local, remote)
    expect(byId(r.merged, 'x')?.content).toBe('R1\n2\n3\n4\n5\n6\n7')
  })

  it('リモートで削除・手元で編集: リモートの状態（削除）になる', () => {
    const base = baseW()
    const local = clone(base)
    local.leaves[1].content = 'Y-local'
    const remote = clone(base)
    remote.leaves = remote.leaves.filter((l) => l.id !== 'y')
    const r = mergeWorldPreferRemote(base, local, remote)
    expect(r.conflicts.map((c) => c.kind)).toEqual(['deleteEdit'])
    expect(byId(r.merged, 'y')).toBeUndefined()
    expect(byId(r.merged, 'x')).toBeDefined()
  })

  it('手元で削除・リモートで編集: リモートの版が戻る', () => {
    const base = baseW()
    const local = clone(base)
    local.leaves = local.leaves.filter((l) => l.id !== 'y')
    const remote = clone(base)
    remote.leaves[1].content = 'Y-remote'
    const r = mergeWorldPreferRemote(base, local, remote)
    expect(byId(r.merged, 'y')?.content).toBe('Y-remote')
  })

  it('名前の衝突はその項目だけリモートの名前に', () => {
    const base = baseW()
    const local = clone(base)
    local.leaves[1].title = 'Y-local'
    local.leaves[2].content = 'Z-local'
    const remote = clone(base)
    remote.leaves[1].title = 'Y-remote'
    const r = mergeWorldPreferRemote(base, local, remote)
    expect(byId(r.merged, 'y')?.title).toBe('Y-remote')
    expect(byId(r.merged, 'z')?.content).toBe('Z-local')
  })

  it('同名衝突: 手元だけで足した同名のリーフが消え、リモートの項目が残る', () => {
    const base = baseW()
    const local = clone(base)
    local.leaves.push(leaf('mine', 'n1', 'Same', 'mine', { order: 3 }))
    const remote = clone(base)
    remote.leaves.push(leaf('theirs', 'n1', 'Same', 'theirs', { order: 3 }))
    const r = mergeWorldPreferRemote(base, local, remote)
    expect(r.conflicts.some((c) => c.kind === 'pathCollision')).toBe(true)
    expect(byId(r.merged, 'theirs')?.content).toBe('theirs')
    expect(byId(r.merged, 'mine')).toBeUndefined()
    expect(byId(r.merged, 'y')).toBeDefined()
  })

  it('同名衝突: 手元の改名がリモートの追加とぶつかるときも、重複が残らない', () => {
    const base = baseW()
    const local = clone(base)
    local.leaves[1].title = 'Dup'
    const remote = clone(base)
    remote.leaves.push(leaf('theirs', 'n1', 'Dup', 'theirs', { order: 3 }))
    const r = mergeWorldPreferRemote(base, local, remote)
    const titles = r.merged.leaves.map((l) => l.title)
    expect(new Set(titles).size).toBe(titles.length)
    expect(byId(r.merged, 'theirs')).toBeDefined()
  })

  it('構造の衝突: リモートで削除されたノートに手元で足したリーフは消える', () => {
    const base: WorldSnapshot = {
      notes: [note('n1', 'Work', { order: 0 }), note('n2', 'Gone', { order: 1 })],
      leaves: [leaf('x', 'n1', 'X', 'x'), leaf('g', 'n2', 'G', 'g', { order: 1 })],
    }
    const local = clone(base)
    local.leaves.push(leaf('add', 'n2', 'Add', 'add', { order: 2 }))
    local.leaves[0].content = 'x-local'
    const remote = clone(base)
    remote.notes = remote.notes.filter((n) => n.id !== 'n2')
    remote.leaves = remote.leaves.filter((l) => l.noteId !== 'n2')
    const r = mergeWorldPreferRemote(base, local, remote)
    expect(r.merged.notes.map((n) => n.id)).toEqual(['n1'])
    expect(byId(r.merged, 'add')).toBeUndefined()
    expect(byId(r.merged, 'x')?.content).toBe('x-local')
  })

  it('全部が衝突したら結果はリモートと同じ内容', () => {
    const base = baseW()
    const local = clone(base)
    const remote = clone(base)
    local.leaves.forEach((l) => (l.content = `L-${l.id}`))
    remote.leaves.forEach((l) => (l.content = `R-${l.id}`))
    const r = mergeWorldPreferRemote(base, local, remote)
    expect(r.conflicts).toHaveLength(3)
    expect(sameWorldContent(r.merged, remote)).toBe(true)
  })

  it('空のワールド', () => {
    const e: WorldSnapshot = { notes: [], leaves: [] }
    expect(mergeWorldPreferRemote(e, e, e)).toEqual({ merged: e, conflicts: [] })
  })

  it('引数（base / local / remote）を書き換えない', () => {
    const base = baseW()
    const local = clone(base)
    local.leaves[0].content = 'L'
    const remote = clone(base)
    remote.leaves[0].content = 'R'
    const snap = JSON.stringify([base, local, remote])
    mergeWorldPreferRemote(base, local, remote)
    expect(JSON.stringify([base, local, remote])).toBe(snap)
  })
})

// #360 T27 レビュー M1: リモート自身が構造不整合でも必ず終わる
describe('mergeWorldPreferRemote: リモートが構造不整合でも終わる', () => {
  it('深さ3（a→b→c）のリモート: 終わって merged は null', () => {
    const base: WorldSnapshot = { notes: [note('a', 'A')], leaves: [] }
    const remote: WorldSnapshot = {
      notes: [note('a', 'A'), note('b', 'B', { parentId: 'a' }), note('c', 'C', { parentId: 'b' })],
      leaves: [],
    }
    const r = mergeWorldPreferRemote(base, base, remote)
    expect(r.merged).toBeNull()
  })

  it('存在しないノートを指す孤立リーフのリモート: 終わって merged は null', () => {
    const base: WorldSnapshot = { notes: [note('n1', 'W')], leaves: [] }
    const remote: WorldSnapshot = {
      notes: [note('n1', 'W')],
      leaves: [leaf('orphan', 'ghost', 'O', 'o')],
    }
    expect(mergeWorldPreferRemote(base, base, remote).merged).toBeNull()
  })

  it('不整合なリモートに加えて手元の衝突があっても終わる', () => {
    const base: WorldSnapshot = { notes: [note('n1', 'W')], leaves: [leaf('x', 'n1', 'X', 'a')] }
    const local: WorldSnapshot = JSON.parse(JSON.stringify(base))
    local.leaves[0].content = 'L'
    const remote: WorldSnapshot = JSON.parse(JSON.stringify(base))
    remote.leaves[0].content = 'R'
    remote.leaves.push(leaf('orphan', 'ghost', 'O', 'o'))
    expect(mergeWorldPreferRemote(base, local, remote).merged).toBeNull()
  })
})
