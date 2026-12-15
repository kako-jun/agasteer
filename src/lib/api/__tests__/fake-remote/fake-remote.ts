/**
 * 偽のリモート: モデル層 `FakeRemote`（形式に依存しない。#374 / #360 PR 2）
 *
 * test-matrix §5.1 の 2 層構成の下の層。ブランチ → コミット → tree → blob の有向グラフと、
 * その上の操作（ref を読む・コミットを作る・ref を動かす・tree/blob を読む・初期化）だけを持つ。
 * HTTP の形（URL・ヘッダ・本文・ステータス）は一切知らない。形は上の層のワイヤ
 * （`github-wire.ts`。後から `GitLabWire` を同じモデルの上に載せる）が決める。
 *
 * - SHA は実物の git と同じ方式で計算する（blob / tree / commit のオブジェクト形式の SHA-1）。
 *   アプリ本体が `calculateGitBlobSha` で手元計算した値とリモートの値が一致する必要があるため。
 *   時刻（コミットの日時）は注入された `now()` から取るので、固定の時計なら全 SHA が決定的。
 * - 故障注入（`failNext`・`failAlways`・`dropResponse`・`rateLimit`・`hold`）は「操作名」に
 *   かける。操作名は形式に依存しない語（下の `RemoteOp`）で、GitHub でも GitLab でも同じ意味。
 *   `refReadLag(n)` はモデル層の挙動（ref 更新後の n 回の読みが更新前の値を返す）。
 *
 * テスト基盤のみ。アプリ本体からは import しない。
 */
import { createHash } from 'node:crypto'

/** 形式に依存しない操作名。故障注入・呼び出し記録のキー */
export type RemoteOp =
  | 'getUser'
  | 'getRepo'
  | 'otherRepo'
  | 'getRef'
  | 'updateRef'
  | 'getCommit'
  | 'createCommit'
  | 'getTree'
  | 'createTree'
  | 'getBlob'
  | 'getContents'
  | 'putContents'
  /**
   * GitLab の `POST /repository/commits`（tree・コミット・先端の更新を 1 回でする。#381）。
   * GitHub の `createTree`→`createCommit`→`updateRef` に当たる着地の操作で、`dropResponse` は
   * 「コミットは作られ、応答だけ失われる」（GitHub の `updateRef` の `dropResponse` と同じ状態）
   */
  | 'commitActions'
  /** GitLab の `GET /repository/archive.zip`（本文のまとめ取り。#382）。GitHub 形式には無い */
  | 'getArchive'
  /**
   * リポジトリの作成（メディアリポの lazy 作成。#383 PR 11b）。GitLab の `POST /projects`、
   * GitHub の `POST /user/repos`（`github-media-wire.ts`）。作られる側の `FakeRemote` で数える
   */
  | 'createRepo'
  /** GitHub の Contents API の DELETE（メディアの削除。`github-media-wire.ts`）。GitLab は `commitActions` */
  | 'deleteContents'

export interface RemoteFile {
  mode: string
  sha: string
}

export interface RemoteCommit {
  sha: string
  tree: string
  parents: string[]
  message: string
  author: { name: string; email: string; date: string }
  committer: { name: string; email: string; date: string }
}

/** tree の再帰一覧の 1 行（GitHub の `recursive=1` と同じく、中間の tree も含む） */
export interface TreeListEntry {
  path: string
  mode: string
  type: 'blob' | 'tree'
  sha: string
  size?: number
}

/**
 * `createTree` の入力 1 件（content か sha のどちらかを持つ blob）。
 * `sha: null` は `base_tree` を付けたときだけ使える削除（#426）
 */
export interface TreeInput {
  path: string
  mode: string
  type: string
  content?: string
  sha?: string | null
}

/** モデル操作の失敗。ワイヤが形式ごとのステータス・本文に直す */
export class RemoteError extends Error {
  constructor(
    readonly code:
      | 'not_found'
      | 'empty_repository'
      | 'unprocessable'
      | 'not_fast_forward'
      | 'unauthorized',
    message: string
  ) {
    super(message)
    this.name = 'RemoteError'
  }
}

export const EMPTY_TREE_SHA = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'

function sha1(...parts: Uint8Array[]): string {
  const h = createHash('sha1')
  for (const p of parts) h.update(p)
  return h.digest('hex')
}

const enc = new TextEncoder()

export function gitBlobSha(content: Uint8Array): string {
  return sha1(enc.encode(`blob ${content.length}\0`), content)
}

