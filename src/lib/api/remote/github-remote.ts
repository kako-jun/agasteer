/**
 * GitHub 版の `SyncRemote`（#360 PR 5・#377）
 *
 * 今の同期の「リクエストを組み立てて fetch し、応答を解釈する」手順を、そのまま移したもの。
 * 同じ URL・同じ順・同じヘッダ・同じ本文・同じタイムアウトで通信する（通信ゴールデンで確認）。
 * 変えたのは、応答の読み取り（`object.sha`・`tree.sha`・`truncated`・レート制限ヘッダ）を
 * ここに閉じて、上の層へ正規化した形で返すことだけ。
 * その後の変更: `POST /git/trees` の本文を「全エントリ・`base_tree` なし」から「`base_tree` ＋差分」にした（#426。
 * できる tree は同じ。`commitTree` の説明）。
 *
 * - 空 tree の SHA と、ref 更新の 422 の扱い（#396・#422）は、GitHub の仕様なのでここに残す
 * - E コード・i18n キーは決めない（上の層が段階と失敗の種類から選ぶ）
 */

import type { Settings } from '../../types'
import { getSyncTarget } from '../../sync/sync-target'
import {
  GitHubProvider,
  createHostingProvider,
  type HostingProvider,
  type RequestExtras,
} from '../hosting'
import { parseRateLimitResponse } from '../github/rate-limit'
import { postTreeWithRetry } from '../github/create-tree'
import { planTreeDiff } from '../github/tree-diff'
import { getSyncBranch } from '../github/sync-target'
import { decodeBase64ToBytes, decodeBase64ToString } from '../github/encoding'
import { GithubMedia } from './github-media'
import type {
  BlobBatch,
  BlobBatchRequest,
  CheckConnectionResult,
  CommitInfoResult,
  CommitTreePlan,
  CommitTreeResult,
  HeadResult,
  InitEmptyRepoResult,
  ReadBlobResult,
  ReadFileResult,
  ReadTreeOptions,
  ReadTreeResult,
  RemoteFailure,
  RemoteRequestOptions,
  RemoteTreeEntry,
  RepoInfoResult,
  SyncRemote,
  VerifyHeadResult,
} from './types'

// ファイルが 1 つも無い tree の SHA（git で固定）。全ファイルを削除した HEAD が指す
export const EMPTY_TREE_SHA = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'

const COMMITTER = { name: 'agasteer', email: 'agasteer@users.noreply.github.com' }

/** 成功でない応答を、正規化した失敗にする。レート制限と判定できたときだけ情報を付ける */
function httpFailure(res: Response): RemoteFailure {
  const rateLimitInfo = parseRateLimitResponse(res)
  return rateLimitInfo.isRateLimited
    ? { kind: 'http', httpStatus: res.status, rateLimitInfo }
    : { kind: 'http', httpStatus: res.status }
}

/**
 * GitHub Contents API を呼ぶヘルパー関数（キャッシュバスター付き）
 */
export async function fetchGitHubContents(
  path: string,
  repoName: string,
  token: string,
  options?: { raw?: boolean; ref?: string }
) {
  // ref にコミット SHA を渡すと、そのコミットの本文を読む（ブランチ先頭が進んでも混ざらない）
  // RawモードはBase64デコードを省きレスポンスサイズを抑える
  const req = new GitHubProvider(token).getContents(repoName, path, {
    cacheBust: true,
    raw: options?.raw,
    ref: options?.ref,
  })
  return fetch(req.url, req.init)
}

export class GithubRemote implements SyncRemote {
  readonly id = 'github' as const
  private readonly provider: HostingProvider
  /**
   * `initEmptyRepo` が作った初期コミットの tree SHA（コミット SHA → tree SHA）。
   * 続く Push の `readTree` が、コミットを読み直さずに tree を読む（従来の通信の順序のまま）
   */
  private readonly initTreeShas = new Map<string, string>()
  /**
   * Push の `readTree` で読んだ tree（コミット SHA → その tree の SHA と、同じ読み取りで得た全エントリ）。
   * 続く `commitTree` が、そのコミットを親にするときの `base_tree` と、差分の基準に使う（#426）。
   * SHA と一覧を同じ読み取りから一緒に持つので、`base_tree` と食い違う一覧で差分を作れない
   * （呼び出し側の `plan.baseEntries` は使わない）。無ければ従来の全エントリで送る
   */
  private readonly pushBaseTrees = new Map<
    string,
    { treeSha: string; entries: RemoteTreeEntry[] }
  >()
  /** メディアの操作（#383。同じリクエストの組み立てを使う。手順は `github-media.ts`） */
  readonly media: GithubMedia

