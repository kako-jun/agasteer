/**
 * GitLab の Push の actions と、送る前の自己検査（#381 / #360 PR 9）。
 * 設計書 gitlab-design.md §1.2、実測は gitlab-probe-results.md の C4・C10・C20。
 */
import { describe, expect, it } from 'vitest'
import {
  buildGitLabActions,
  isSafeActionPath,
  verifyGitLabActions,
  type GitLabAction,
} from './gitlab-actions'
import { calculateGitBlobSha, calculateGitBlobShaFromBytes } from '../github/sha'
import { decodeBase64ToBytes, encodeContent } from '../github/encoding'
import type { TreeItem } from '../github/push-tree'
import type { RemoteTreeEntry } from './types'

const EMPTY = 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391'

async function base(files: Record<string, string>): Promise<RemoteTreeEntry[]> {
  const out: RemoteTreeEntry[] = []
  for (const [path, content] of Object.entries(files)) {
    out.push({ path, mode: '100644', type: 'blob', sha: await calculateGitBlobSha(content) })
  }
  return out
}

/** 目標: 既定は新しい内容（content）。`reuse` に挙げたパスは base の SHA の再利用（GitHub と同じ送り方） */
async function target(files: Record<string, string>, reuse: string[] = []): Promise<TreeItem[]> {
  const out: TreeItem[] = []
  for (const [path, content] of Object.entries(files)) {
    out.push(
      reuse.includes(path)
        ? { path, mode: '100644', type: 'blob', sha: await calculateGitBlobSha(content) }
        : { path, mode: '100644', type: 'blob', content }
    )
  }
  return out
}

const N = '.agasteer/notes'
const A = '.agasteer/archive'

function summary(actions: GitLabAction[]): string[] {
  return actions.map((a) => `${a.action} ${a.file_path}`)
}

async function buildOk(b: RemoteTreeEntry[], t: TreeItem[]): Promise<GitLabAction[]> {
  const r = await buildGitLabActions(b, t)
  if (r.kind !== 'ok') throw new Error(`build failed: ${r.reason}`)
  return r.actions
}