/** 故障注入の 1 件。ワイヤが `intercept()` で受け取って形式に直す */
export type Fault =
  | { kind: 'fail'; status: number; message?: string }
  /** リクエストは反映し、応答は返さない（`hang`＝応答が来ない / `reject`＝通信エラー） */
  | { kind: 'drop'; mode: 'hang' | 'reject' }
  | { kind: 'rateLimit' }

export interface InterceptResult {
  fault?: Fault
  /** 呼ばれるまで待たせる（`hold` の解放を待つ） */
  gate?: Promise<void>
}

interface FaultEntry {
  fault: Fault
  /** 残り回数。Infinity は常時 */
  remaining: number
}

export interface FakeRemoteOptions {
  /** 現在時刻（ミリ秒）。コミットの日時とレート制限の reset に使う。固定の時計を渡す */
  now: () => number
  /** この数を超える tree の再帰一覧は `truncated`（既定は無制限） */
  treeEntryLimit?: number
  /** 受け付けるトークン（空なら何でも通す）。外れたら 401 */
  tokens?: string[]
  defaultBranch?: string
}

/** `hold(op)` の門。到着した呼び出しを、解放されるまで 1 件ずつ止める */
interface HeldGate {
  op: RemoteOp
  /** 止められている呼び出しの解放関数（到着順） */
  waiting: (() => void)[]
  /** 到着を待つ人（`arrived(n)`） */
  watchers: { n: number; resolve: () => void }[]
  /** 以後に到着した呼び出しを止めない（`releaseAll` 後） */
  open: boolean
  /** 止める件数の上限（`stallNext`）。この件数を止めたら、以後に到着した呼び出しは止めない */
  limit?: number
  /** これまでに止めた件数 */
  captured: number
}

export class FakeRemote {
  readonly defaultBranch: string
  readonly tokens: Set<string>
  private readonly now: () => number
  treeEntryLimit: number

  private readonly blobs = new Map<string, Uint8Array>()
  /** tree SHA → 直下のエントリ（name → {mode, sha, type}） */
  private readonly trees = new Map<
    string,
    Map<string, { mode: string; sha: string; type: string }>
  >()
  private readonly commits = new Map<string, RemoteCommit>()
  private readonly refs = new Map<string, string>()
  /** ref 更新前の値（`refReadLag` 用）と、返すべき残り回数 */
  private lag: { branch: string; staleSha: string | null; remaining: number } | null = null
  private pendingLag = 0
  /** `rejectBaseTree` の残り回数 */
  private baseTreeRejects = 0

  private repoExists = true
  private readonly faults = new Map<RemoteOp, FaultEntry[]>()
  private readonly holds: HeldGate[] = []
  /** 何回その操作が呼ばれたか（シナリオのアサーション用） */
  readonly opCounts = new Map<RemoteOp, number>()
  /** これまでに呼ばれた操作の並び（直前の操作を見て、リモートを動かす／故障を注入する用） */
  readonly opLog: RemoteOp[] = []
  private readonly beforeHooks: { op: RemoteOp; fn: () => void }[] = []

  constructor(options: FakeRemoteOptions) {
    this.now = options.now
    this.treeEntryLimit = options.treeEntryLimit ?? Infinity
    this.tokens = new Set(options.tokens ?? [])
    this.defaultBranch = options.defaultBranch ?? 'main'
    this.trees.set(EMPTY_TREE_SHA, new Map())
  }

  // ------------------------------------------------------------------
  // リポジトリ・認証
  // ------------------------------------------------------------------

  /** リポジトリを消す／戻す（404 の再現） */
  setRepoExists(exists: boolean): void {
    this.repoExists = exists
  }

  checkRepo(): void {
    if (!this.repoExists) throw new RemoteError('not_found', 'Not Found')
  }

  checkToken(token: string | undefined): void {
    if (this.tokens.size > 0 && (!token || !this.tokens.has(token))) {
      throw new RemoteError('unauthorized', 'Bad credentials')
    }
  }

  /** リポジトリが今あるか（`setRepoExists` の値。メディアリポの作成の再現に使う） */
  exists(): boolean {
    return this.repoExists
  }

  /**
   * 保存しているすべての blob のバイト数の合計（履歴にしか無い blob も含む）。GitLab の
   * `statistics.repository_size` の代わり（削除したファイルも容量に残る。設計書 E-1）
   */
  storedBytes(): number {
    let total = 0
    for (const blob of this.blobs.values()) total += blob.length
    return total
  }

  /** コミットが 1 つも無い（空リポジトリ）か */
  isEmpty(): boolean {
    return this.refs.size === 0
  }

  // ------------------------------------------------------------------
  // 読み
  // ------------------------------------------------------------------

