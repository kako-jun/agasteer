// @vitest-environment jsdom
/**
 * GitHub の Push の `POST /git/trees` を `base_tree` ＋差分にした変更（#426）の同値性。
 *
 * 同じ手元の状態の遷移を、本物の `pushAllWithTreeAPI` で 2 回流す:
 * - 旧方式: 差分の組み立て（`planTreeDiff`）を「常に全エントリ」に差し替える（`base_tree` なし＝従来の送り方）
 * - 新方式: そのまま（`base_tree` ＋差分）
 * 各 Push のあとの tree SHA とコミット SHA が、両方式で一致することを固定する（時計は固定なので、tree が同じなら
 * コミットも同じ）。偽リモートの `base_tree` は実 GitHub の実測どおりで、存在しないパスの `sha: null` は 422 なので、
 * 新方式がそれを送れば Push が失敗してここで落ちる。
 *
 * さらに、旧方式に頼らない独立の検算として、Push 後の `.agasteer/notes/`（アーカイブがロード済みなら
 * `.agasteer/archive/` も）のファイル集合が、手元の状態から求めたパスの集合と過不足なく一致すること
 * （＝削除の取りこぼしが無いこと）を確かめる。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

const mode = vi.hoisted(() => ({ forceFull: false }))
vi.mock('../../github/tree-diff', async (importOriginal) => {
  const m = await importOriginal<typeof import('../../github/tree-diff')>()
  return {
    ...m,
    planTreeDiff: (...args: Parameters<typeof m.planTreeDiff>) =>
      mode.forceFull ? ({ kind: 'full', reason: 'no-base' } as const) : m.planTreeDiff(...args),
  }
})
// ref 検証（記録専用）は通信を増やすので止める
vi.mock('../../../diagnostics/ref-verify', () => ({ recordRefVerification: vi.fn(async () => {}) }))
const diag = vi.hoisted(() => ({ fn: vi.fn() }))
vi.mock('../../../diagnostics/record', () => ({ recordDiag: diag.fn }))

import { buildPath, getNotePath } from '../../github/paths'
import { type FakeRemote } from './fake-remote'
import type { Leaf, Note } from '../../../types'
import { type Env, type LocalState, makeEnv, id, note, leaf, push, N1, N2, base } from './push-kit'

afterEach(() => {
  vi.unstubAllGlobals()
  mode.forceFull = false
})

type Step = LocalState | ((fake: FakeRemote) => void)

interface Run {
  trees: (string | null)[]
  commits: (string | null)[]
  messages: string[]
  /** `base_tree` 付きで送った `POST /git/trees` の数 */
  baseTreePosts: number
  treePosts: number
}

/** 手元の状態から、Push 後にあるべき `.agasteer/notes/`（と、ロード済みなら archive）のパスの集合 */
function expectedPaths(state: LocalState): { home: string[]; archive: string[] | null } {
  const home = new Set(['.agasteer/notes/.gitkeep', '.agasteer/notes/metadata.json'])
  for (const n of state.notes) home.add(`${getNotePath(n, state.notes, 'home')}/.gitkeep`)
  for (const l of state.leaves) home.add(buildPath(l, state.notes, 'home'))
  let archive: Set<string> | null = null
  if (state.isArchiveLoaded && state.archiveNotes && state.archiveLeaves) {
    archive = new Set(['.agasteer/archive/.gitkeep', '.agasteer/archive/metadata.json'])
    for (const n of state.archiveNotes)
      archive.add(`${getNotePath(n, state.archiveNotes, 'archive')}/.gitkeep`)
    for (const l of state.archiveLeaves) archive.add(buildPath(l, state.archiveNotes, 'archive'))
  }
  return { home: [...home].sort(), archive: archive ? [...archive].sort() : null }
}

const pathsUnder = (fake: FakeRemote, prefix: string) =>
  [...fake.files().keys()].filter((p) => p.startsWith(prefix)).sort()