describe('buildGitLabActions', () => {
  it('無い→ある は create（base64）、同じ SHA は送らない、違う SHA は update、ある→無い は delete', async () => {
    const b = await base({
      [`${N}/same.md`]: 'same',
      [`${N}/changed.md`]: 'old',
      [`${N}/gone.md`]: 'bye',
    })
    const t = await target({
      [`${N}/same.md`]: 'same',
      [`${N}/changed.md`]: 'new',
      [`${N}/added.md`]: 'こんにちは',
    })
    const actions = await buildOk(b, t)
    expect(actions).toEqual([
      { action: 'delete', file_path: `${N}/gone.md` },
      {
        action: 'update',
        file_path: `${N}/changed.md`,
        encoding: 'base64',
        content: encodeContent('new'),
      },
      {
        action: 'create',
        file_path: `${N}/added.md`,
        encoding: 'base64',
        content: encodeContent('こんにちは'),
      },
    ])
    expect(await verifyGitLabActions(b, actions, t)).toEqual({ kind: 'ok' })
  })

  it('SHA の再利用（content なし）で同じ SHA は送らない', async () => {
    const b = await base({ [`${N}/a.md`]: 'x' })
    const t = await target({ [`${N}/a.md`]: 'x' }, [`${N}/a.md`])
    expect(await buildOk(b, t)).toEqual([])
  })

  it('空の内容の create は content を省く（C20）。SHA だけの空ファイル（.gitkeep）も create', async () => {
    const t: TreeItem[] = [
      { path: `${N}/.gitkeep`, mode: '100644', type: 'blob', content: '' },
      { path: `${N}/x/.gitkeep`, mode: '100644', type: 'blob', sha: EMPTY },
      { path: '.gitkeep', mode: '100644', type: 'blob', sha: EMPTY },
    ]
    const actions = await buildOk([], t)
    expect(actions).toEqual([
      { action: 'create', file_path: `${N}/.gitkeep`, encoding: 'base64' },
      { action: 'create', file_path: `${N}/x/.gitkeep`, encoding: 'base64' },
      { action: 'create', file_path: '.gitkeep', encoding: 'base64' },
    ])
    expect(await verifyGitLabActions([], actions, t)).toEqual({ kind: 'ok' })
  })

  it('空でない .gitkeep を空に戻すのは update（content は空）', async () => {
    const b = await base({ [`${N}/.gitkeep`]: 'junk' })
    const t: TreeItem[] = [{ path: `${N}/.gitkeep`, mode: '100644', type: 'blob', content: '' }]
    const actions = await buildOk(b, t)
    expect(actions).toEqual([
      { action: 'update', file_path: `${N}/.gitkeep`, encoding: 'base64', content: '' },
    ])
    expect(await verifyGitLabActions(b, actions, t)).toEqual({ kind: 'ok' })
  })

  it('H0 に無いパスに、内容の無い空でない SHA は不整合として送らない', async () => {
    const t: TreeItem[] = [{ path: `${N}/a.md`, mode: '100644', type: 'blob', sha: 'a'.repeat(40) }]
    expect(await buildGitLabActions([], t)).toMatchObject({ kind: 'error' })
  })

  it('H0 と違う SHA を、内容なしで指す目標は不整合として送らない', async () => {
    const b = await base({ [`${N}/a.md`]: 'x' })
    const t: TreeItem[] = [{ path: `${N}/a.md`, mode: '100644', type: 'blob', sha: 'b'.repeat(40) }]
    expect(await buildGitLabActions(b, t)).toMatchObject({ kind: 'error' })
  })

  it('2 つの接頭辞の外は update・delete を出さない（違っていれば検算で止まる）', async () => {
    const b = await base({ 'README.md': 'r', '.agasteer/other.json': 'o', [`${N}/a.md`]: 'a' })
    // GitHub と同じく、外のファイルは既存の SHA で保持する目標
    const keep = await target(
      { 'README.md': 'r', '.agasteer/other.json': 'o', [`${N}/a.md`]: 'b' },
      ['README.md', '.agasteer/other.json']
    )
    const actions = await buildOk(b, keep)
    expect(summary(actions)).toEqual([`update ${N}/a.md`])
    expect(await verifyGitLabActions(b, actions, keep)).toEqual({ kind: 'ok' })

    // 外のファイルが目標から消えている・内容が違う → action は出ないが、検算で合わない
    const dropped = await target({ [`${N}/a.md`]: 'b' })
    const a2 = await buildOk(b, dropped)
    expect(summary(a2)).toEqual([`update ${N}/a.md`])
    expect(await verifyGitLabActions(b, a2, dropped)).toMatchObject({ kind: 'error' })
    const changed = await target({
      'README.md': 'R',
      '.agasteer/other.json': 'o',
      [`${N}/a.md`]: 'a',
    })
    const a3 = await buildOk(b, changed)
    expect(a3).toEqual([])
    expect(await verifyGitLabActions(b, a3, changed)).toMatchObject({ kind: 'error' })
  })

  it('アーカイブも対象（未ロードで既存 SHA を保持すれば action なし）', async () => {
    const b = await base({ [`${A}/n/a.md`]: 'a', [`${A}/metadata.json`]: '{}' })
    const keep = await target({ [`${A}/n/a.md`]: 'a', [`${A}/metadata.json`]: '{}' }, [
      `${A}/n/a.md`,
      `${A}/metadata.json`,
    ])
    expect(await buildOk(b, keep)).toEqual([])
    const changed = await target({ [`${A}/metadata.json`]: '{}' }, [`${A}/metadata.json`])
    expect(summary(await buildOk(b, changed))).toEqual([`delete ${A}/n/a.md`])
  })

  it('サブモジュールなど blob でないエントリは比べない（delete を出さない）', async () => {
    const b: RemoteTreeEntry[] = [
      { path: `${N}/sub`, mode: '160000', type: 'commit', sha: 'c'.repeat(40) },
      { path: N, mode: '040000', type: 'tree', sha: 'd'.repeat(40) },
    ]
    expect(await buildOk(b, [])).toEqual([])
  })

  it('並びは delete → update → create、同じ種類の中はパスの昇順', async () => {
    const b = await base({
      [`${N}/z.md`]: '1',
      [`${N}/b.md`]: '1',
      [`${N}/y.md`]: '1',
      [`${N}/c.md`]: '1',
    })
    const t = await target({
      [`${N}/y.md`]: '2',
      [`${N}/c.md`]: '2',
      [`${N}/q.md`]: 'n',
      [`${N}/a.md`]: 'n',
    })
    expect(summary(await buildOk(b, t))).toEqual([
      `delete ${N}/b.md`,
      `delete ${N}/z.md`,
      `update ${N}/c.md`,
      `update ${N}/y.md`,
      `create ${N}/a.md`,
      `create ${N}/q.md`,
    ])
  })

  it('move・作者・mode は出さない', async () => {
    const b = await base({ [`${N}/old.md`]: 'x' })
    const t = await target({ [`${N}/new.md`]: 'x' })
    const actions = await buildOk(b, t)
    expect(summary(actions)).toEqual([`delete ${N}/old.md`, `create ${N}/new.md`])
    for (const a of actions) {
      expect(Object.keys(a).sort()).not.toContain('author_name')
      expect(Object.keys(a)).not.toContain('previous_path')
      expect(Object.keys(a)).not.toContain('execute_filemode')
    }
  })

  it.each([`${N}/../evil.md`, `${N}/./a.md`, `${N}//a.md`, `${N}/a/..`, `${A}/../../q.md`])(
    '危ないパス %s は送らない（C10）',
    async (path) => {
      expect(
        await buildGitLabActions([], [{ path, mode: '100644', type: 'blob', content: 'x' }])
      ).toEqual({
        kind: 'error',
        code: 'unsafe-path',
        reason: 'unsafe path',
      })
    }
  )

  it('目標に同じパスが 2 回あれば、片方に寄せずに送らない（内容が同じでも）', async () => {
    const b = await base({ [`${N}/a.md`]: 'a' })
    const twice: TreeItem[] = [
      { path: `${N}/a.md`, mode: '100644', type: 'blob', content: 'x' },
      { path: `${N}/a.md`, mode: '100644', type: 'blob', content: 'y' },
    ]
    const expected = { kind: 'error', code: 'duplicate-path', reason: 'duplicate path' }
    expect(await buildGitLabActions(b, twice)).toEqual(expected)
    expect(await buildGitLabActions(b, [twice[0], twice[0]])).toEqual(expected)
    // 検算も同じ入力を拒否する
    const update: GitLabAction = {
      action: 'update',
      file_path: `${N}/a.md`,
      encoding: 'base64',
      content: encodeContent('x'),
    }
    expect(await verifyGitLabActions(b, [update], twice)).toEqual(expected)
  })

  it('内容の不整合は self-check の分類', async () => {
    const t: TreeItem[] = [{ path: `${N}/a.md`, mode: '100644', type: 'blob', sha: 'a'.repeat(40) }]
    expect(await buildGitLabActions([], t)).toMatchObject({ kind: 'error', code: 'self-check' })
  })

  it('危ないパスの delete も送らない', async () => {
    const b: RemoteTreeEntry[] = [
      { path: `${N}/x/../y.md`, mode: '100644', type: 'blob', sha: 'a'.repeat(40) },
    ]
    expect(await buildGitLabActions(b, [])).toMatchObject({ kind: 'error' })
  })
})