  /** ブランチの先頭。空リポジトリは `empty_repository`、無いブランチは `not_found` */
  getRef(branch: string): string {
    if (this.isEmpty()) throw new RemoteError('empty_repository', 'Git Repository is empty.')
    const sha = this.refs.get(branch)
    if (!sha) throw new RemoteError('not_found', 'Not Found')
    if (this.lag && this.lag.branch === branch && this.lag.remaining > 0 && this.lag.staleSha) {
      this.lag.remaining--
      return this.lag.staleSha
    }
    return sha
  }

  /** 遅延を介さない実際の先頭（シナリオのアサーション用。呼び出し数にも入らない） */
  headOf(branch: string = this.defaultBranch): string | null {
    return this.refs.get(branch) ?? null
  }

  getCommit(sha: string): RemoteCommit {
    const c = this.commits.get(sha)
    if (!c) throw new RemoteError('not_found', 'Not Found')
    return c
  }

  hasCommit(sha: string): boolean {
    return this.commits.has(sha)
  }

  /** コミット SHA か tree SHA から、tree の SHA を引く（GitHub は treeish を受け付ける） */
  resolveTreeish(treeish: string): string {
    const c = this.commits.get(treeish)
    if (c) return c.tree
    if (this.trees.has(treeish)) return treeish
    throw new RemoteError('not_found', 'Not Found')
  }

  /** tree の再帰一覧（git の並び順。中間の tree を含む）。上限超過は truncated */
  listTree(treeSha: string): { entries: TreeListEntry[]; truncated: boolean } {
    const out: TreeListEntry[] = []
    const walk = (sha: string, prefix: string) => {
      const dir = this.trees.get(sha)
      if (!dir) throw new RemoteError('not_found', 'Not Found')
      const names = [...dir.keys()].sort((a, b) =>
        compareGitName(a, dir.get(a)!.type === 'tree', b, dir.get(b)!.type === 'tree')
      )
      for (const name of names) {
        const e = dir.get(name)!
        const path = prefix ? `${prefix}/${name}` : name
        if (e.type === 'tree') {
          out.push({ path, mode: '040000', type: 'tree', sha: e.sha })
          walk(e.sha, path)
        } else {
          out.push({
            path,
            mode: e.mode,
            type: 'blob',
            sha: e.sha,
            size: this.blobs.get(e.sha)?.length,
          })
        }
      }
    }
    walk(treeSha, '')
    if (out.length > this.treeEntryLimit) {
      return { entries: out.slice(0, this.treeEntryLimit), truncated: true }
    }
    return { entries: out, truncated: false }
  }

  getBlob(sha: string): Uint8Array {
    const b = this.blobs.get(sha)
    if (!b) throw new RemoteError('not_found', 'Not Found')
    return b
  }

  /** あるコミット（省略時はブランチ先頭）の tree 上のファイル。無ければ not_found */
  readFile(path: string, ref?: string): Uint8Array {
    const commitSha = ref ?? this.refs.get(this.defaultBranch)
    if (!commitSha) throw new RemoteError('not_found', 'Not Found')
    const treeSha = this.resolveTreeish(commitSha)
    const hit = this.listTree(treeSha).entries.find((e) => e.type === 'blob' && e.path === path)
    if (!hit) throw new RemoteError('not_found', 'Not Found')
    return this.getBlob(hit.sha)
  }

  /** ブランチ先頭のファイル集合（path → {mode, sha}）。アサーション・シード用 */
  files(commitSha?: string): Map<string, RemoteFile> {
    const sha = commitSha ?? this.refs.get(this.defaultBranch)
    const out = new Map<string, RemoteFile>()
    if (!sha) return out
    for (const e of this.listTree(this.resolveTreeish(sha)).entries) {
      if (e.type === 'blob') out.set(e.path, { mode: e.mode, sha: e.sha })
    }
    return out
  }

  fileText(path: string, commitSha?: string): string | null {
    const sha = commitSha ?? this.refs.get(this.defaultBranch)
    if (!sha) return null
    const hit = this.files(sha).get(path)
    return hit ? new TextDecoder().decode(this.getBlob(hit.sha)) : null
  }

  /** 先頭から親を辿った履歴（新しい順。最初の親だけを辿る） */
  history(branch: string = this.defaultBranch): string[] {
    const out: string[] = []
    let cur = this.refs.get(branch)
    while (cur) {
      out.push(cur)
      cur = this.commits.get(cur)?.parents[0]
    }
    return out
  }

  // ------------------------------------------------------------------
  // 書き
  // ------------------------------------------------------------------

  createBlob(content: Uint8Array): string {
    const sha = gitBlobSha(content)
    this.blobs.set(sha, content)
    return sha
  }