async function runOnce(steps: Step[], forceFull: boolean): Promise<Run> {
  mode.forceFull = forceFull
  const env = makeEnv('github')
  const out: Run = { trees: [], commits: [], messages: [], baseTreePosts: 0, treePosts: 0 }
  for (const step of steps) {
    if (typeof step === 'function') {
      step(env.fake)
    } else {
      const archiveBefore = pathsUnder(env.fake, '.agasteer/archive/')
      const homeBefore = pathsUnder(env.fake, '.agasteer/notes/')
      const r = await push(env, step)
      expect(r.success, `${forceFull ? 'full' : 'diff'}: ${r.message} ${r.errorCode ?? ''}`).toBe(
        true
      )
      out.messages.push(r.message)
      // 独立の検算: 削除の取りこぼし・余計な削除が無い（変更なしで Push しなかったときは、何も変わらない）
      const pushed = r.message !== 'github.noChanges'
      const want = expectedPaths(step)
      expect(pathsUnder(env.fake, '.agasteer/notes/')).toEqual(pushed ? want.home : homeBefore)
      expect(pathsUnder(env.fake, '.agasteer/archive/')).toEqual(
        pushed ? (want.archive ?? archiveBefore) : archiveBefore
      )
    }
    const head = env.fake.headOf()
    out.commits.push(head)
    out.trees.push(head ? env.fake.resolveTreeish(head) : null)
  }
  for (const c of env.calls) {
    if (c.method === 'POST' && c.url.endsWith('/git/trees')) {
      out.treePosts++
      if (c.body && typeof c.body === 'object' && 'base_tree' in c.body) out.baseTreePosts++
    }
  }
  vi.unstubAllGlobals()
  return out
}

/** 両方式で流し、各手順のあとの tree・コミットが一致することを確かめて、新方式の結果を返す */
async function expectSame(steps: Step[]): Promise<Run> {
  const full = await runOnce(steps, true)
  const diff = await runOnce(steps, false)
  expect(full.baseTreePosts).toBe(0)
  expect(diff.trees).toEqual(full.trees)
  expect(diff.commits).toEqual(full.commits)
  expect(diff.messages).toEqual(full.messages)
  expect(diff.treePosts).toBe(full.treePosts)
  return diff
}

const W = N1
const H = N2
const A_NOTE = note('9', 'Old')
const withArchive = (s: LocalState, archiveLeaves = [leaf('91', '9', 'past', 'old\n')]) => ({
  ...s,
  archiveNotes: [A_NOTE],
  archiveLeaves,
  isArchiveLoaded: true,
})

/** 先端の 1 ファイルの mode を変えたコミットを積む（アプリの外で chmod された状態） */
const chmod = (path: string, newMode: string) => (fake: FakeRemote) => {
  const head = fake.headOf()!
  const tree = fake.createTree(
    [...fake.files(head)].map(([p, f]) => ({
      path: p,
      mode: p === path ? newMode : f.mode,
      type: 'blob',
      sha: f.sha,
    }))
  )
  const c = fake.createCommit({ message: 'chmod', tree, parents: [head] })
  fake.updateRef(fake.defaultBranch, c.sha, false)
}

