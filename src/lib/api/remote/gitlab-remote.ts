/**
 * GitLab 版の `SyncRemote`（#360）。読み取り系は PR 8（#380）、Push（`commitTree`・`initEmptyRepo`）は PR 9（#381）
 *
 * 設計書 docs/development/gitlab-design.md §1.2〜§1.6・§1.8、実測は gitlab-probe-results.md。
 * GitLab は tree SHA を持たず、ツリーを `ref=<コミット SHA>` で直接読む（commit → tree の 2 段が要らない）。
 *
 * - 空の判定: リポジトリの空は `GET /projects/:id` の `empty_repo` だけで決める。ブランチの 404 だけでは空にしない
 *   （誤判定で手元が消えるのを防ぐ。§1.4）。ツリーの空は「`path` なしのルートが 200 で 0 件」のときだけ（C3）
 * - リクエスト・失敗の正規化（429 のレート制限・403 の権限不足）は `gitlab-http.ts`
 * - Push: H0 の tree と目標の tree の差分を actions にし、送る前に検算する（`gitlab-actions.ts`）。metadata.json の
 *   update・delete にだけ H0 での `last_commit_id` を付け、送る直前に先端を読み直し、H0 のままのときだけ
 *   `POST /repository/commits` を 1 回送る（`force`・`start_sha`・作者なし。再送しない。段階ごとの部品は `gitlab-commit.ts`）。
 *   空リポジトリは初期コミットを作らず（`deferred`）、最初のコミットが全部を作る
 * - 本文のまとめ取り（アーカイブ）と 429 の 1 回の待ちは PR 10（#382）。`openBlobBatch` だけが使う（`gitlab-bulk.ts`）。
 *   待つのは Pull だけで、競合比較のスナップショットは待たない（`waitOnRateLimit: false`）
 * - E コード・i18n キーは決めない（上の層が段階と失敗の種類から選ぶ）
 */

import type { Settings } from '../../types'
import { getSyncTarget } from '../../sync/sync-target'
import { getSyncBranch } from '../github/sync-target'
import { attachLastCommitId, prepareActions, rereadResult, sendCommit } from './gitlab-commit'
import {
  gitlabFailure,
  gitlabGet,
  gitlabProjectUrl,
  isGitLabApiUrl,
  nextLink,
  type GitLabClient,
} from './gitlab-http'
import { RateLimitRetry, defaultSleep, openGitLabBlobBatch, type Sleep } from './gitlab-bulk'
import {
  deleteCachedProject,
  getCachedDefaultBranch,
  projectCacheKey,
  setCachedDefaultBranch,
} from './gitlab-project-cache'
import { GitLabMedia } from './gitlab-media'
import { readGitLabTokenExpiry } from './gitlab-token-expiry'
import type { MediaRemote } from './media-types'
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

/** ツリーの 1 ページの件数（設計書 §1.5） */
const TREE_PER_PAGE = 100
/** ページ数の上限（10 万エントリ。超えたら truncated と同じ扱い。§1.5） */
export const TREE_MAX_PAGES = 1000

interface ProjectInfo {
  defaultBranch: string | null
  isEmpty: boolean
}

type ProjectResult = { kind: 'ok'; info: ProjectInfo } | { kind: 'failed'; failure: RemoteFailure }

/** GitLab の設定（プロジェクトのパス・トークン）が空のまま窓口を作ろうとした（通信はしていない） */
export class GitLabSettingsError extends Error {
  constructor(message: string) {
    super(`GitLab settings are incomplete: ${message}`)
    this.name = 'GitLabSettingsError'
  }
}

export class GitLabRemote implements SyncRemote {
  readonly id = 'gitlab' as const
  /** この操作の間は同じプロジェクト情報を使う（Push も Pull も最初にこの応答を読むので、リクエストを増やさない） */
  private project: ProjectInfo | null = null
  /** 本文の取得の 429 の待ち（この窓口＝1 回の Pull・1 つのスナップショットにつき 1 回まで。#382） */
  private readonly bodyRetry: RateLimitRetry
  private readonly now: () => number
  /**
   * 入口をまたぐキャッシュ（`getRepoInfo` が通信せずに返したデフォルトブランチ名）を使ったか。
   * 使ったときだけ、ブランチ 404 でデフォルトブランチ名の変更を疑い、読み直した新しい名前で 1 回だけ試し直す（#423）
   */
  private usedProjectCache = false
  /** 試し直しで成功した「古い名前 → 新しい名前」。同じ窓口の以降の操作（Push の commitTree など）は新しい名前を使う */
  private readonly branchAlias = new Map<string, string>()
  /** メディアの操作（#383。同じプロジェクトの namespace の `{project}-media`。手順は `gitlab-media.ts`） */
  readonly media: MediaRemote