  constructor(private readonly settings: Pick<Settings, 'repoName' | 'token'>) {
    this.provider = createHostingProvider(settings)
    this.media = new GithubMedia(this.provider, () => this.repo)
  }

  /**
   * 呼び出し側の指定を、リクエストの組み立てへの追加指定にする。
   * `duringPush` の読み取りは、Push が従来 GET にも Content-Type: application/json を付けていた
   * 共有ヘッダを使うので、同じヘッダにする（通信を変えない）。リクエストの形はここで決める
   */
  private ext(options?: RemoteRequestOptions): RequestExtras | undefined {
    if (!options) return undefined
    const { duringPush, ...rest } = options
    return duringPush ? { ...rest, contentType: true } : rest
  }

  /** API に渡す `owner/repo`。保存値が URL でも `owner/repo` に直す（#378） */
  private get repo(): string {
    return getSyncTarget(this.settings).repoName
  }

  async getRepoInfo(options?: RemoteRequestOptions): Promise<RepoInfoResult> {
    const req = this.provider.getRepo(this.repo, this.ext(options))
    const res = await fetch(req.url, req.init)
    if (!res.ok) return { kind: 'failed', failure: httpFailure(res) }
    const data = await res.json()
    return { kind: 'ok', branch: getSyncBranch(data.default_branch) }
  }

  async getHead(branch: string, options?: RemoteRequestOptions): Promise<HeadResult> {
    // cache: 'no-store' は呼び出し側が必ず渡す。キャッシュされた ref 値で動くと stale 検出や push が狂う
    const req = this.provider.getRef(this.repo, branch, this.ext(options))
    const res = await fetch(req.url, req.init)
    // 404: ブランチが無い / 409: Git Repository is empty（GitHub APIの仕様）→ 空リポジトリ。
    // 403・429 はここに来ないので、レート制限の判定と順序を入れ替えても結果は同じ
    if (res.status === 404 || res.status === 409) return { kind: 'empty' }
    if (!res.ok) return { kind: 'failed', failure: httpFailure(res) }
    const data = await res.json()
    const commitSha: unknown = data?.object?.sha
    if (typeof commitSha !== 'string' || !commitSha) {
      return { kind: 'failed', failure: { kind: 'malformed' } }
    }
    return { kind: 'ok', commitSha }
  }

  async readTree(commitSha: string, options: ReadTreeOptions): Promise<ReadTreeResult> {
    // GitHub は目的ごとに手順が違う（通信の順序を変えないため）。
    // pull: コミット SHA で tree を直接読む。push: コミット → tree（空 tree は読まない）。compare: コミット → tree（空 tree も読む）
    const { purpose, ...extras } = options
    if (purpose === 'pull') return this.readTreeDirect(commitSha, extras)
    if (purpose !== 'push') return this.readTreeViaCommit(commitSha, extras, 'read')
    // Push: 読んだ tree の SHA と一覧を、続く commitTree の base_tree のために覚える（#426。通信は変えない）
    return this.readTreeViaCommit(
      commitSha,
      extras,
      'skip',
      this.initTreeShas.get(commitSha),
      (treeSha, entries) => this.pushBaseTrees.set(commitSha, { treeSha, entries })
    )
  }

