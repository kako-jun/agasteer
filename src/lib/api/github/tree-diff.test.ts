/**
 * `planTreeDiff`（#426）の単体テストと、偽リモート上の同値性テスト。
 *
 * 同値性: 同じ base と目標から、旧方式（目標の全エントリ・`base_tree` なし）と新方式（`base_tree` ＋差分）で
 * 作った tree が同じ SHA になること。偽リモートの `base_tree` は実 GitHub の実測どおり（存在しないパスの削除は 422）
 * なので、新方式が存在しないパスを消そうとすれば、ここで落ちる。
 */
import { describe, expect, it } from 'vitest'
import { FakeRemote, gitBlobSha, type TreeInput } from '../__tests__/fake-remote/fake-remote'
import type { RemoteTreeEntry } from '../remote/types'
import type { TreeItem } from './push-tree'
import { planTreeDiff } from './tree-diff'

const T0 = Date.UTC(2026, 0, 1)
const enc = new TextEncoder()
const EMPTY = 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391'
const shaOf = (s: string) => gitBlobSha(enc.encode(s))

const content = (path: string, c: string): TreeItem => ({
  path,
  mode: '100644',
  type: 'blob',
  content: c,
})
const ref = (path: string, sha: string, mode = '100644'): TreeItem => ({
  path,
  mode,
  type: 'blob',
  sha,
})
const baseBlob = (path: string, sha: string, mode = '100644'): RemoteTreeEntry => ({
  path,
  mode,
  type: 'blob',
  sha,
})
const baseDir = (path: string): RemoteTreeEntry => ({
  path,
  mode: '040000',
  type: 'tree',
  sha: 't'.repeat(40),
})

describe('planTreeDiff: 送る項目', () => {
  const base = [
    baseBlob('README.md', 'r1'),
    baseDir('.agasteer'),
    baseDir('.agasteer/notes'),
    baseBlob('.agasteer/notes/.gitkeep', EMPTY),
    baseBlob('.agasteer/notes/a.md', 'a1'),
    baseBlob('.agasteer/notes/b.md', 'b1'),
  ]

  it('base と同じ SHA・mode の項目は送らず、内容を持つ項目は送る', () => {
    const plan = planTreeDiff(base, [
      ref('README.md', 'r1'),
      ref('.agasteer/notes/.gitkeep', EMPTY),
      content('.agasteer/notes/a.md', 'A'),
      ref('.agasteer/notes/b.md', 'b1'),
    ])
    expect(plan).toEqual({ kind: 'diff', items: [content('.agasteer/notes/a.md', 'A')] })
  })

  it('SHA が違う・mode が違う・base に無い SHA 項目は送る', () => {
    const plan = planTreeDiff(base, [
      ref('README.md', 'r2'),
      ref('.agasteer/notes/.gitkeep', EMPTY),
      ref('.agasteer/notes/a.md', 'a1', '100755'),
      ref('.agasteer/notes/b.md', 'b1'),
      ref('.agasteer/notes/c.md', 'c1'),
    ])
    expect(plan).toEqual({
      kind: 'diff',
      items: [
        ref('README.md', 'r2'),
        ref('.agasteer/notes/a.md', 'a1', '100755'),
        ref('.agasteer/notes/c.md', 'c1'),
      ],
    })
  })

  it('目標に無い base のファイルは sha: null で消す（base の mode を使い、送る項目のあとに base の並びで）', () => {
    const plan = planTreeDiff(
      [...base, baseBlob('.agasteer/notes/x.sh', 'x1', '100755')],
      [ref('README.md', 'r1'), content('.agasteer/notes/a.md', 'A')]
    )
    expect(plan).toEqual({
      kind: 'diff',
      items: [
        content('.agasteer/notes/a.md', 'A'),
        { path: '.agasteer/notes/.gitkeep', mode: '100644', type: 'blob', sha: null },
        { path: '.agasteer/notes/b.md', mode: '100644', type: 'blob', sha: null },
        { path: '.agasteer/notes/x.sh', mode: '100755', type: 'blob', sha: null },
      ],
    })
  })

  it('消すのは base に実在するファイルだけ（ディレクトリのパス・base に無いパスは送らない）', () => {
    const plan = planTreeDiff(base, [content('.agasteer/notes/new.md', 'n')])
    if (plan.kind !== 'diff') throw new Error('expected diff')
    const deleted = plan.items.filter((i) => i.sha === null).map((i) => i.path)
    expect(deleted).toEqual([
      'README.md',
      '.agasteer/notes/.gitkeep',
      '.agasteer/notes/a.md',
      '.agasteer/notes/b.md',
    ])
  })
})