  /**
   * プロジェクトのパスかトークンが空なら作らない（例外。#384）。空のまま作ると、プロジェクトの一覧の URL
   * （`/projects/`）を空の `PRIVATE-TOKEN` で叩いてしまう。同期の経路では、窓口を作る前に設定の検査
   * （`validateSyncSettings`。`validateGitHubSettings` もこれを呼ぶ）が空の設定を止めるので、実際には投げない。
   * もし投げると、Push・Pull・アーカイブのまとめ取り・スナップショットは検査のあと try の外で窓口を作るので、
   * 例外はそのまま呼び出し元へ上がる。try の中で作るもの（先端の SHA の取得・接続テストなど）では、通信の例外と同じ扱いになる
   */
  constructor(
    private readonly settings: { projectPath: string; token: string },
    deps: { sleep?: Sleep; now?: () => number } = {}
  ) {
    if (!settings.projectPath) throw new GitLabSettingsError('project path is empty')
    if (!settings.token) throw new GitLabSettingsError('token is empty')
    this.now = deps.now ?? Date.now
    this.bodyRetry = new RateLimitRetry(deps.sleep ?? defaultSleep)
    this.media = new GitLabMedia(settings.projectPath, settings.token)
  }

  private get projectUrl(): string {
    return gitlabProjectUrl(this.settings.projectPath)
  }

  private get client(): GitLabClient {
    return { projectUrl: this.projectUrl, token: this.settings.token }
  }

  private get(url: string, options?: RemoteRequestOptions): Promise<Response> {
    return gitlabGet(this.client, url, options)
  }

  private get cacheKey(): string {
    return projectCacheKey(this.settings.projectPath, this.settings.token)
  }

  private async loadProject(options?: RemoteRequestOptions): Promise<ProjectResult> {
    const res = await this.get(this.projectUrl, options)
    if (!res.ok) return { kind: 'failed', failure: await gitlabFailure(res) }
    let data: unknown
    try {
      data = await res.json()
    } catch {
      return { kind: 'failed', failure: { kind: 'malformed', httpStatus: res.status } }
    }
    const d = data as { default_branch?: unknown; empty_repo?: unknown } | null
    const info: ProjectInfo = {
      defaultBranch: typeof d?.default_branch === 'string' ? d.default_branch : null,
      isEmpty: d?.empty_repo === true,
    }
    this.project = info
    // 読み直した結果でキャッシュを更新する（接続テストの成功も、新しい確かな値なので更新してよい）。空は覚えない
    if (info.isEmpty) deleteCachedProject(this.cacheKey)
    else setCachedDefaultBranch(this.cacheKey, info.defaultBranch, this.now())
    return { kind: 'ok', info }
  }

  async getRepoInfo(options?: RemoteRequestOptions): Promise<RepoInfoResult> {
    // 期限内のキャッシュ（空でないと確かめ済み）があれば通信しない。古ければ getHead の 404 で読み直す
    const cached = getCachedDefaultBranch(this.cacheKey, this.now())
    if (cached !== undefined) {
      this.usedProjectCache = true
      return { kind: 'ok', branch: getSyncBranch(cached), isEmpty: false }
    }
    const result = await this.loadProject(options)
    if (result.kind === 'failed') return result
    return {
      kind: 'ok',
      branch: getSyncBranch(result.info.defaultBranch),
      isEmpty: result.info.isEmpty,
    }
  }

  private resolveBranch(branch: string): string {
    return this.branchAlias.get(branch) ?? branch
  }

  /** ブランチの先端を 1 回読む。404 は呼び出し側が判定する（'not_found'） */
  private async readHead(
    branch: string,
    options?: RemoteRequestOptions
  ): Promise<HeadResult | 'not_found'> {
    const res = await this.get(
      `${this.projectUrl}/repository/branches/${encodeURIComponent(branch)}`,
      options
    )
    if (res.status === 404) return 'not_found'
    if (!res.ok) return { kind: 'failed', failure: await gitlabFailure(res) }
    const commitSha = await commitIdOf(res)
    if (!commitSha)
      return { kind: 'failed', failure: { kind: 'malformed', httpStatus: res.status } }
    return { kind: 'ok', commitSha }
  }

