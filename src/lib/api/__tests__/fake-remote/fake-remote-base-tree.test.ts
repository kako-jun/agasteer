/**
 * 偽リモートの `base_tree` の振る舞い（#426）。
 *
 * アプリの Push が `POST /git/trees` を「`base_tree` ＋差分」で送るようになったので、偽リモートも
 * `base_tree` を解釈する。ここでは、その解釈が実 GitHub で確かめた振る舞い（#426 の実測。使い捨てリポジトリで、
 * ディレクトリ・パスの組合せを試したもの）と同じであること、確かめていない組み合わせは 422 で落ちることを固定する:
 * - 保持・上書き・追加
 * - `sha: null` は、ディレクトリ内の全削除（ディレクトリも消える）・ディレクトリ自体のパス（type tree）の削除・
 *   削除と編集と追加の同時、で成功する
 * - 存在しないパスの `sha: null` だけが 422 `GitRPC::BadObjectState`
 */
import { describe, expect, it } from 'vitest'
import { FakeRemote, RemoteError, gitBlobSha, type TreeInput } from './fake-remote'
import { createGitHubWire } from './github-wire'

const T0 = Date.UTC(2026, 0, 1)
const enc = new TextEncoder()
const blob = (path: string, content: string): TreeInput => ({
  path,
  mode: '100644',
  type: 'blob',
  content,
})
const del = (path: string, type = 'blob'): TreeInput => ({
  path,
  mode: type === 'tree' ? '040000' : '100644',
  type,
  sha: null,
})

function setup() {
  const remote = new FakeRemote({ now: () => T0 })
  const base = remote.createTree([
    blob('README.md', 'readme\n'),
    blob('d/a.md', 'a\n'),
    blob('d/b.md', 'b\n'),
    blob('e/sub/c.md', 'c\n'),
  ])
  /** 結果の tree のファイル集合（path → 内容） */
  const filesOf = (tree: string) =>
    Object.fromEntries(
      remote
        .listTree(tree)
        .entries.filter((e) => e.type === 'blob')
        .map((e) => [e.path, new TextDecoder().decode(remote.getBlob(e.sha))])
    )
  return { remote, base, filesOf }
}