  /** コミット SHA で tree を直接読む（Pull）。404/409 のときだけ、コミットの tree が空 tree か確かめる */
  private async readTreeDirect(
    commitSha: string,
    extras: RemoteRequestOptions
  ): Promise<ReadTreeResult> {
    const treeReq = this.provider.getTree(
      this.repo,
      commitSha,
      { recursive: true },
      this.ext(extras)
    )
    const treeRes = await fetch(treeReq.url, treeReq.init)
    const treeRate = parseRateLimitResponse(treeRes)
    if (treeRate.isRateLimited) {
      return { kind: 'failed', stage: 'tree', failure: httpFailure(treeRes) }
    }

    if (treeRes.status === 404 || treeRes.status === 409) {
      // 空 tree は取得すると 404 になり得る。そのコミットの tree が空 tree のときだけ空の成功にする
      const commitReq = this.provider.getCommit(this.repo, commitSha, this.ext(extras))
      const commitRes = await fetch(commitReq.url, commitReq.init)
      if (!commitRes.ok) {
        return { kind: 'failed', stage: 'commit', failure: httpFailure(commitRes) }
      }
      const commitData = await commitRes.json()
      if (commitData?.tree?.sha === EMPTY_TREE_SHA) return { kind: 'empty' }
      return {
        kind: 'failed',
        stage: 'tree',
        failure: { kind: 'treeMissing', httpStatus: treeRes.status },
      }
    }
    return this.parseTree(treeRes)
  }

  /** コミットを読んで tree SHA を得てから tree を読む（Push・競合比較） */
  private async readTreeViaCommit(
    commitSha: string,
    extras: RemoteRequestOptions,
    emptyTree: 'skip' | 'read',
    knownTreeSha?: string,
    onTreeRead?: (treeSha: string, entries: RemoteTreeEntry[]) => void
  ): Promise<ReadTreeResult> {
    let treeSha = knownTreeSha
    if (!treeSha) {
      const commitReq = this.provider.getCommit(this.repo, commitSha, this.ext(extras))
      const commitRes = await fetch(commitReq.url, commitReq.init)
      if (!commitRes.ok) {
        return { kind: 'failed', stage: 'commit', failure: httpFailure(commitRes) }
      }
      const commitData = await commitRes.json()
      treeSha = commitData?.tree?.sha
      if (!treeSha) {
        return {
          kind: 'failed',
          stage: 'commit',
          failure: { kind: 'malformed', httpStatus: commitRes.status },
        }
      }
    }
    // 空 tree の取得は 404 になり得る。保持するファイルは無いので、取得せず続行する（#326）
    if (emptyTree === 'skip' && treeSha === EMPTY_TREE_SHA) return { kind: 'empty' }

    const treeReq = this.provider.getTree(this.repo, treeSha, { recursive: true }, this.ext(extras))
    const treeRes = await fetch(treeReq.url, treeReq.init)
    const result = await this.parseTree(treeRes)
    if (result.kind === 'ready' && result.entries) onTreeRead?.(treeSha, result.entries)
    return result
  }

  private async parseTree(treeRes: Response): Promise<ReadTreeResult> {
    if (!treeRes.ok) {
      return { kind: 'failed', stage: 'tree', failure: httpFailure(treeRes) }
    }
    const treeData = await treeRes.json()
    if (treeData.truncated) {
      return { kind: 'failed', stage: 'tree', failure: { kind: 'truncated' } }
    }
    const entries: RemoteTreeEntry[] | null = Array.isArray(treeData.tree) ? treeData.tree : null
    return { kind: 'ready', entries, httpStatus: treeRes.status }
  }

  async readBlob(blobSha: string, options?: RemoteRequestOptions): Promise<ReadBlobResult> {
    const req = this.provider.getBlob(this.repo, blobSha, this.ext(options))
    const res = await fetch(req.url, req.init)
    if (!res.ok) return { kind: 'failed', failure: httpFailure(res) }
    try {
      // 元のバイト列を保つ（文字列に直すと BOM の除去や不正な UTF-8 の置換で内容が変わる）
      const data = await res.json()
      return { kind: 'ok', bytes: decodeBase64ToBytes(data.content) }
    } catch (e) {
      console.warn('GithubRemote.readBlob: response body is unreadable:', e)
      return { kind: 'failed', failure: { kind: 'malformed', httpStatus: res.status } }
    }
  }

  async readFileAtCommit(
    commitSha: string,
    file: { path: string; sha: string },
    options?: RemoteRequestOptions
  ): Promise<ReadFileResult> {
    const req = this.provider.getContents(this.repo, file.path, {
      ...this.ext(options),
      cacheBust: true,
      raw: true,
      ref: commitSha,
    })
    const res = await fetch(req.url, req.init)
    if (!res.ok) return { kind: 'failed', failure: httpFailure(res) }
    return { kind: 'ok', text: await res.text() }
  }