  /**
   * ネストした tree を作る。content を持つ項目は blob を作る。sha を持つ項目は、既存の blob でなければ 422。
   *
   * `baseTree` なし: 全ファイルを明示（従来のアプリの送り方。シードもこれ）。
   * `baseTree` あり（#426）: 実 GitHub で確かめた振る舞いだけを再現し、確かめていない組み合わせは 422 で落とす
   * （アプリが送らないはずの形を、黙って通さない）:
   * - base の内容を保持し、項目のパスを上書き・追加する
   * - `sha: null` は削除。base に実在するパス（ファイル、またはディレクトリのパス＝type `tree`）だけ消せる。
   *   存在しないパスは 422 `GitRPC::BadObjectState`（実測）。中身が全部消えたディレクトリは消える（実測）
   * - 未確認（422 にする）: 有効な tree でない `baseTree`・同じパスが 2 回・ファイルの下へのパス・
   *   ディレクトリのパスへのファイルの書き込み（ファイル ↔ ディレクトリの入れ替え）
   */
  createTree(items: TreeInput[], baseTree?: string): string {
    if (baseTree !== undefined) return this.createTreeOnBase(items, baseTree)
    const root = new Map<string, FileLeaf | Dir>()
    for (const item of items) {
      if (item.type !== 'blob') {
        throw new RemoteError('unprocessable', `Unsupported tree item type: ${item.type}`)
      }
      let sha: string
      if (item.content !== undefined) {
        sha = this.createBlob(enc.encode(item.content))
      } else if (item.sha) {
        if (!this.blobs.has(item.sha)) {
          throw new RemoteError('unprocessable', `GitRPC::BadObjectState: ${item.sha}`)
        }
        sha = item.sha
      } else {
        throw new RemoteError('unprocessable', 'tree.sha and tree.content are both missing')
      }
      const parts = item.path.split('/')
      let dir = root
      for (let i = 0; i < parts.length - 1; i++) {
        let next = dir.get(parts[i])
        if (!next || !('children' in next)) {
          next = { children: new Map() }
          dir.set(parts[i], next)
        }
        dir = next.children
      }
      dir.set(parts[parts.length - 1], { mode: item.mode, sha })
    }
    return this.storeDir(root)
  }

  /** `createTree` の `base_tree` あり（#426）。振る舞いは `createTree` の説明 */
  private createTreeOnBase(items: TreeInput[], baseTree: string): string {
    if (this.baseTreeRejects > 0) {
      this.baseTreeRejects--
      throw new RemoteError('unprocessable', 'GitRPC::BadObjectState (injected: base_tree)')
    }
    if (!this.trees.has(baseTree)) {
      throw new RemoteError('unprocessable', 'base_tree is not a valid tree')
    }
    const root = this.loadDir(baseTree)
    // base にあったパス（ファイルとディレクトリ）。削除はこれに対して判定する
    const basePaths = new Set(this.listTree(baseTree).entries.map((e) => e.path))
    const seen = new Set<string>()
    const unverified = (what: string) =>
      new RemoteError('unprocessable', `unverified with base_tree: ${what}`)

    for (const item of items) {
      if (seen.has(item.path)) throw unverified(`duplicate path ${item.path}`)
      seen.add(item.path)
      const parts = item.path.split('/')
      const name = parts[parts.length - 1]

      if (item.sha === null) {
        if (!basePaths.has(item.path)) {
          throw new RemoteError('unprocessable', `GitRPC::BadObjectState: ${item.path}`)
        }
        const parent = this.walkDir(root, parts.slice(0, -1))
        parent?.delete(name)
        continue
      }
      if (item.type !== 'blob') {
        throw new RemoteError('unprocessable', `Unsupported tree item type: ${item.type}`)
      }
      let sha: string
      if (item.content !== undefined) {
        sha = this.createBlob(enc.encode(item.content))
      } else if (item.sha) {
        if (!this.blobs.has(item.sha)) {
          throw new RemoteError('unprocessable', `GitRPC::BadObjectState: ${item.sha}`)
        }
        sha = item.sha
      } else {
        throw new RemoteError('unprocessable', 'tree.sha and tree.content are both missing')
      }
      let dir = root
      for (let i = 0; i < parts.length - 1; i++) {
        const found = dir.get(parts[i])
        let next: Dir
        if (found === undefined) {
          next = { children: new Map() }
          dir.set(parts[i], next)
        } else if ('children' in found) {
          next = found
        } else {
          throw unverified(`path under a file ${item.path}`)
        }
        dir = next.children
      }
      const existing = dir.get(name)
      if (existing && 'children' in existing) {
        throw unverified(`file over a directory ${item.path}`)
      }
      dir.set(name, { mode: item.mode, sha })
    }
    pruneEmptyDirs(root)
    return this.storeDir(root)
  }