describe('Push の同値性（旧方式＝全エントリ／新方式＝base_tree ＋差分）', () => {
  it('初回 Push（空リポジトリ）→ 1 枚編集', async () => {
    const r = await expectSame([
      base,
      { notes: base.notes, leaves: [leaf('11', '1', 'todo', 'edited\n'), base.leaves[1]] },
    ])
    expect(r.baseTreePosts).toBe(2)
  })

  it('追加・削除・リネーム（リーフ）', async () => {
    await expectSame([
      base,
      { notes: base.notes, leaves: [...base.leaves, leaf('13', '2', 'new', 'n\n', 1)] },
      { notes: base.notes, leaves: [base.leaves[0]] },
      { notes: base.notes, leaves: [leaf('11', '1', 'renamed', base.leaves[0].content)] },
    ])
  })

  it('ノートの追加と削除（.gitkeep）・ノートを空にする・ノートのリネーム', async () => {
    const N3 = note('3', 'Extra', undefined, 2)
    const SUB = note('4', 'Sub', '1')
    await expectSame([
      base,
      {
        notes: [W, H, N3, SUB],
        leaves: [...base.leaves, leaf('31', '3', 'x', 'x\n'), leaf('41', '4', 'y', 'y\n')],
      },
      { notes: [W, H, N3, SUB], leaves: base.leaves },
      { notes: [W, H], leaves: base.leaves },
      { notes: [note('1', 'Office'), H], leaves: base.leaves },
    ])
  })

  it('アーカイブ: ロード済みで変更 → 未ロードで Push（保持）→ アーカイブへの移動 → アーカイブを空に', async () => {
    const r = await expectSame([
      withArchive(base),
      withArchive(base, [leaf('92', '9', 'later', 'later\n')]),
      { notes: base.notes, leaves: [leaf('11', '1', 'todo', 'home edit\n'), base.leaves[1]] },
      {
        notes: [W],
        leaves: [leaf('11', '1', 'todo', 'home edit\n')],
        archiveNotes: [A_NOTE, note('2', 'Home')],
        archiveLeaves: [leaf('92', '9', 'later', 'later\n'), base.leaves[1]],
        isArchiveLoaded: true,
      },
      {
        notes: [W],
        leaves: [leaf('11', '1', 'todo', 'home edit\n')],
        archiveNotes: [],
        archiveLeaves: [],
        isArchiveLoaded: true,
      },
    ])
    expect(r.baseTreePosts).toBe(5)
  })

  it('全削除 → また足す', async () => {
    await expectSame([base, { notes: [], leaves: [] }, base])
  })

  it('変更なし（2 回目は Push しない）・metadata だけ変わる（並び順）', async () => {
    const r = await expectSame([
      base,
      base,
      { notes: [{ ...W, order: 5 }, H], leaves: base.leaves },
    ])
    expect(r.messages).toEqual(['github.pushOk', 'github.noChanges', 'github.pushOk'])
  })

  it('.agasteer の外のファイル（README）は保持される', async () => {
    await expectSame([
      base,
      (fake) => void fake.putFile('README.md', new TextEncoder().encode('readme\n'), 'readme'),
      { notes: base.notes, leaves: [leaf('11', '1', 'todo', 'edit\n'), base.leaves[1]] },
    ])
  })

  it('アプリの外で mode が変わったファイルは、旧方式と同じく 100644 に戻る', async () => {
    await expectSame([
      base,
      chmod('.agasteer/notes/Home/memo.md', '100755'),
      { notes: base.notes, leaves: [leaf('11', '1', 'todo', 'edit\n'), base.leaves[1]] },
    ])
  })

  it('ファイル ↔ ディレクトリの入れ替え（リーフ sub.md と子ノート sub.md）は全エントリに戻り、結果は同じ', async () => {
    const asFile: LocalState = { notes: [W], leaves: [leaf('11', '1', 'sub', 'leaf\n')] }
    const asDir: LocalState = {
      notes: [W, note('3', 'sub.md', '1')],
      leaves: [leaf('31', '3', 'x', 'inside\n')],
    }
    const r = await expectSame([asFile, asDir, asFile])
    // 1 回目（初期化直後）は差分、入れ替えの 2 回は全エントリ
    expect(r.baseTreePosts).toBe(1)
  })

  it('ランダムな状態遷移（シード固定）', async () => {
    let seed = 20261214
    const rnd = (n: number) => {
      // 32 ビットの線形合同法（Math.imul で桁あふれを 32 ビットに収める。浮動小数の精度落ちを避ける）
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0
      return (seed >>> 16) % n
    }
    const noteDefs = [
      ['1', 'Work', undefined],
      ['2', 'Home', undefined],
      ['3', 'Ideas', undefined],
      ['4', 'Sub', '1'],
      ['5', 'Deep', '2'],
    ] as const
    const titles = ['a', 'b', 'c', 'd']
    /** world の接頭辞（home は ''、archive は '9'）を付けたキーで、ノートとリーフを無作為に選ぶ */
    const pick = (prefix: string): { notes: Note[]; leaves: Leaf[] } => {
      const notes = noteDefs
        .filter(() => rnd(4) > 0)
        .map(([k, name, parent], i) => note(prefix + k, name, parent && prefix + parent, i))
      // 親が選ばれなかった子ノートは除く
      const ids = new Set(notes.map((n) => n.id))
      const kept = notes.filter((n) => !n.parentId || ids.has(n.parentId))
      const leaves = noteDefs.flatMap(([k]) =>
        kept.some((n) => n.id === id(prefix + k))
          ? titles
              .filter(() => rnd(3) === 0)
              .map((t, ti) => leaf(`${prefix}${k}0${ti}`, prefix + k, t, `${t}${rnd(3)}\n`, ti))
          : []
      )
      return { notes: kept, leaves }
    }
    const randomState = (): LocalState => {
      const home = pick('')
      const loaded = rnd(2) === 0
      const arch = pick('9')
      return loaded
        ? { ...home, archiveNotes: arch.notes, archiveLeaves: arch.leaves, isArchiveLoaded: true }
        : home
    }
    const steps: Step[] = Array.from({ length: 25 }, randomState)
    const r = await expectSame(steps)
    // ほぼ毎回 Push が起き（変更なしで終わる遷移は少ない）、ノート名が .md で終わらないので、全部を差分で送る
    expect(r.treePosts).toBeGreaterThanOrEqual(20)
    expect(r.baseTreePosts).toBe(r.treePosts)
  })
})