describe('FakeRemote.createTree の base_tree（実測どおり）', () => {
  it('base の内容を保持し、項目のパスを上書き・追加する', () => {
    const { remote, base, filesOf } = setup()
    const t = remote.createTree([blob('d/a.md', 'A\n'), blob('new/x.md', 'x\n')], base)
    expect(filesOf(t)).toEqual({
      'README.md': 'readme\n',
      'd/a.md': 'A\n',
      'd/b.md': 'b\n',
      'e/sub/c.md': 'c\n',
      'new/x.md': 'x\n',
    })
  })

  it('既存の blob を SHA で指す項目も使える（mode の変更を含む）', () => {
    const { remote, base } = setup()
    const sha = gitBlobSha(enc.encode('b\n'))
    const t = remote.createTree([{ path: 'd/b.md', mode: '100755', type: 'blob', sha }], base)
    expect(remote.listTree(t).entries.find((e) => e.path === 'd/b.md')?.mode).toBe('100755')
  })

  it('結果は、同じファイル集合を base_tree なしで作った tree と同じ SHA になる', () => {
    const { remote, base } = setup()
    const viaBase = remote.createTree([blob('d/a.md', 'A\n'), del('d/b.md')], base)
    const full = remote.createTree([
      blob('README.md', 'readme\n'),
      blob('d/a.md', 'A\n'),
      blob('e/sub/c.md', 'c\n'),
    ])
    expect(viaBase).toBe(full)
  })

  it('sha: null でファイルを消す。ディレクトリ内の全削除で、ディレクトリも消える', () => {
    const { remote, base, filesOf } = setup()
    const t = remote.createTree([del('d/a.md'), del('d/b.md')], base)
    expect(filesOf(t)).toEqual({ 'README.md': 'readme\n', 'e/sub/c.md': 'c\n' })
    expect(remote.listTree(t).entries.some((e) => e.path === 'd')).toBe(false)
  })

  it('入れ子の最後のファイルを消すと、空になった親ディレクトリも全部消える', () => {
    const { remote, base } = setup()
    const t = remote.createTree([del('e/sub/c.md')], base)
    const paths = remote.listTree(t).entries.map((e) => e.path)
    expect(paths).not.toContain('e')
    expect(paths).not.toContain('e/sub')
  })

  it('ディレクトリ自体のパス（type tree・sha null）を消す', () => {
    const { remote, base, filesOf } = setup()
    const t = remote.createTree([del('e', 'tree')], base)
    expect(filesOf(t)).toEqual({ 'README.md': 'readme\n', 'd/a.md': 'a\n', 'd/b.md': 'b\n' })
  })

  it('削除と編集と追加を同時に', () => {
    const { remote, base, filesOf } = setup()
    const t = remote.createTree(
      [blob('d/a.md', 'A\n'), blob('d/z.md', 'z\n'), del('d/b.md'), del('README.md')],
      base
    )
    expect(filesOf(t)).toEqual({ 'd/a.md': 'A\n', 'd/z.md': 'z\n', 'e/sub/c.md': 'c\n' })
  })

  it('全ファイルを消すと空 tree', () => {
    const { remote, base } = setup()
    const t = remote.createTree(
      [del('README.md'), del('d/a.md'), del('d/b.md'), del('e/sub/c.md')],
      base
    )
    expect(remote.listTree(t).entries).toEqual([])
  })

  it('存在しないパスの sha: null は 422 GitRPC::BadObjectState（当時の b38628e のエラーの原因）', () => {
    const { remote, base } = setup()
    expect(() => remote.createTree([del('d/nope.md')], base)).toThrowError(/GitRPC::BadObjectState/)
    expect(() => remote.createTree([del('nodir/x.md')], base)).toThrowError(
      /GitRPC::BadObjectState/
    )
  })

  it('同じリクエストで先に足したパスでも、base に無ければ消せない（base に対して判定する）', () => {
    const { remote, base } = setup()
    expect(() => remote.createTree([blob('n.md', 'n\n'), del('n.md')], base)).toThrowError(
      RemoteError
    )
  })

  it('base_tree なしの sha: null は 422（アプリは送らない）', () => {
    const { remote } = setup()
    expect(() => remote.createTree([del('README.md')])).toThrowError(RemoteError)
  })

  describe('確かめていない組み合わせは 422 で落とす（アプリが送らないはずの形を黙って通さない）', () => {
    it('有効な tree でない base_tree', () => {
      const { remote } = setup()
      expect(() => remote.createTree([blob('a', 'a')], '0'.repeat(40))).toThrowError(
        /base_tree is not a valid tree/
      )
    })
    it('同じパスが 2 回', () => {
      const { remote, base } = setup()
      expect(() =>
        remote.createTree([blob('d/a.md', '1'), blob('d/a.md', '2')], base)
      ).toThrowError(/unverified/)
    })
    it('base のファイルの下へのパス（ファイル → ディレクトリ）', () => {
      const { remote, base } = setup()
      expect(() => remote.createTree([blob('README.md/x.md', 'x')], base)).toThrowError(
        /unverified/
      )
    })
    it('base のディレクトリのパスへのファイル（ディレクトリ → ファイル）', () => {
      const { remote, base } = setup()
      expect(() => remote.createTree([blob('d', 'x')], base)).toThrowError(/unverified/)
    })
  })
})

describe('GitHubWire: POST /git/trees の base_tree', () => {
  it('base_tree を偽リモートに渡す。存在しないパスの削除は 422', async () => {
    const remote = new FakeRemote({ now: () => T0, tokens: ['tok'] })
    remote.seed([{ 'a.md': 'a\n', 'b.md': 'b\n' }])
    const base = remote.resolveTreeish(remote.headOf()!)
    const wire = createGitHubWire({ remote, repo: 'owner/repo' })
    const send = (body: unknown) =>
      wire.fetch('https://api.github.com/repos/owner/repo/git/trees', {
        method: 'POST',
        headers: { Authorization: 'Bearer tok', 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })

    const ok = await send({ base_tree: base, tree: [del('b.md')] })
    expect(ok.status).toBe(201)
    const { sha } = await ok.json()
    expect(remote.listTree(sha).entries.map((e) => e.path)).toEqual(['a.md'])

    const bad = await send({ base_tree: base, tree: [del('zzz.md')] })
    expect(bad.status).toBe(422)
  })
})

describe('FakeRemote.rejectBaseTree（#426 の故障注入）', () => {
  it('base_tree 付きだけを指定回数 422 にし、base_tree なしは通す', () => {
    const { remote, base } = setup()
    remote.rejectBaseTree(1)
    expect(() => remote.createTree([blob('d/a.md', 'A\n')], base)).toThrowError(RemoteError)
    // base_tree なしは影響を受けない
    remote.rejectBaseTree(1)
    expect(() => remote.createTree([blob('x', 'x')])).not.toThrow()
    expect(() => remote.createTree([blob('d/a.md', 'A\n')], base)).toThrowError(RemoteError)
    // 回数を使い切れば通る
    expect(() => remote.createTree([blob('d/a.md', 'A\n')], base)).not.toThrow()
  })
})