  /**
   * まとめ取りは無い（#382）。通信せずに、今の 1 件ずつの読み取り（`readFileAtCommit`・`readBlob`）を
   * 同じ引数で呼ぶ窓口を返す。待ちも入れない（GitHub の通信と時間は変えない。`request.waitOnRateLimit` は見ない）
   */
  async openBlobBatch(
    request: BlobBatchRequest,
    options?: RemoteRequestOptions
  ): Promise<BlobBatch> {
    return {
      readText: (file) => this.readFileAtCommit(request.commitSha, file, options),
      readBytes: (file) => this.readBlob(file.sha, options),
    }
  }

  async readFileAtHead(path: string): Promise<ReadFileResult> {
    const res = await fetchGitHubContents(path, this.repo, this.settings.token)
    if (!res.ok) return { kind: 'failed', failure: httpFailure(res) }
    const data = await res.json()
    if (!data.content) {
      return { kind: 'failed', failure: { kind: 'malformed', httpStatus: res.status } }
    }
    return { kind: 'ok', text: decodeBase64ToString(data.content) }
  }

  async getCommitInfo(
    commitSha: string,
    options?: RemoteRequestOptions
  ): Promise<CommitInfoResult> {
    const req = this.provider.getCommit(this.repo, commitSha, this.ext(options))
    const res = await fetch(req.url, req.init)
    if (!res.ok) return { kind: 'failed', failure: httpFailure(res) }
    const commit = await res.json()
    return {
      kind: 'ok',
      parentSha: typeof commit?.parents?.[0]?.sha === 'string' ? commit.parents[0].sha : null,
      committedAt: commit?.committer?.date,
    }
  }

  async initEmptyRepo(): Promise<InitEmptyRepoResult> {
    // Git Data API（Blob/Tree/Commit）は空リポジトリでは動作しないため、Contents API で最初のファイルを作る
    const req = this.provider.putContents(
      this.repo,
      '.gitkeep',
      JSON.stringify({
        message: 'Initialize repository',
        content: '', // 空ファイル（Base64）
      })
    )
    const res = await fetch(req.url, req.init)
    if (!res.ok) return { kind: 'failed', failure: httpFailure(res) }
    const data = await res.json()
    this.initTreeShas.set(data.commit.sha, data.commit.tree.sha)
    return { kind: 'ok', commitSha: data.commit.sha }
  }