describe('差分の本文が 422 のときの送り直し（#426）', () => {
  const edited: LocalState = {
    notes: base.notes,
    leaves: [leaf('11', '1', 'todo', 'edited\n'), base.leaves[1]],
  }
  const treePosts = (calls: Env['calls']) =>
    calls.filter((c) => c.method === 'POST' && c.url.endsWith('/git/trees'))

  it('通常は 1 回で通る（送り直さない）', async () => {
    const env = makeEnv('github')
    expect((await push(env, base)).success).toBe(true)
    const before = treePosts(env.calls).length
    expect((await push(env, edited)).success).toBe(true)
    expect(treePosts(env.calls).length - before).toBe(1)
  })

  it('差分が 422 なら全エントリで送り直して成功し、旧方式と同じ tree になる', async () => {
    const full = await runOnce([base, edited], true)
    mode.forceFull = false
    diag.fn.mockClear()
    const env = makeEnv('github')
    expect((await push(env, base)).success).toBe(true)
    env.fake.rejectBaseTree(1)
    const before = treePosts(env.calls).length
    const r = await push(env, edited)
    expect(r.success).toBe(true)
    const posts = treePosts(env.calls).slice(before)
    expect(posts.map((c) => c.status)).toEqual([422, 201])
    expect(posts[0].body).toHaveProperty('base_tree')
    expect(posts[1].body).not.toHaveProperty('base_tree')
    expect(env.fake.resolveTreeish(env.fake.headOf()!)).toBe(full.trees[1])
    expect(diag.fn).toHaveBeenCalledWith(
      'tree-unprocessable',
      expect.objectContaining({ retry: 'success', retryBody: 'full' })
    )
  })

  it('差分も全エントリも 422 なら、従来どおり E-1012（ブランチは動かない）', async () => {
    const env = makeEnv('github')
    expect((await push(env, base)).success).toBe(true)
    const head = env.fake.headOf()
    env.fake.failNext('createTree', 422, 'Validation Failed', 2)
    const r = await push(env, edited)
    expect(r.success).toBe(false)
    expect(r.errorCode).toBe('E-1012')
    expect(env.fake.headOf()).toBe(head)
  })
})