describe('planTreeDiff: 従来の全エントリで送る場合', () => {
  const base = [baseBlob('n/a.md', 'a1'), baseBlob('n/sub.md', 's1')]

  it('base が空（初回 Push・全削除の直後）', () => {
    expect(planTreeDiff([], [content('a', 'a')])).toEqual({ kind: 'full', reason: 'no-base' })
    expect(planTreeDiff([baseDir('x')], [content('a', 'a')])).toEqual({
      kind: 'full',
      reason: 'no-base',
    })
  })

  it('目標に同じパスが 2 回', () => {
    expect(planTreeDiff(base, [content('n/a.md', '1'), content('n/a.md', '2')])).toEqual({
      kind: 'full',
      reason: 'duplicate-path',
    })
  })

  it('目標に blob でない項目・内容も SHA も無い項目', () => {
    expect(
      planTreeDiff(base, [{ path: 'n/a.md', mode: '040000', type: 'tree', sha: 'x' }])
    ).toEqual({ kind: 'full', reason: 'malformed-item' })
    expect(planTreeDiff(base, [{ path: 'n/a.md', mode: '100644', type: 'blob' }])).toEqual({
      kind: 'full',
      reason: 'malformed-item',
    })
  })

  it('base にサブモジュール（commit）がある', () => {
    expect(
      planTreeDiff(
        [...base, { path: 'lib', mode: '160000', type: 'commit', sha: 'c'.repeat(40) }],
        [content('n/a.md', 'A')]
      )
    ).toEqual({ kind: 'full', reason: 'non-blob-base-entry' })
  })

  it('ファイル → ディレクトリ（base のファイル n/sub.md の下に目標のパス）', () => {
    expect(planTreeDiff(base, [ref('n/a.md', 'a1'), content('n/sub.md/x.md', 'x')])).toEqual({
      kind: 'full',
      reason: 'type-change',
    })
  })

  it('ディレクトリ → ファイル（base のディレクトリ n と同じパスに目標のファイル）。tree の行が無い一覧でも', () => {
    expect(planTreeDiff(base, [content('n', 'x')])).toEqual({
      kind: 'full',
      reason: 'type-change',
    })
  })

  it('差分が空', () => {
    expect(planTreeDiff(base, [ref('n/a.md', 'a1'), ref('n/sub.md', 's1')])).toEqual({
      kind: 'full',
      reason: 'empty-diff',
    })
  })
})

// ---------------------------------------------------------------------------
// 偽リモート上の同値性（旧方式の tree SHA ＝ 新方式の tree SHA）
// ---------------------------------------------------------------------------

/** base のファイル集合（path → 内容 or {内容, mode}）から tree を作り、一覧を返す */
function makeBase(remote: FakeRemote, files: Record<string, string | { c: string; mode: string }>) {
  const items: TreeInput[] = Object.entries(files).map(([path, v]) =>
    typeof v === 'string'
      ? { path, mode: '100644', type: 'blob', content: v }
      : { path, mode: v.mode, type: 'blob', content: v.c }
  )
  const sha = remote.createTree(items)
  return { sha, entries: remote.listTree(sha).entries as RemoteTreeEntry[] }
}

/**
 * 目標（ファイル集合）を、アプリの組み立てと同じ形にする: base に同じ内容があれば SHA だけ、無ければ内容。
 * `forceContent` のパスは base と同じでも内容で送る（metadata.json のように常に内容で送る項目）
 */
function makeTarget(
  baseEntries: RemoteTreeEntry[],
  files: Record<string, string>,
  forceContent: string[] = []
): TreeItem[] {
  const baseSha = new Map(baseEntries.filter((e) => e.type === 'blob').map((e) => [e.path, e.sha]))
  return Object.entries(files).map(([path, c]) =>
    !forceContent.includes(path) && baseSha.get(path) === shaOf(c)
      ? ref(path, shaOf(c))
      : content(path, c)
  )
}