  async commitTree(plan: CommitTreePlan): Promise<CommitTreeResult> {
    const { branch, baseCommitSha, entries, startedAt, onStage } = plan

    // 新しい tree を作る。`entries` はできあがる tree の全エントリ（目標）。
    // このインスタンスの Push の readTree で親コミットの tree を読めていれば、その同じ読み取りの tree SHA を `base_tree` に、
    // 同じ読み取りの一覧を基準にして、差分（変わった・増えた項目と、消すパスの `sha: null`）で送る。
    // 結果の tree は、目標を `base_tree` なしで送った場合と同じ（#426。差分の作り方と、全エントリに戻る条件は tree-diff.ts）。
    // 422 は 1 回だけ送り直す（#326）。差分の本文が 422 なら、送り直しは全エントリの本文にする
    // （未知の理由で差分が拒否されても、旧方式と同じ結果にする。#426）
    onStage?.('upload')
    const base = baseCommitSha ? this.pushBaseTrees.get(baseCommitSha) : undefined
    const diff = base ? planTreeDiff(base.entries, entries) : null
    const fullBody = JSON.stringify({ tree: entries })
    const treeRes =
      base && diff?.kind === 'diff'
        ? await postTreeWithRetry(
            this.provider.createTree(
              this.repo,
              JSON.stringify({ base_tree: base.treeSha, tree: diff.items })
            ),
            startedAt,
            this.provider.createTree(this.repo, fullBody)
          )
        : await postTreeWithRetry(this.provider.createTree(this.repo, fullBody), startedAt)
    if (!treeRes.ok) {
      return { kind: 'failed', stage: 'tree', failure: httpFailure(treeRes) }
    }
    const treeData = await treeRes.json()
    const newTreeSha = treeData.sha

    // 新しいコミットを作る。空リポジトリの場合は parents を空配列にする（初回コミット）
    onStage?.('commit')
    const commitReq = this.provider.createCommit(
      this.repo,
      JSON.stringify({
        message: 'Agasteer pushed notes',
        tree: newTreeSha,
        parents: baseCommitSha ? [baseCommitSha] : [],
        committer: COMMITTER,
        author: COMMITTER,
      })
    )
    const commitRes = await fetch(commitReq.url, commitReq.init)
    if (!commitRes.ok) {
      return { kind: 'failed', stage: 'commit', failure: httpFailure(commitRes) }
    }
    const commitData = await commitRes.json()
    const newCommitSha: string = commitData.sha

    // ブランチのリファレンスを更新（fast-forward のみ。#387）
    // force を使わない: 読んでから送るまでの間に他の端末が先に着地していたら 422 で拒否され、
    // 先着の編集を黙って消さずに済む（呼び出し側が取得し直して再マージする）。
    // Push は毎回 ref の現在の先端を親にするので、通常は fast-forward になる。
    // Contents API で初期化した場合もブランチは既に存在するので PATCH で更新
    onStage?.('finalize')
    const refReq = this.provider.updateRef(this.repo, branch, JSON.stringify({ sha: newCommitSha }))
    const refRes = await fetch(refReq.url, refReq.init)
    if (!refRes.ok) {
      const failure = httpFailure(refRes)
      // #387/#422: ref 更新の 422 は、本文の文言で見分けず、すべて「同時 Push で負けた」候補とする。
      // 同時に 2 本が届くと本文は `Reference cannot be updated` になり、`Update is not a fast forward` とは
      // 別の文言で返るため（実機で 6 回中 5 回）、文言の判別では取りこぼす。
      // 競合でなかった 422 の歯止めは呼び出し側の再試行の上限（MERGE_MAX_AUTO_ATTEMPTS。超えたら一般エラー）。
      // 先端の取得し直しをここでは挟まない: ref の読みが遅れる間（#316）は、取得し直しても先端が動いていないように
      // 見えるので、そこで打ち切ると、遅れが解ける再試行での回復（T33）が失われる
      if (refRes.status === 422) {
        return { kind: 'failed', stage: 'ref', failure, raced: true }
      }
      return { kind: 'failed', stage: 'ref', failure }
    }
    return { kind: 'ok', commitSha: newCommitSha, parentSha: baseCommitSha }
  }

  async verifyHead(branch: string): Promise<VerifyHeadResult> {
    const req = this.provider.getRef(this.repo, branch, { cache: 'no-store' })
    const res = await fetch(req.url, req.init)
    if (!res.ok) return { httpStatus: res.status, refSha: null }
    const data = await res.json()
    const refSha = typeof data?.object?.sha === 'string' ? data.object.sha : null
    return { httpStatus: res.status, refSha }
  }

  async checkConnection(options?: RemoteRequestOptions): Promise<CheckConnectionResult> {
    // 認証確認
    const userReq = this.provider.getUser(this.ext(options))
    const userRes = await fetch(userReq.url, userReq.init)
    if (!userRes.ok) return { kind: 'failed', stage: 'user', failure: httpFailure(userRes) }

    // リポジトリ参照確認
    const repoReq = this.provider.getRepo(this.repo, this.ext(options))
    const repoRes = await fetch(repoReq.url, repoReq.init)
    if (!repoRes.ok) return { kind: 'failed', stage: 'repo', failure: httpFailure(repoRes) }
    return { kind: 'ok' }
  }

  // ---- 旧実装（単一ファイル保存）のための GitHub 専用の操作。SyncRemote には含めない ----

  /** 既存ファイルの SHA。存在しない・失敗のときは null */
  async getFileSha(path: string): Promise<string | null> {
    try {
      const response = await fetchGitHubContents(path, this.repo, this.settings.token)
      if (response.ok) {
        const data = await response.json()
        return data.sha
      }
      return null // ファイルが存在しない
    } catch (error) {
      console.error('SHA fetch error:', error)
      return null
    }
  }

  /** Contents API でファイルを作成・更新する。成功したか（例外は失敗として扱う） */
  async putFile(path: string, body: string): Promise<boolean> {
    const req = this.provider.putContents(this.repo, path, body)
    try {
      const response = await fetch(req.url, req.init)
      return response.ok
    } catch {
      return false
    }
  }
}