  /** 保存済みの tree を、書き換えられる入れ子の形に展開する */
  private loadDir(sha: string): Map<string, FileLeaf | Dir> {
    const out = new Map<string, FileLeaf | Dir>()
    for (const [name, e] of this.trees.get(sha) ?? []) {
      out.set(
        name,
        e.type === 'tree' ? { children: this.loadDir(e.sha) } : { mode: e.mode, sha: e.sha }
      )
    }
    return out
  }

  /** 入れ子の形で、`parts` のディレクトリを辿る（無い・ファイルなら undefined） */
  private walkDir(
    root: Map<string, FileLeaf | Dir>,
    parts: string[]
  ): Map<string, FileLeaf | Dir> | undefined {
    let dir = root
    for (const p of parts) {
      const next = dir.get(p)
      if (!next || !('children' in next)) return undefined
      dir = next.children
    }
    return dir
  }

  private storeDir(dir: Map<string, FileLeaf | Dir>): string {
    const entries = new Map<string, { mode: string; sha: string; type: string }>()
    for (const [name, v] of dir) {
      if ('children' in v)
        entries.set(name, { mode: '40000', sha: this.storeDir(v.children), type: 'tree' })
      else entries.set(name, { mode: v.mode, sha: v.sha, type: 'blob' })
    }
    const sha = treeSha(entries)
    this.trees.set(sha, entries)
    return sha
  }

  createCommit(input: {
    message: string
    tree: string
    parents: string[]
    author?: { name: string; email: string }
    committer?: { name: string; email: string }
  }): RemoteCommit {
    if (!this.trees.has(input.tree)) {
      throw new RemoteError('unprocessable', 'Tree SHA does not exist')
    }
    for (const p of input.parents) {
      if (!this.commits.has(p)) throw new RemoteError('unprocessable', 'Parent SHA does not exist')
    }
    const date = new Date(this.now()).toISOString().replace(/\.\d{3}Z$/, 'Z')
    const author = { ...(input.author ?? { name: 'fake', email: 'fake@example.invalid' }), date }
    const committer = { ...(input.committer ?? author), date }
    const text =
      `tree ${input.tree}\n` +
      input.parents.map((p) => `parent ${p}\n`).join('') +
      `author ${author.name} <${author.email}> ${Math.floor(this.now() / 1000)} +0000\n` +
      `committer ${committer.name} <${committer.email}> ${Math.floor(this.now() / 1000)} +0000\n\n` +
      input.message
    const body = enc.encode(text)
    const sha = sha1(enc.encode(`commit ${body.length}\0`), body)
    const commit: RemoteCommit = {
      sha,
      tree: input.tree,
      parents: [...input.parents],
      message: input.message,
      author,
      committer,
    }
    this.commits.set(sha, commit)
    return commit
  }

  /**
   * ref を動かす。force なしは fast-forward のときだけ（GitHub の `Update is not a fast forward`）。
   * 存在しないブランチへの更新は 422（実 GitHub は `Reference does not exist`。記憶に基づく。アプリは呼ばない。
   * 実機の契約テスト T71〜T77 で突き合わせる）。
   */
  updateRef(branch: string, sha: string, force: boolean): void {
    if (!this.commits.has(sha)) throw new RemoteError('unprocessable', 'Object does not exist')
    const cur = this.refs.get(branch)
    if (!cur) throw new RemoteError('unprocessable', 'Reference does not exist')
    if (!force && !this.isAncestor(cur, sha)) {
      throw new RemoteError('not_fast_forward', 'Update is not a fast forward')
    }
    this.setRef(branch, sha)
  }

  /**
   * ブランチの先端の上に、ファイル集合全体を与えたコミットを 1 つ積み、先端を進める（GitLab の Commits API の着地）。
   * ブランチが無ければ親なしで作る（空リポジトリの最初のコミット。GitLab は既定ブランチになる）。
   * `files` の各 SHA は既存の blob であること
   */
  commitOnBranch(branch: string, files: Map<string, RemoteFile>, message: string): RemoteCommit {
    const head = this.refs.get(branch)
    const tree = this.createTree(
      [...files].map(([path, f]) => ({ path, mode: f.mode, type: 'blob', sha: f.sha }))
    )
    const commit = this.createCommit({ message, tree, parents: head ? [head] : [] })
    this.setRef(branch, commit.sha)
    return commit
  }