describe('isSafeActionPath', () => {
  it.each([
    ['', false],
    ['/a.md', false],
    ['a//b.md', false],
    ['a/', false],
    ['.', false],
    ['..', false],
    ['a/./b', false],
    ['a/../b', false],
    ['.agasteer/notes/--/--.md', true],
    ['.agasteer/notes/.gitkeep', true],
    ['.agasteer/notes/a..b/...md', true],
    ['.hidden/x.md', true],
  ])('%s → %s', (path, ok) => {
    expect(isSafeActionPath(path)).toBe(ok)
  })
})

describe('verifyGitLabActions（GitLab の適用規則で検算）', () => {
  const create = (file_path: string, content = 'x'): GitLabAction => ({
    action: 'create',
    file_path,
    encoding: 'base64',
    content: encodeContent(content),
  })
  const del = (file_path: string): GitLabAction => ({ action: 'delete', file_path })
  const upd = (file_path: string, content: string): GitLabAction => ({
    action: 'update',
    file_path,
    encoding: 'base64',
    content: encodeContent(content),
  })

  it('C4 の組: create a.md/x.md → delete a.md は黙って落ちるので拒否、delete a.md → create a.md/x.md は通る', async () => {
    const b = await base({ 'a.md': 'file' })
    const t = await target({ 'a.md/x.md': 'x' })
    expect(await verifyGitLabActions(b, [create('a.md/x.md'), del('a.md')], t)).toMatchObject({
      kind: 'error',
    })
    expect(await verifyGitLabActions(b, [del('a.md'), create('a.md/x.md')], t)).toEqual({
      kind: 'ok',
    })
  })

  it('既にあるパスへの create・無いパスへの update / delete は拒否', async () => {
    const b = await base({ 'a.md': 'a' })
    expect(await verifyGitLabActions(b, [create('a.md')], await target({ 'a.md': 'x' }))).toEqual({
      kind: 'error',
      code: 'self-check',
      reason: 'create of existing path',
    })
    expect(await verifyGitLabActions(b, [upd('b.md', 'y')], await target({}))).toEqual({
      kind: 'error',
      code: 'self-check',
      reason: 'update of missing path',
    })
    expect(await verifyGitLabActions(b, [del('b.md')], await target({}))).toEqual({
      kind: 'error',
      code: 'self-check',
      reason: 'delete of missing path',
    })
    expect(await verifyGitLabActions(b, [del('a.md'), del('a.md')], await target({}))).toEqual({
      kind: 'error',
      code: 'self-check',
      reason: 'delete of missing path',
    })
  })

  it('今ディレクトリのパスへの create は拒否（GitLab は下のファイルを黙って消す）', async () => {
    const b = await base({ 'dir/k.md': 'k' })
    expect(await verifyGitLabActions(b, [create('dir')], await target({ dir: 'x' }))).toEqual({
      kind: 'error',
      code: 'self-check',
      reason: 'create over a directory',
    })
    // delete が先なら通る（ディレクトリ → ファイル）
    expect(
      await verifyGitLabActions(b, [del('dir/k.md'), create('dir')], await target({ dir: 'x' }))
    ).toEqual({ kind: 'ok' })
  })

  it('大文字小文字だけのリネーム（Memo.md → memo.md）は通る', async () => {
    const b = await base({ [`${N}/n/Memo.md`]: 'm' })
    const t = await target({ [`${N}/n/memo.md`]: 'm' })
    const actions = await buildOk(b, t)
    expect(summary(actions)).toEqual([`delete ${N}/n/Memo.md`, `create ${N}/n/memo.md`])
    expect(await verifyGitLabActions(b, actions, t)).toEqual({ kind: 'ok' })
  })

  it('ファイル → ディレクトリ、ディレクトリ → ファイルの入れ替えで、作った並びが検算を通る', async () => {
    // ファイル → ディレクトリ
    const b1 = await base({ [`${N}/n/sub.md`]: 'leaf' })
    const t1 = await target({ [`${N}/n/sub.md/.gitkeep`]: '', [`${N}/n/sub.md/x.md`]: 'x' })
    const a1 = await buildOk(b1, t1)
    expect(summary(a1)).toEqual([
      `delete ${N}/n/sub.md`,
      `create ${N}/n/sub.md/.gitkeep`,
      `create ${N}/n/sub.md/x.md`,
    ])
    expect(await verifyGitLabActions(b1, a1, t1)).toEqual({ kind: 'ok' })
    // 逆順（create を先）にすると拒否される
    expect(await verifyGitLabActions(b1, [...a1.slice(1), a1[0]], t1)).toMatchObject({
      kind: 'error',
    })

    // ディレクトリ → ファイル
    const b2 = await base({ [`${N}/n/sub.md/.gitkeep`]: '', [`${N}/n/sub.md/x.md`]: 'x' })
    const t2 = await target({ [`${N}/n/sub.md`]: 'leaf' })
    const a2 = await buildOk(b2, t2)
    expect(summary(a2)).toEqual([
      `delete ${N}/n/sub.md/.gitkeep`,
      `delete ${N}/n/sub.md/x.md`,
      `create ${N}/n/sub.md`,
    ])
    expect(await verifyGitLabActions(b2, a2, t2)).toEqual({ kind: 'ok' })
    expect(await verifyGitLabActions(b2, [a2[2], a2[0], a2[1]], t2)).toMatchObject({
      kind: 'error',
    })
  })

  it('結果が目標と 1 件でも違えば拒否（削除漏れ・内容の取り違え）', async () => {
    const b = await base({ [`${N}/a.md`]: 'a', [`${N}/b.md`]: 'b' })
    const t = await target({ [`${N}/a.md`]: 'a2' })
    // b.md の delete が抜けている
    expect(await verifyGitLabActions(b, [upd(`${N}/a.md`, 'a2')], t)).toMatchObject({
      kind: 'error',
    })
    // 内容が違う
    expect(
      await verifyGitLabActions(b, [del(`${N}/b.md`), upd(`${N}/a.md`, 'zzz')], t)
    ).toMatchObject({ kind: 'error' })
    expect(await verifyGitLabActions(b, [del(`${N}/b.md`), upd(`${N}/a.md`, 'a2')], t)).toEqual({
      kind: 'ok',
    })
  })

  it('外のファイル（README など）も含めた全体で比べる', async () => {
    const b = await base({ 'README.md': 'r', [`${N}/a.md`]: 'a' })
    const t = await target({ 'README.md': 'r', [`${N}/a.md`]: 'a2' }, ['README.md'])
    expect(await verifyGitLabActions(b, [upd(`${N}/a.md`, 'a2')], t)).toEqual({ kind: 'ok' })
    expect(
      await verifyGitLabActions(b, [upd(`${N}/a.md`, 'a2'), del('README.md')], t)
    ).toMatchObject({ kind: 'error' })
  })

  it('危ないパスの action は検算でも拒否', async () => {
    expect(await verifyGitLabActions([], [create(`${N}/../x.md`)], [])).toEqual({
      kind: 'error',
      code: 'unsafe-path',
      reason: 'unsafe path',
    })
  })
})