  async getHead(requested: string, options?: RemoteRequestOptions): Promise<HeadResult> {
    const branch = this.resolveBranch(requested)
    const first = await this.readHead(branch, options)
    if (first !== 'not_found') return first
    // キャッシュした default_branch が古いかもしれない（名前の変更・空に見えた）。破棄して読み直す
    deleteCachedProject(this.cacheKey)
    // 空かどうかは `empty_repo` だけで決める。`empty_repo: false` のブランチ 404 は失敗（E-1005）。
    // 手元のキャッシュが「空」のときは信用しない（他端末の最初の Push で、もう空でないかもしれない。
    // 中身があるのに空と誤判定すると手元が消える。§1.4）。読み直して判定する。
    // 「空でない」のキャッシュは、リポジトリが空に戻ることは無いので、そのまま使って再読込を避ける
    const project =
      this.project && !this.project.isEmpty
        ? ({ kind: 'ok', info: this.project } as const)
        : await this.loadProject(options)
    if (project.kind === 'failed') return project
    if (project.info.isEmpty) return { kind: 'empty' }
    // キャッシュした名前で 404 になり、読み直したら別のデフォルトブランチだった（名前の変更）: 新しい名前で
    // 1 回だけ試し直す（連続 404 で通信を増やさないよう、試し直しの 404 は失敗のまま。以前はキャッシュが無く
    // 毎回読み直していたので、名前変更の回も成功していた。キャッシュを使っていない窓口は二重に試さない）
    const renamed = getSyncBranch(project.info.defaultBranch)
    if (this.usedProjectCache && renamed !== branch) {
      this.usedProjectCache = false
      const retried = await this.readHead(renamed, options)
      if (retried === 'not_found') {
        deleteCachedProject(this.cacheKey)
        return { kind: 'failed', failure: { kind: 'http', httpStatus: 404 } }
      }
      if (retried.kind === 'ok') this.branchAlias.set(requested, renamed)
      return retried
    }
    return { kind: 'failed', failure: { kind: 'http', httpStatus: 404 } }
  }

  async readTree(commitSha: string, options: ReadTreeOptions): Promise<ReadTreeResult> {
    // GitLab は目的ごとの手順の違いが無い（purpose は使わない）
    const { purpose: _purpose, ...extras } = options
    const entries: RemoteTreeEntry[] = []
    // 必ず per_page=100・keyset・recursive・コミット SHA 固定で、`Link` の rel="next" が無くなるまで追う（§1.5）。
    // ブランチ名でなく SHA を指定するので、読んでいる途中に他端末が Push してもページ間で中身がずれない
    let url: string | null =
      `${this.projectUrl}/repository/tree?ref=${encodeURIComponent(commitSha)}` +
      `&recursive=true&per_page=${TREE_PER_PAGE}&pagination=keyset`
    let httpStatus = 200
    for (let page = 0; url; page++) {
      if (page >= TREE_MAX_PAGES) {
        return { kind: 'failed', stage: 'tree', failure: { kind: 'truncated' } }
      }
      const res: Response = await this.get(url, extras)
      if (!res.ok) return { kind: 'failed', stage: 'tree', failure: await gitlabFailure(res) }
      httpStatus = res.status
      let items: unknown
      try {
        items = await res.json()
      } catch {
        return {
          kind: 'failed',
          stage: 'tree',
          failure: { kind: 'malformed', httpStatus: res.status },
        }
      }
      if (!Array.isArray(items)) {
        return {
          kind: 'failed',
          stage: 'tree',
          failure: { kind: 'malformed', httpStatus: res.status },
        }
      }
      for (const item of items) {
        const e = item as { id?: unknown; path?: unknown; type?: unknown; mode?: unknown }
        if (typeof e.id !== 'string' || typeof e.path !== 'string' || typeof e.type !== 'string') {
          return {
            kind: 'failed',
            stage: 'tree',
            failure: { kind: 'malformed', httpStatus: res.status },
          }
        }
        entries.push({
          path: e.path,
          mode: typeof e.mode === 'string' ? e.mode : '',
          type: e.type,
          sha: e.id,
        })
      }
      url = nextLink(res)
      // 次ページの URL は、PRIVATE-TOKEN を付けて送るので、GitLab の API の外を指すものは追わない（トークンを別ホストへ送らない）
      if (url !== null && !isGitLabApiUrl(url)) {
        return {
          kind: 'failed',
          stage: 'tree',
          failure: { kind: 'malformed', httpStatus: res.status },
        }
      }
    }
    // ルート（path なし）が 200 で 0 件のときだけ空（全ファイルを削除したコミット。C3）。404 は空と推論せず失敗
    if (entries.length === 0) return { kind: 'empty' }
    return { kind: 'ready', entries, httpStatus }
  }