  /**
   * コミット `from` から最初の親を辿って、`path` のファイルを最後に変えた（作った・内容を変えた）コミット。
   * `from` にファイルが無ければ null（GitLab の `last_commit_id` の再現）。
   * GitLab の `last_for_path` は履歴全体から探すが、ここは最初の親だけを辿る（マージを挟むと違いうる。gitlab-wire.ts の冒頭）
   */
  lastCommitForPath(from: string, path: string): string | null {
    let cur: string | undefined = from
    while (cur) {
      const c = this.commits.get(cur)
      if (!c) return null
      const here = this.files(cur).get(path)?.sha
      if (here === undefined) return null
      const parent: string | undefined = c.parents[0]
      const before = parent ? this.files(parent).get(path)?.sha : undefined
      if (here !== before) return cur
      cur = parent
    }
    return null
  }

  /** 空リポジトリへの最初のコミット（Contents API の初期化。tree にファイルを足して作る） */
  initialCommit(
    branch: string,
    files: { path: string; content: Uint8Array }[],
    message: string
  ): RemoteCommit {
    if (!this.isEmpty()) throw new RemoteError('unprocessable', 'Repository is not empty')
    const tree = this.createTreeFromBytes(files)
    const commit = this.createCommit({ message, tree, parents: [] })
    this.refs.set(branch, commit.sha)
    return commit
  }

  /** Contents API の PUT（既定ブランチにファイル 1 つを足す／更新して 1 コミットを積む） */
  putFile(path: string, content: Uint8Array, message: string): RemoteCommit {
    const head = this.refs.get(this.defaultBranch)
    if (!head) return this.initialCommit(this.defaultBranch, [{ path, content }], message)
    const files = [...this.files(head)].map(([p, f]) => ({ path: p, mode: f.mode, sha: f.sha }))
    const items: TreeInput[] = files
      .filter((f) => f.path !== path)
      .map((f) => ({ path: f.path, mode: f.mode, type: 'blob', sha: f.sha }))
    items.push({ path, mode: '100644', type: 'blob', sha: this.createBlob(content) })
    const tree = this.createTree(items)
    const commit = this.createCommit({ message, tree, parents: [head] })
    this.setRef(this.defaultBranch, commit.sha)
    return commit
  }

  private createTreeFromBytes(files: { path: string; content: Uint8Array }[]): string {
    return this.createTree(
      files.map((f) => ({
        path: f.path,
        mode: '100644',
        type: 'blob',
        sha: this.createBlob(f.content),
      }))
    )
  }

  private setRef(branch: string, sha: string): void {
    const previous = this.refs.get(branch) ?? null
    this.refs.set(branch, sha)
    if (this.pendingLag > 0 && previous && previous !== sha) {
      this.lag = { branch, staleSha: previous, remaining: this.pendingLag }
    } else {
      this.lag = null
    }
  }

  private isAncestor(ancestor: string, descendant: string): boolean {
    const seen = new Set<string>()
    const stack = [descendant]
    while (stack.length) {
      const cur = stack.pop()!
      if (cur === ancestor) return true
      if (seen.has(cur)) continue
      seen.add(cur)
      stack.push(...(this.commits.get(cur)?.parents ?? []))
    }
    return false
  }

  // ------------------------------------------------------------------
  // シード（シナリオの初期状態）
  // ------------------------------------------------------------------

  /**
   * 履歴を一気に作る（アプリを通さない状態の用意。親は直前のコミット）。
   * 各コミットは「ファイル集合全体」を与える（base_tree なしの Push と同じ考え方）。
   */
  seed(commitsFiles: Record<string, string>[], message = 'seed'): string[] {
    const shas: string[] = []
    for (const files of commitsFiles) {
      const tree = this.createTree(
        Object.entries(files).map(([path, content]) => ({
          path,
          mode: '100644',
          type: 'blob',
          content,
        }))
      )
      const head = this.refs.get(this.defaultBranch)
      const commit = this.createCommit({ message, tree, parents: head ? [head] : [] })
      this.setRef(this.defaultBranch, commit.sha)
      shas.push(commit.sha)
    }
    return shas
  }

  // ------------------------------------------------------------------
  // 故障注入
  // ------------------------------------------------------------------

  /** 次の 1 回（n 回）だけ、その操作を指定のステータスで失敗させる（リクエストは反映しない） */
  failNext(op: RemoteOp, status: number, message?: string, times = 1): void {
    this.pushFault(op, { kind: 'fail', status, message }, times)
  }

  /** その操作を常に失敗させる（`clearFaults` まで） */
  failAlways(op: RemoteOp, status: number, message?: string): void {
    this.pushFault(op, { kind: 'fail', status, message }, Infinity)
  }