describe('buildGitLabActions・verifyGitLabActions の境界（観点表 T-A1〜A7）', () => {
  it('接頭辞の外の新しいパス（README.md）に内容のある目標は create になり、検算も通る', async () => {
    const b = await base({ [`${N}/a.md`]: 'a' })
    const t = await target({ [`${N}/a.md`]: 'a', 'README.md': '# r\n' }, [`${N}/a.md`])
    const actions = await buildOk(b, t)
    expect(actions).toEqual([
      {
        action: 'create',
        file_path: 'README.md',
        encoding: 'base64',
        content: encodeContent('# r\n'),
      },
    ])
    expect(await verifyGitLabActions(b, actions, t)).toEqual({ kind: 'ok' })
  })

  it('内容も SHA も無い目標で、H0 に無いパスは self-check で送らない', async () => {
    const t: TreeItem[] = [{ path: `${N}/a.md`, mode: '100644', type: 'blob' }]
    expect(await buildGitLabActions([], t)).toEqual({
      kind: 'error',
      code: 'self-check',
      reason: 'new path without content',
    })
  })

  it('H0 で空でない範囲内のファイルを、空の blob の SHA だけの目標にすると update（content は空）で、検算も通る', async () => {
    const b = await base({ [`${N}/n/.gitkeep`]: 'not empty' })
    const t: TreeItem[] = [{ path: `${N}/n/.gitkeep`, mode: '100644', type: 'blob', sha: EMPTY }]
    const actions = await buildOk(b, t)
    expect(actions).toEqual([
      { action: 'update', file_path: `${N}/n/.gitkeep`, encoding: 'base64', content: '' },
    ])
    expect(await verifyGitLabActions(b, actions, t)).toEqual({ kind: 'ok' })
  })

  it('接頭辞の境界: notes（スラッシュなし）・notes-old/・archives/ は目標に無くても delete せず、notes/ の下だけ delete する', async () => {
    const b = await base({
      '.agasteer/notes': 'a file named notes',
      '.agasteer/notes-old/x.md': 'x',
      '.agasteer/archives/y.md': 'y',
      [`${N}/x.md`]: 'x',
    })
    const t = await target(
      {
        '.agasteer/notes': 'a file named notes',
        '.agasteer/notes-old/x.md': 'x',
        '.agasteer/archives/y.md': 'y',
      },
      ['.agasteer/notes', '.agasteer/notes-old/x.md', '.agasteer/archives/y.md']
    )
    const actions = await buildOk(b, t)
    expect(summary(actions)).toEqual([`delete ${N}/x.md`])

    // 範囲の外は、目標から落としても delete を出さない（検算で目標と合わず、送らずに止まる）
    const dropped = await buildOk(b, [])
    expect(summary(dropped)).toEqual([`delete ${N}/x.md`])
    expect(await verifyGitLabActions(b, dropped, [])).toMatchObject({
      kind: 'error',
      code: 'self-check',
    })
  })

  it.each([
    ['0 件', {}, []],
    ['1 件', { [`${N}/a.md`]: 'a2' }, [`update ${N}/a.md`]],
    ['2 件', { [`${N}/a.md`]: 'a2', [`${N}/b.md`]: 'b' }, [`update ${N}/a.md`, `create ${N}/b.md`]],
  ])('actions が %s のときも検算が通る', async (_n, changes, expected) => {
    const b = await base({ [`${N}/a.md`]: 'a' })
    const t = await target(
      { [`${N}/a.md`]: 'a', ...changes },
      changes[`${N}/a.md`] ? [] : [`${N}/a.md`]
    )
    const actions = await buildOk(b, t)
    expect(summary(actions)).toEqual(expected)
    expect(await verifyGitLabActions(b, actions, t)).toEqual({ kind: 'ok' })
  })

  it.each([
    [
      'update',
      { action: 'update', file_path: `${N}/a.md`, encoding: 'base64', content: '!!!not base64!!!' },
    ],
    ['create', { action: 'create', file_path: `${N}/b.md`, encoding: 'base64', content: '%%%' }],
  ] as const)(
    'base64 でない内容の %s を検算に渡すと、例外を投げずに self-check の失敗を返す',
    async (_n, action) => {
      const b = await base({ [`${N}/a.md`]: 'a' })
      const t = await target({ [`${N}/a.md`]: 'x', [`${N}/b.md`]: 'y' })
      await expect(verifyGitLabActions(b, [action as GitLabAction], t)).resolves.toEqual({
        kind: 'error',
        code: 'self-check',
        reason: 'content is not base64',
      })
    }
  )

  it.each([
    ['BOM', '﻿with bom\n'],
    ['CRLF', 'line1\r\nline2\r\n'],
    ['絵文字', '🍣🧑‍💻 ノート\n'],
    ['0 文字', ''],
    ['1 文字', 'a'],
  ])(
    '%s の内容でも create・update の検算が通り、action を戻した SHA が目標の SHA と一致する',
    async (_n, content) => {
      const b = await base({ [`${N}/exists.md`]: 'old' })
      const t: TreeItem[] = [
        { path: `${N}/exists.md`, mode: '100644', type: 'blob', content },
        { path: `${N}/new.md`, mode: '100644', type: 'blob', content },
      ]
      const actions = await buildOk(b, t)
      expect(summary(actions)).toEqual([`update ${N}/exists.md`, `create ${N}/new.md`])
      expect(await verifyGitLabActions(b, actions, t)).toEqual({ kind: 'ok' })
      const want = await calculateGitBlobSha(content)
      for (const a of actions) {
        if (a.action === 'delete') throw new Error('unexpected delete')
        const sha =
          a.content === undefined || a.content === ''
            ? EMPTY
            : await calculateGitBlobShaFromBytes(decodeBase64ToBytes(a.content))
        expect(sha).toBe(want)
      }
    }
  )
})