  async readBlob(blobSha: string, options?: RemoteRequestOptions): Promise<ReadBlobResult> {
    // `/raw` のみ（JSON 版は UTF-8 に変換され SHA 照合が壊れる。パリティ表 行 18）
    const res = await this.get(
      `${this.projectUrl}/repository/blobs/${encodeURIComponent(blobSha)}/raw`,
      options
    )
    if (!res.ok) return { kind: 'failed', failure: await gitlabFailure(res) }
    try {
      return { kind: 'ok', bytes: new Uint8Array(await res.arrayBuffer()) }
    } catch (e) {
      console.warn('GitLabRemote.readBlob: response body is unreadable:', e)
      return { kind: 'failed', failure: { kind: 'malformed', httpStatus: res.status } }
    }
  }

  async readFileAtCommit(
    _commitSha: string,
    file: { path: string; sha: string },
    options?: RemoteRequestOptions
  ): Promise<ReadFileResult> {
    // tree の blob SHA で読む（コミットは固定済み。パスで読むより 1 件ずつ確実）
    const blob = await this.readBlob(file.sha, options)
    if (blob.kind === 'failed') return blob
    return { kind: 'ok', text: new TextDecoder().decode(blob.bytes) }
  }

  /**
   * 本文をまとめて読む窓口（#382・§1.6）。取る本文が多ければまとめ取り（アーカイブ）を 1 回読み、
   * 残りは 1 件ずつ raw blob を読む。1 件ずつの取得の 429 は、この窓口の中で 1 回だけ 60 秒待って取り直す
   * （`request.waitOnRateLimit: false` のスナップショットは待たない）
   */
  openBlobBatch(request: BlobBatchRequest, options?: RemoteRequestOptions): Promise<BlobBatch> {
    return openGitLabBlobBatch({
      client: this.client,
      request,
      options,
      retry: this.bodyRetry,
      readOne: (sha) => this.readBlob(sha, options),
    })
  }

  async readFileAtHead(path: string): Promise<ReadFileResult> {
    // キャッシュは使わず読み直す（古い名前の 404 を「ファイル無し（空）」と誤解釈しないため。呼び出しは Push 回数の
    // 表示用で頻度が低い）。読み直した値でキャッシュは更新される（#423）
    const project = await this.loadProject({ cache: 'no-store' })
    if (project.kind === 'failed') return project
    const branch = getSyncBranch(project.info.defaultBranch)
    const res = await this.get(
      `${this.projectUrl}/repository/files/${encodeURIComponent(path)}/raw?ref=${encodeURIComponent(branch)}`,
      { cache: 'no-store' }
    )
    if (!res.ok) return { kind: 'failed', failure: await gitlabFailure(res) }
    return { kind: 'ok', text: await res.text() }
  }

  async getCommitInfo(
    commitSha: string,
    options?: RemoteRequestOptions
  ): Promise<CommitInfoResult> {
    const res = await this.get(
      `${this.projectUrl}/repository/commits/${encodeURIComponent(commitSha)}`,
      options
    )
    if (!res.ok) return { kind: 'failed', failure: await gitlabFailure(res) }
    let commit: { parent_ids?: unknown; committed_date?: unknown } | null
    try {
      commit = await res.json()
    } catch {
      return { kind: 'failed', failure: { kind: 'malformed', httpStatus: res.status } }
    }
    const parents = commit?.parent_ids
    return {
      kind: 'ok',
      parentSha: Array.isArray(parents) && typeof parents[0] === 'string' ? parents[0] : null,
      committedAt: typeof commit?.committed_date === 'string' ? commit.committed_date : undefined,
    }
  }