  /**
   * 次の 1 回、リクエストは反映し、応答は返さない（orphan の再現）。
   * 既定の `hang` は応答が永遠に来ない（Push のタイムアウトを起こす）。`reject` は通信エラー。
   */
  dropResponse(op: RemoteOp, mode: 'hang' | 'reject' = 'hang'): void {
    this.pushFault(op, { kind: 'drop', mode }, 1)
  }

  /** 次の 1 回（常時）、レート制限（403 ＋ remaining 0、GitLab は 429）で失敗させる */
  rateLimit(op: RemoteOp, times = 1): void {
    this.pushFault(op, { kind: 'rateLimit' }, times)
  }

  /**
   * ref の更新後、次の n 回の `getRef` が更新前の値を返す（#316。Push 直後の ref が古い）。
   * 次の ref 更新から有効。0 で解除。
   */
  refReadLag(n: number): void {
    this.pendingLag = n
    if (n === 0) this.lag = null
  }

  /**
   * その操作の呼び出しを、解放されるまで止める（2 端末のインターリーブ用）。
   * 到着した呼び出しは到着順に並び、`releaseNext()` で 1 件ずつ、`releaseAll()` で全部と
   * 以後の分を通す。`arrived(n)` は n 件が止まるまで待つ。
   */
  hold(op: RemoteOp): {
    arrived: (n: number) => Promise<void>
    releaseNext: () => void
    releaseAll: () => void
  } {
    const gate: HeldGate = { op, waiting: [], watchers: [], open: false, captured: 0 }
    this.holds.push(gate)
    return {
      arrived: (n) =>
        gate.waiting.length >= n
          ? Promise.resolve()
          : new Promise<void>((resolve) => gate.watchers.push({ n, resolve })),
      releaseNext: () => gate.waiting.shift()?.(),
      releaseAll: () => {
        gate.open = true
        gate.waiting.splice(0).forEach((r) => r())
        const i = this.holds.indexOf(gate)
        if (i >= 0) this.holds.splice(i, 1)
      },
    }
  }

  /**
   * 次の n 件（既定 1 件）だけ、その操作の応答を解放されるまで止める（#433。応答の詰まり・遅延の注入口）。
   * `hold` と違い、n 件を止めたあとに到着した呼び出しは止めない（詰まった Push のあとの再 Push は通る）。
   * 止めた呼び出しは、リクエストの `signal` が打ち切られると通信エラー（AbortError）で終わる（ワイヤが扱う）。
   * 解放した呼び出しは、その時点のリモートの状態で処理される（遅れて届いた応答）
   */
  stallNext(
    op: RemoteOp,
    n = 1
  ): {
    arrived: (k?: number) => Promise<void>
    releaseNext: () => void
    releaseAll: () => void
  } {
    const gate: HeldGate = { op, waiting: [], watchers: [], open: false, limit: n, captured: 0 }
    this.holds.push(gate)
    return {
      arrived: (k = n) =>
        gate.captured >= k
          ? Promise.resolve()
          : new Promise<void>((resolve) => gate.watchers.push({ n: k, resolve })),
      releaseNext: () => gate.waiting.shift()?.(),
      releaseAll: () => {
        gate.open = true
        gate.waiting.splice(0).forEach((r) => r())
        const i = this.holds.indexOf(gate)
        if (i >= 0) this.holds.splice(i, 1)
      },
    }
  }

  /**
   * その操作が呼ばれるたび、処理の直前に `fn` を同期で呼ぶ（返り値の関数で外す）。
   * `fn` の中で `opLog`（この呼び出しはまだ入っていない）を見て、リモートを動かす（`seed`）か、
   * この呼び出しに故障を注入する（`failNext` など）。比較の途中でリモートが進む場面（T20〜T22）に使う
   */
  onBefore(op: RemoteOp, fn: () => void): () => void {
    const hook = { op, fn }
    this.beforeHooks.push(hook)
    return () => {
      const i = this.beforeHooks.indexOf(hook)
      if (i >= 0) this.beforeHooks.splice(i, 1)
    }
  }

  /**
   * 次の n 回、`base_tree` 付きの `createTree` だけを 422 にする（#426。`base_tree` なしの本文は通す）。
   * 差分の本文が未知の理由で拒否されたとき、送り直しが全エントリに切り替わることの確認に使う
   */
  rejectBaseTree(times = 1): void {
    this.baseTreeRejects = times
  }