/** 旧方式と新方式の tree SHA を返す（新方式が全エントリに戻る場合は、旧方式と同じ送り方） */
function bothWays(
  baseFiles: Record<string, string | { c: string; mode: string }>,
  targetFiles: Record<string, string>,
  forceContent: string[] = []
) {
  const remote = new FakeRemote({ now: () => T0 })
  const base = makeBase(remote, baseFiles)
  const target = makeTarget(base.entries, targetFiles, forceContent)
  const oldSha = remote.createTree(target)
  const plan = planTreeDiff(base.entries, target)
  const newSha =
    plan.kind === 'diff' ? remote.createTree(plan.items, base.sha) : remote.createTree(target)
  return { oldSha, newSha, plan }
}

describe('同値性: 旧方式（全エントリ）と新方式（base_tree ＋差分）の tree SHA が一致する', () => {
  const B = {
    'README.md': 'readme\n',
    '.agasteer/notes/.gitkeep': '',
    '.agasteer/notes/W/.gitkeep': '',
    '.agasteer/notes/W/a.md': 'a\n',
    '.agasteer/notes/W/b.md': 'b\n',
    '.agasteer/notes/H/.gitkeep': '',
    '.agasteer/notes/H/c.md': 'c\n',
    '.agasteer/notes/metadata.json': '{"pushCount":1}',
    '.agasteer/archive/.gitkeep': '',
    '.agasteer/archive/Old/.gitkeep': '',
    '.agasteer/archive/Old/z.md': 'z\n',
    '.agasteer/archive/metadata.json': '{}',
  }
  const META = '.agasteer/notes/metadata.json'
  const with_ = (over: Record<string, string | null>) => {
    const out: Record<string, string> = { ...B }
    for (const [k, v] of Object.entries(over)) {
      if (v === null) delete out[k]
      else out[k] = v
    }
    return out
  }
  const cases: [string, Record<string, string>][] = [
    ['1 枚編集', with_({ '.agasteer/notes/W/a.md': 'A\n', [META]: '{"pushCount":2}' })],
    ['追加', with_({ '.agasteer/notes/W/n.md': 'n\n', [META]: '{"pushCount":2}' })],
    ['削除', with_({ '.agasteer/notes/W/b.md': null, [META]: '{"pushCount":2}' })],
    [
      'リネーム',
      with_({ '.agasteer/notes/W/b.md': null, '.agasteer/notes/W/b2.md': 'b\n', [META]: 'm2' }),
    ],
    [
      'ノートの追加（.gitkeep）',
      with_({ '.agasteer/notes/N/.gitkeep': '', '.agasteer/notes/N/x.md': 'x\n', [META]: 'm2' }),
    ],
    [
      'ノートの削除（.gitkeep ごと）',
      with_({ '.agasteer/notes/H/.gitkeep': null, '.agasteer/notes/H/c.md': null, [META]: 'm2' }),
    ],
    ['ノートを空にする', with_({ '.agasteer/notes/H/c.md': null, [META]: 'm2' })],
    [
      'ノートのリネーム（ディレクトリの移動）',
      with_({
        '.agasteer/notes/W/.gitkeep': null,
        '.agasteer/notes/W/a.md': null,
        '.agasteer/notes/W/b.md': null,
        '.agasteer/notes/W2/.gitkeep': '',
        '.agasteer/notes/W2/a.md': 'a\n',
        '.agasteer/notes/W2/b.md': 'b\n',
        [META]: 'm2',
      }),
    ],
    [
      'アーカイブへの移動',
      with_({
        '.agasteer/notes/H/.gitkeep': null,
        '.agasteer/notes/H/c.md': null,
        '.agasteer/archive/H/.gitkeep': '',
        '.agasteer/archive/H/c.md': 'c\n',
        '.agasteer/archive/metadata.json': '{"a":1}',
        [META]: 'm2',
      }),
    ],
    [
      'アーカイブを全部消す（ロード済みで空）',
      with_({
        '.agasteer/archive/Old/.gitkeep': null,
        '.agasteer/archive/Old/z.md': null,
        '.agasteer/archive/metadata.json': '{"empty":1}',
        [META]: 'm2',
      }),
    ],
    [
      'ノートを全部消す',
      Object.fromEntries(
        Object.entries(B).filter(
          ([p]) => !p.startsWith('.agasteer/notes/') || p === '.agasteer/notes/.gitkeep'
        )
      ),
    ],
    ['metadata だけ変わる', with_({ [META]: '{"pushCount":2,"order":1}' })],
    ['.agasteer の外のファイルが消える（旧形式 notes/ の掃除など）', with_({ 'README.md': null })],
  ]

  it.each(cases)('%s', (_name, target) => {
    const { oldSha, newSha, plan } = bothWays(B, target, [META])
    expect(plan.kind).toBe('diff')
    expect(newSha).toBe(oldSha)
  })

  it('全部消す（.agasteer の外も）＝ 結果は空 tree', () => {
    const { oldSha, newSha, plan } = bothWays(B, { [META]: 'm' })
    expect(plan.kind).toBe('diff')
    expect(newSha).toBe(oldSha)
  })

  it('base の mode が 100755 の同じ内容のファイルは、mode を 100644 に戻す（旧方式と同じ）', () => {
    const base = { ...B, '.agasteer/notes/W/a.md': { c: 'a\n', mode: '100755' } }
    const remote = new FakeRemote({ now: () => T0 })
    const b = makeBase(remote, base)
    // アプリは同じ SHA なら SHA だけを mode 100644 で送る
    const target = makeTarget(b.entries, B, [META])
    const plan = planTreeDiff(b.entries, target)
    if (plan.kind !== 'diff') throw new Error('expected diff')
    expect(plan.items).toContainEqual(ref('.agasteer/notes/W/a.md', shaOf('a\n')))
    expect(remote.createTree(plan.items, b.sha)).toBe(remote.createTree(target))
  })

  it('ファイル ↔ ディレクトリの入れ替えは全エントリに戻り、結果は同じ', () => {
    const asFile = { 'n/.gitkeep': '', 'n/sub.md': 'leaf\n', m: '1' }
    const asDir = { 'n/.gitkeep': '', 'n/sub.md/.gitkeep': '', 'n/sub.md/x.md': 'x\n', m: '2' }
    for (const [from, to] of [
      [asFile, asDir],
      [asDir, asFile],
    ]) {
      const { oldSha, newSha, plan } = bothWays(from, to, ['m'])
      expect(plan).toEqual({ kind: 'full', reason: 'type-change' })
      expect(newSha).toBe(oldSha)
    }
  })

  it('ランダムな状態遷移（シード固定）で、毎回一致し、存在しないパスを消さない', () => {
    let seed = 426
    const rnd = (n: number) => {
      // 32 ビットの線形合同法（Math.imul で桁あふれを 32 ビットに収める。浮動小数の精度落ちを避ける）
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0
      return (seed >>> 16) % n
    }
    const names = ['a', 'b', 'c', 'd', 'e']
    const notes = ['W', 'H', 'X', 'W/S', 'H/T']
    const randomFiles = (): Record<string, string> => {
      const out: Record<string, string> = { '.agasteer/notes/.gitkeep': '' }
      if (rnd(3) > 0) out['README.md'] = `r${rnd(2)}`
      for (const area of ['.agasteer/notes', '.agasteer/archive']) {
        for (const n of notes) {
          if (rnd(3) === 0) continue
          out[`${area}/${n}/.gitkeep`] = ''
          for (const l of names) if (rnd(3) === 0) out[`${area}/${n}/${l}.md`] = `${l}${rnd(3)}\n`
        }
        out[`${area}/metadata.json`] = `{"v":${rnd(1000)}}`
      }
      return out
    }
    let diffCount = 0
    let state = randomFiles()
    for (let i = 0; i < 200; i++) {
      const next = randomFiles()
      const { oldSha, newSha, plan } = bothWays(state, next, ['.agasteer/notes/metadata.json'])
      expect(newSha, `step ${i}`).toBe(oldSha)
      if (plan.kind === 'diff') diffCount++
      state = next
    }
    // ファイル ↔ ディレクトリの入れ替えが起きない名前なので、全遷移を差分で送る
    expect(diffCount).toBe(200)
  })
})