  async initEmptyRepo(): Promise<InitEmptyRepoResult> {
    // 初期コミットは作らない。最初の `commitTree` が、ルートの `.gitkeep` を含めた全ファイルを 1 コミットで作る（§1.4・C2）
    return { kind: 'deferred' }
  }

  /**
   * Push の本体（設計書 §1.2）。送る前の検査（差分と検算）→ 照合値（metadata.json の `last_commit_id` を
   * 不変の `ref=H0` で読む）→ 先端の読み直し → 送信、の順。照合値を読み直しより前に取るので、読み直しから
   * 送信までの窓は 1 往復分だけになる。H0 のままのときだけ Commits API を 1 回送る（再送しない。E-3）
   */
  async commitTree(plan: CommitTreePlan): Promise<CommitTreeResult> {
    const { branch, baseCommitSha, onStage } = plan
    onStage?.('upload')
    const prepared = await prepareActions(plan)
    if (prepared.kind === 'stop') return prepared.result
    const guarded = await attachLastCommitId(this.client, prepared.value, baseCommitSha)
    if (guarded.kind === 'stop') return guarded.result
    const reread = rereadResult(await this.getHead(branch, { cache: 'no-store' }), baseCommitSha)
    if (reread) return reread
    const result = await sendCommit(
      this.client,
      this.resolveBranch(branch),
      guarded.value,
      baseCommitSha
    )
    if (result.kind === 'ok') {
      onStage?.('commit')
      onStage?.('finalize')
    }
    return result
  }

  async verifyHead(branch: string): Promise<VerifyHeadResult> {
    const res = await this.get(
      `${this.projectUrl}/repository/branches/${encodeURIComponent(this.resolveBranch(branch))}`,
      { cache: 'no-store' }
    )
    if (!res.ok) return { httpStatus: res.status, refSha: null }
    return { httpStatus: res.status, refSha: (await commitIdOf(res)) ?? null }
  }

  /**
   * 接続テスト（`GET /user` は使わない。細粒度トークンは `User: Read` を持たないので 403 になり、
   * 「無効なトークン」と誤読されうる。パリティ表 行 8）。
   * `GET /projects/:id`（401 は認証の失敗として stage 'user'）→ ツリー 1 回（`Repository: Read` の確認）
   */
  async checkConnection(options?: RemoteRequestOptions): Promise<CheckConnectionResult> {
    const project = await this.loadProject(options)
    if (project.kind === 'failed') {
      const f = project.failure
      const stage = f.kind === 'http' && f.httpStatus === 401 ? 'user' : 'repo'
      return { kind: 'failed', stage, failure: f }
    }
    // 空のリポジトリは読むツリーが無い（空のリポジトリのツリーの応答は未実測）。確認は省く
    if (project.info.isEmpty) return { kind: 'ok' }
    const branch = getSyncBranch(project.info.defaultBranch)
    const res = await this.get(
      `${this.projectUrl}/repository/tree?ref=${encodeURIComponent(branch)}&per_page=1`,
      options
    )
    if (!res.ok) {
      return { kind: 'failed', stage: 'repo', step: 'tree', failure: await gitlabFailure(res) }
    }
    return { kind: 'ok' }
  }

  /** トークンの有効期限（手順は `gitlab-token-expiry.ts`。読めない・時間切れ・打ち切りは null。§1.9・§4.14） */
  readTokenExpiry(options?: RemoteRequestOptions): Promise<string | null> {
    return readGitLabTokenExpiry(this.client, options)
  }
}

async function commitIdOf(res: Response): Promise<string | null> {
  try {
    const data = await res.json()
    const id = data?.commit?.id
    return typeof id === 'string' && id ? id : null
  } catch {
    return null
  }
}

/**
 * GitLab と認識できたときだけ GitLab 版を作る（それ以外は null＝GitHub 版）。GitLab と認識できても、
 * プロジェクトのパスかトークンが空なら `GitLabSettingsError` を投げ、通信しない（#384）
 */
export function createGitLabRemote(
  settings: Pick<Settings, 'repoName'> & Partial<Pick<Settings, 'token' | 'gitlabToken'>>
): GitLabRemote | null {
  const { provider, repoName, token } = getSyncTarget(settings)
  if (provider !== 'gitlab') return null
  return new GitLabRemote({ projectPath: repoName, token })
}