  clearFaults(): void {
    this.baseTreeRejects = 0
    this.faults.clear()
    this.holds.splice(0).forEach((h) => {
      h.open = true
      h.waiting.splice(0).forEach((r) => r())
    })
    this.pendingLag = 0
    this.lag = null
  }

  private pushFault(op: RemoteOp, fault: Fault, times: number): void {
    const list = this.faults.get(op) ?? []
    list.push({ fault, remaining: times })
    this.faults.set(op, list)
  }

  /** ワイヤが操作の直前に呼ぶ。呼び出し数を数え、注入された故障と保留の門を返す */
  intercept(op: RemoteOp): InterceptResult {
    for (const h of [...this.beforeHooks]) if (h.op === op) h.fn()
    this.opLog.push(op)
    this.opCounts.set(op, (this.opCounts.get(op) ?? 0) + 1)
    const result: InterceptResult = {}
    const held = this.holds.find(
      (h) => h.op === op && !h.open && (h.limit === undefined || h.captured < h.limit)
    )
    if (held) {
      held.captured++
      // `hold` は止めている件数、`stallNext` は止めた延べ件数で到着を数える
      const count = () => (held.limit === undefined ? held.waiting.length : held.captured)
      result.gate = new Promise<void>((release) => {
        held.waiting.push(release)
        for (const w of held.watchers.filter((x) => count() >= x.n)) w.resolve()
        held.watchers = held.watchers.filter((x) => count() < x.n)
      })
    }
    const list = this.faults.get(op)
    if (list && list.length > 0) {
      const entry = list[0]
      result.fault = entry.fault
      entry.remaining--
      if (entry.remaining <= 0) list.shift()
    }
    return result
  }

  /** ワイヤが `reset` ヘッダを作るのに使う現在時刻（秒） */
  nowSeconds(): number {
    return Math.floor(this.now() / 1000)
  }
}

/** 打ち切られた通信（`fetch` が `signal` の abort で投げるもの） */
export function abortError(): DOMException {
  return new DOMException('The operation was aborted.', 'AbortError')
}

/**
 * ワイヤ用: 止められた呼び出しの門を、`signal` の打ち切りと競わせて待つ（#433）。
 * 打ち切られたら AbortError で終わる（実物の `fetch` と同じ。リクエストは反映しない）
 */
export async function awaitGate(gate: Promise<void>, signal?: AbortSignal | null): Promise<void> {
  if (!signal) return gate
  if (signal.aborted) throw abortError()
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => reject(abortError())
    signal.addEventListener('abort', onAbort, { once: true })
    gate.then(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    })
  })
}

/** ワイヤ用: 応答が永遠に来ない（`drop hang`）。`signal` が打ち切られたら AbortError で終わる */
export function hangUntilAborted(signal?: AbortSignal | null): Promise<Response> {
  return new Promise<Response>((_resolve, reject) => {
    if (!signal) return
    if (signal.aborted) return reject(abortError())
    signal.addEventListener('abort', () => reject(abortError()), { once: true })
  })
}

type FileLeaf = { mode: string; sha: string }
type Dir = { children: Map<string, FileLeaf | Dir> }

/** 中身が空になったディレクトリを消す（git は空の tree を持たない。実 GitHub も消える＝#426 の実測） */
function pruneEmptyDirs(dir: Map<string, FileLeaf | Dir>): void {
  for (const [name, v] of [...dir]) {
    if (!('children' in v)) continue
    pruneEmptyDirs(v.children)
    if (v.children.size === 0) dir.delete(name)
  }
}

/** git の tree の並び順: 名前をバイト順で比べ、ディレクトリは名前の後ろに `/` がある扱い */
function compareGitName(a: string, aIsDir: boolean, b: string, bIsDir: boolean): number {
  const x = a + (aIsDir ? '/' : '')
  const y = b + (bIsDir ? '/' : '')
  return x < y ? -1 : x > y ? 1 : 0
}

function treeSha(entries: Map<string, { mode: string; sha: string; type: string }>): string {
  const names = [...entries.keys()].sort((a, b) =>
    compareGitName(a, entries.get(a)!.type === 'tree', b, entries.get(b)!.type === 'tree')
  )
  const chunks: Uint8Array[] = []
  for (const name of names) {
    const e = entries.get(name)!
    chunks.push(enc.encode(`${e.mode} ${name}\0`))
    chunks.push(Uint8Array.from(Buffer.from(e.sha, 'hex')))
  }
  const total = chunks.reduce((n, c) => n + c.length, 0)
  const body = new Uint8Array(total)
  let off = 0
  for (const c of chunks) {
    body.set(c, off)
    off += c.length
  }
  return sha1(enc.encode(`tree ${total}\0`), body)
}
