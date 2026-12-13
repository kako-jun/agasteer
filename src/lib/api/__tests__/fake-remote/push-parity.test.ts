// @vitest-environment jsdom
/**
 * Push の両形式パリティ（#381 / #360 PR 9）。
 *
 * 同じ偽リモート（`FakeRemote`）の上に、GitHub 形式（`GitHubWire`）と GitLab 形式（`GitLabWire`）を載せ、
 * 同じ手元の状態を `pushAllWithTreeAPI` で順に Push して、できあがるファイルの集合（パスと blob SHA）が
 * 両形式で同じになることを固定する（設計書 §1.2「H0 の tree ＋ actions ＝ GitHub が送る目標の tree」の等価性。§4.1）。
 * 両形式で同じ結果になるもの（変更ゼロ・応答が失われた場合（E-3）・同時 Push の負け）もここで固定する。
 * GitLab だけの規則（読み直し・`last_commit_id`・親の確認・失敗の E コード・偽リモートの忠実さ）は `push-gitlab.test.ts`。
 * 共通部品は `push-kit.ts`。
 *
 * GitLab の URL を `parseSyncUrl` が認識するのは PR 12 なので、ここでは同期先の判別（`getSyncTarget`・
 * `validateSyncSettings`）だけを GitLab を認識する版（`parseSyncUrlWith(value, true)`）に差し替える。
 * GitHub の設定の判別は元の関数のまま。2 端末の通しシナリオ（`Device` 経由）の GitLab 版は PR 12 以降。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../../sync/sync-target', async (importOriginal) => {
  const m = await importOriginal<typeof import('../../../sync/sync-target')>()
  type Source = Parameters<typeof m.getSyncTarget>[0]
  const getSyncTarget = (s: Source): ReturnType<typeof m.getSyncTarget> => {
    const parsed = m.parseSyncUrlWith(s.repoName ?? '', true)
    if (!('error' in parsed) && parsed.provider === 'gitlab') {
      return {
        provider: 'gitlab',
        host: parsed.host,
        token: s.gitlabToken ?? '',
        repoName: parsed.path,
        key: m.repoKeyOf(parsed.provider, parsed.host, parsed.path),
      }
    }
    return m.getSyncTarget(s)
  }
  const validateSyncSettings = (s: Source) => {
    const t = getSyncTarget(s)
    if (t.provider === 'gitlab') {
      return t.token ? { valid: true } : { valid: false, errorKey: 'github.tokenNotSet' }
    }
    return m.validateSyncSettings(s)
  }
  return { ...m, getSyncTarget, validateSyncSettings }
})
// ref 検証（記録専用・GitLab 版は PR 12）は通信を増やすので止め、呼ばれたかだけ見る
const refVerify = vi.hoisted(() => ({ fn: vi.fn(async () => {}) }))
vi.mock('../../../diagnostics/ref-verify', () => ({ recordRefVerification: refVerify.fn }))
const diag = vi.hoisted(() => ({ fn: vi.fn() }))
vi.mock('../../../diagnostics/record', () => ({ recordDiag: diag.fn }))

import { pushAllWithTreeAPI } from '../../github'
import { buildPath } from '../../github/paths'
import { type RemoteOp } from './fake-remote'
import {
  type Kind,
  type Env,
  makeEnv,
  landingOp,
  type LocalState,
  note,
  leaf,
  push,
  fileSet,
  runBoth,
  N1,
  N2,
  base,
} from './push-kit'

afterEach(() => {
  vi.unstubAllGlobals()
  refVerify.fn.mockClear()
  diag.fn.mockClear()
})

// ---------------------------------------------------------------------------
// 1. ファイルの集合が両形式で同じになる
// ---------------------------------------------------------------------------

describe('Push のファイル集合のパリティ（GitHub 形式 ＝ GitLab 形式）', () => {
  it('空のリポジトリへの最初の Push（ルートの .gitkeep を含む）', async () => {
    const r = await runBoth([base])
    expect(r.gitlab).toEqual(r.github)
    const files = r.gitlab[0]
    expect(files['.gitkeep']).toBe('e69de29bb2d1d6434b8b29ae775ad8c2e48c5391')
    expect(Object.keys(files)).toEqual(
      expect.arrayContaining([
        '.agasteer/notes/.gitkeep',
        '.agasteer/notes/Work/.gitkeep',
        '.agasteer/notes/Work/todo.md',
        '.agasteer/notes/Home/memo.md',
        '.agasteer/notes/metadata.json',
      ])
    )
  })

  it('リーフの追加・更新・削除', async () => {
    const next: LocalState = {
      notes: base.notes,
      leaves: [
        leaf('11', '1', 'todo', '# todo\n- a\n- b\n'),
        leaf('13', '2', 'new', '新しい\n', 1),
      ],
    }
    const r = await runBoth([base, next])
    expect(r.gitlab).toEqual(r.github)
    expect(r.gitlab[1]['.agasteer/notes/Home/memo.md']).toBeUndefined()
    expect(r.gitlab[1]['.agasteer/notes/Home/new.md']).toBeDefined()
  })

  it('リーフとノートのリネーム', async () => {
    const next: LocalState = {
      notes: [note('1', 'Office'), N2],
      leaves: [leaf('11', '1', 'tasks', '# todo\n- a\n'), leaf('12', '2', 'memo', 'hello\n')],
    }
    const r = await runBoth([base, next])
    expect(r.gitlab).toEqual(r.github)
    expect(Object.keys(r.gitlab[1]).some((p) => p.includes('/Work/'))).toBe(false)
  })

  it('ファイル ↔ ディレクトリの入れ替え（リーフ sub.md と子ノート sub.md）を両方向に', async () => {
    const asFile: LocalState = {
      notes: [N1],
      leaves: [leaf('11', '1', 'sub', 'leaf body\n')],
    }
    const asDir: LocalState = {
      notes: [N1, note('3', 'sub.md', '1')],
      leaves: [leaf('31', '3', 'x', 'inside\n')],
    }
    const r = await runBoth([asFile, asDir, asFile])
    expect(r.gitlab).toEqual(r.github)
    expect(r.gitlab[1]['.agasteer/notes/Work/sub.md/x.md']).toBeDefined()
    expect(r.gitlab[1]['.agasteer/notes/Work/sub.md']).toBeUndefined()
    expect(r.gitlab[2]['.agasteer/notes/Work/sub.md']).toBeDefined()
  })

  it('大文字小文字だけのリネーム（Memo → memo）', async () => {
    const upper: LocalState = { notes: [N1], leaves: [leaf('11', '1', 'Memo', 'm\n')] }
    const lower: LocalState = { notes: [N1], leaves: [leaf('11', '1', 'memo', 'm\n')] }
    const r = await runBoth([upper, lower])
    expect(r.gitlab).toEqual(r.github)
    expect(r.gitlab[1]['.agasteer/notes/Work/memo.md']).toBeDefined()
    expect(r.gitlab[1]['.agasteer/notes/Work/Memo.md']).toBeUndefined()
  })

  it('アーカイブ: ロード済みなら作り直し、未ロードなら触らない', async () => {
    const withArchive: LocalState = {
      ...base,
      archiveNotes: [note('9', 'Old')],
      archiveLeaves: [leaf('91', '9', 'past', 'archived\n')],
      isArchiveLoaded: true,
    }
    const archiveChanged: LocalState = {
      ...base,
      archiveNotes: [note('9', 'Old')],
      archiveLeaves: [leaf('92', '9', 'later', 'archived 2\n')],
      isArchiveLoaded: true,
    }
    const notLoaded: LocalState = {
      notes: base.notes,
      leaves: [...base.leaves, leaf('14', '1', 'more', 'm\n', 1)],
      isArchiveLoaded: false,
    }
    const r = await runBoth([withArchive, archiveChanged, notLoaded])
    expect(r.gitlab).toEqual(r.github)
    const archiveOf = (files: Record<string, string>) =>
      Object.fromEntries(Object.entries(files).filter(([p]) => p.startsWith('.agasteer/archive/')))
    expect(archiveOf(r.gitlab[1])['.agasteer/archive/Old/later.md']).toBeDefined()
    expect(archiveOf(r.gitlab[1])['.agasteer/archive/Old/past.md']).toBeUndefined()
    // 未ロードの Push はアーカイブを 1 つも変えない
    expect(archiveOf(r.gitlab[2])).toEqual(archiveOf(r.gitlab[1]))
  })

  it('.agasteer/ の外のファイルは保持する', async () => {
    const next: LocalState = { notes: base.notes, leaves: [base.leaves[0]] }
    const r = await runBoth([
      base,
      (fake) => {
        fake.putFile('README.md', new TextEncoder().encode('# readme\n'), 'outside')
        fake.putFile('.agasteer/config.json', new TextEncoder().encode('{}'), 'outside')
      },
      next,
    ])
    expect(r.gitlab).toEqual(r.github)
    expect(r.gitlab[2]['README.md']).toBe(r.gitlab[1]['README.md'])
    expect(r.gitlab[2]['.agasteer/config.json']).toBe(r.gitlab[1]['.agasteer/config.json'])
  })

  it('名前が「..」のノート・リーフも .agasteer/notes/ の中に置かれる（#372 の置き換え。C10）', async () => {
    const dots: LocalState = {
      notes: [note('5', '..'), note('6', '.', '5')],
      leaves: [leaf('51', '5', '..', 'dots\n'), leaf('61', '6', '.', 'dot\n')],
    }
    const r = await runBoth([dots])
    expect(r.gitlab).toEqual(r.github)
    const paths = Object.keys(r.gitlab[0])
    expect(paths).toContain(buildPath(dots.leaves[0], dots.notes))
    expect(paths).toContain('.agasteer/notes/--/--.md')
    expect(paths).toContain('.agasteer/notes/--/-/-.md')
    for (const p of paths.filter((p) => p !== '.gitkeep')) {
      expect(p.startsWith('.agasteer/notes/')).toBe(true)
      expect(p.split('/').some((s) => s === '.' || s === '..')).toBe(false)
    }
  })
})

// ---------------------------------------------------------------------------
// 2. 両形式で同じ結果になるもの（変更ゼロ・応答が失われた場合・同時 Push の負け）
// ---------------------------------------------------------------------------

describe.each(['github', 'gitlab'] as const)('Push の結果（%s 形式）', (kind) => {
  let env: Env
  beforeEach(() => {
    env = makeEnv(kind)
  })

  it('変更ゼロの Push はコミットを作らず、先端を返す', async () => {
    expect((await push(env, base)).success).toBe(true)
    const head = env.fake.headOf()
    const history = env.fake.history().length
    const r = await push(env, base)
    expect(r).toMatchObject({ success: true, message: 'github.noChanges', commitSha: head })
    expect(env.fake.history()).toHaveLength(history)
  })

  it('成功した Push は親が開始時の先端で、ref 検証を呼ぶ', async () => {
    await push(env, base)
    const h0 = env.fake.headOf()
    refVerify.fn.mockClear()
    const r = await push(env, { notes: base.notes, leaves: [base.leaves[0]] })
    expect(r).toMatchObject({ success: true, message: 'github.pushOk', parentSha: h0 })
    expect(r.commitSha).toBe(env.fake.headOf())
    expect(env.fake.getCommit(r.commitSha!).parents).toEqual([h0])
    expect(refVerify.fn).toHaveBeenCalledTimes(1)
  })

  it('着地の応答が失われた（E-3）: 失敗（E-1017）になるが、リモートには自分の内容が載り、次の Push は変更ゼロ', async () => {
    await push(env, base)
    const h0 = env.fake.headOf()
    const next: LocalState = { notes: base.notes, leaves: [leaf('11', '1', 'todo', 'changed\n')] }
    env.fake.dropResponse(landingOp(kind), 'reject')
    const r = await push(env, next)
    expect(r).toMatchObject({ success: false, errorCode: 'E-1017' })
    // コミットは適用済み: 先端は H0 の子で、内容は自分の Push のもの（次の stale 判定で先端 ≠ 手元の基準になる）
    const head = env.fake.headOf()!
    expect(head).not.toBe(h0)
    expect(env.fake.getCommit(head).parents).toEqual([h0])
    expect(env.fake.fileText('.agasteer/notes/Work/todo.md')).toBe('changed\n')
    // 送り直しても同じ内容なので変更ゼロ（比較でリモートと手元が同じ内容になり自動で解決する経路。C05・C06）
    const again = await push(env, next)
    expect(again).toMatchObject({ success: true, message: 'github.noChanges', commitSha: head })
  })

  it('読んだあとに他端末の Push が着地したら raced（E-1016）で、他端末のコミットを消さない', async () => {
    await push(env, base)
    const h0 = env.fake.headOf()!
    const other = { ...fileSet(env.fake) }
    // 他端末: metadata.json と同じリーフを書き換えた Push（GitHub は tree の作成、GitLab は送信直前の読み直しの前に着地）
    let n = 0
    const op: RemoteOp = kind === 'github' ? 'createTree' : 'getRef'
    env.fake.onBefore(op, () => {
      if (kind === 'gitlab' && ++n !== 2) return
      if (env.fake.headOf() !== h0) return
      env.fake.seed([
        {
          ...Object.fromEntries(Object.keys(other).map((p) => [p, env.fake.fileText(p) ?? ''])),
          '.agasteer/notes/Work/todo.md': 'from the other device\n',
          '.agasteer/notes/metadata.json': '{"version":1,"notes":{},"leaves":{},"pushCount":9}',
        },
      ])
    })
    const otherHead = () => env.fake.headOf()
    const r = await push(env, { notes: base.notes, leaves: [leaf('11', '1', 'todo', 'mine\n')] })
    expect(r).toMatchObject({
      success: false,
      message: 'github.pushRaced',
      errorCode: 'E-1016',
      raced: true,
      parentSha: h0,
    })
    expect(otherHead()).not.toBe(h0)
    expect(env.fake.fileText('.agasteer/notes/Work/todo.md')).toBe('from the other device\n')
    expect(refVerify.fn).toHaveBeenCalledTimes(1) // 最初の Push のぶんだけ
  })
})

// ---------------------------------------------------------------------------
// 6. ファイル集合のパリティの追加（観点表 T-R1〜R4。GitHub 側の期待値は変えない）
// ---------------------------------------------------------------------------

describe('Push のファイル集合のパリティ（観点表 T-R1〜R4）', () => {
  it('全ファイルを削除したコミットが先端の状態から Push → 両形式で同じ集合。ルートの .gitkeep は足さない', async () => {
    const r = await runBoth([base, (fake) => void fake.seed([{}], 'delete everything'), base])
    expect(r.gitlab).toEqual(r.github)
    expect(r.gitlab[1]).toEqual({})
    expect(r.gitlab[2]['.gitkeep']).toBeUndefined()
    expect(r.gitlab[2]['.agasteer/notes/Work/todo.md']).toBeDefined()
  })

  it('範囲内の野良ファイル（notes/stray.txt）は両形式とも消え、範囲外（notes-backup/x.md）は両形式とも残る', async () => {
    const r = await runBoth([
      base,
      (fake) => {
        fake.putFile('.agasteer/notes/stray.txt', new TextEncoder().encode('stray'), 'web')
        fake.putFile('.agasteer/notes-backup/x.md', new TextEncoder().encode('backup'), 'web')
      },
      { notes: base.notes, leaves: [base.leaves[0]] },
    ])
    expect(r.gitlab).toEqual(r.github)
    expect(r.gitlab[2]['.agasteer/notes/stray.txt']).toBeUndefined()
    expect(r.gitlab[2]['.agasteer/notes-backup/x.md']).toBe(
      r.gitlab[1]['.agasteer/notes-backup/x.md']
    )
  })

  it('日本語・絵文字のノート名とリーフ名、BOM・CRLF、0 → 1 → 0 文字の更新で両形式の集合が同じ', async () => {
    const jp = note('7', '日本語🍣ノート')
    const state = (content: string): LocalState => ({
      notes: [jp],
      leaves: [
        leaf('71', '7', 'メモ✨', content),
        leaf('72', '7', 'bom', '﻿bom first\r\nsecond\r\n', 1),
      ],
    })
    const r = await runBoth([state(''), state('a'), state('')])
    expect(r.gitlab).toEqual(r.github)
    expect(r.gitlab[1]['.agasteer/notes/日本語🍣ノート/メモ✨.md']).toBeDefined()
    expect(r.gitlab[2]['.agasteer/notes/日本語🍣ノート/メモ✨.md']).toBe(
      r.gitlab[0]['.agasteer/notes/日本語🍣ノート/メモ✨.md']
    )
  })

  it('成功時の onProgress の段階の並びが両形式で同じ（空のリポジトリと空でないリポジトリ）', async () => {
    const stagesOf = async (kind: Kind) => {
      const env = makeEnv(kind)
      const out: number[][] = []
      for (const state of [base, { notes: base.notes, leaves: [base.leaves[0]] }]) {
        const seen: number[] = []
        const r = await pushAllWithTreeAPI({
          leaves: state.leaves,
          notes: state.notes,
          settings: env.settings,
          isArchiveLoaded: false,
          onProgress: (s) => seen.push(s),
        })
        expect(r.success, `${kind}: ${r.message}`).toBe(true)
        out.push(seen)
      }
      vi.unstubAllGlobals()
      return out
    }
    const github = await stagesOf('github')
    const gitlab = await stagesOf('gitlab')
    expect(gitlab).toEqual(github)
    expect(gitlab[0].length).toBeGreaterThan(0)
    expect(gitlab[1]).toEqual(expect.arrayContaining([5, 4]))
  })
})
