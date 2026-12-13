/**
 * GitLab 版の `SyncRemote`（#360）。読み取り系は PR 8（#380）、Push（`commitTree`・`initEmptyRepo`）は PR 9（#381）
 *
 * 設計書 docs/development/gitlab-design.md §1.2〜§1.6・§1.8、実測は gitlab-probe-results.md。
 * GitLab は tree SHA を持たず、ツリーを `ref=<コミット SHA>` で直接読む（commit → tree の 2 段が要らない）。
 *
 * - 空の判定: リポジトリの空は `GET /projects/:id` の `empty_repo` だけで決める。ブランチの 404 だけでは空にしない
 *   （誤判定で手元が消えるのを防ぐ。§1.4）。ツリーの空は「`path` なしのルートが 200 で 0 件」のときだけ（C3）
 * - レート制限は 429 のみ。待ち時間（`Retry-After`）はブラウザから読めないので 60 秒固定（C5）
 * - 403 `insufficient_granular_scope` は `insufficientScope` で印を付ける（権限名は取り出さない）
 * - Push: H0 の tree と目標の tree の差分を actions にし、送る前に検算する（`gitlab-actions.ts`）。送る直前に先端を
 *   読み直し、H0 のままのときだけ `POST /repository/commits` を 1 回送る（`force`・`start_sha`・作者なし。再送しない）。
 *   metadata.json の update にだけ `last_commit_id` を付け、読み直しから送信までの窓で他端末の Push を上書きしない。
 *   空リポジトリは初期コミットを作らず（`deferred`）、最初のコミットが全部を作る
 * - E コード・i18n キーは決めない（上の層が段階と失敗の種類から選ぶ）
 */

import type { Settings } from '../../types'
import { getSyncTarget } from '../../sync/sync-target'
import { getSyncBranch } from '../github/sync-target'
import type { RateLimitInfo } from '../github/rate-limit'
import { NOTES_METADATA_PATH } from '../github/paths'
import { recordDiag } from '../../diagnostics/record'
import {
  buildGitLabActions,
  verifyGitLabActions,
  type ActionsErrorCode,
  type GitLabAction,
} from './gitlab-actions'
import type {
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

export const GITLAB_API = 'https://gitlab.com/api/v4'

/** ツリーの 1 ページの件数（設計書 §1.5） */
const TREE_PER_PAGE = 100
/** ページ数の上限（10 万エントリ。超えたら truncated と同じ扱い。§1.5） */
export const TREE_MAX_PAGES = 1000
/** 429 のときの待ち秒数（`Retry-After` はブラウザから読めない。C5） */
const RATE_LIMIT_WAIT_SECONDS = 60
/** コミットメッセージ（GitHub と同じ文言。履歴上の見分けはこれでつく。§1.2） */
const COMMIT_MESSAGE = 'Agasteer pushed notes'

interface ProjectInfo {
  defaultBranch: string | null
  isEmpty: boolean
}

type ProjectResult = { kind: 'ok'; info: ProjectInfo } | { kind: 'failed'; failure: RemoteFailure }

export class GitLabRemote implements SyncRemote {
  readonly id = 'gitlab' as const
  /** この操作の間は同じプロジェクト情報を使う（Push も Pull も最初にこの応答を読むので、リクエストを増やさない） */
  private project: ProjectInfo | null = null

  constructor(private readonly settings: { projectPath: string; token: string }) {}

  private get projectUrl(): string {
    return `${GITLAB_API}/projects/${encodeURIComponent(this.settings.projectPath)}`
  }

  private get(url: string, options?: RemoteRequestOptions): Promise<Response> {
    // `duringPush`（GitHub の共有ヘッダの都合）は GitLab では意味を持たない。
    // `PRIVATE-TOKEN` だけを付ける（preflight の許可を実測済み）。GET に Content-Type は付けない
    return fetch(url, {
      method: 'GET',
      headers: { 'PRIVATE-TOKEN': this.settings.token },
      ...(options?.cache ? { cache: options.cache } : {}),
      ...(options?.signal ? { signal: options.signal } : {}),
    })
  }

  /** 成功でない応答を、正規化した失敗にする */
  private async failure(res: Response): Promise<RemoteFailure> {
    if (res.status === 429) {
      const rateLimitInfo: RateLimitInfo = {
        isRateLimited: true,
        remainingSeconds: RATE_LIMIT_WAIT_SECONDS,
      }
      return { kind: 'http', httpStatus: 429, rateLimitInfo }
    }
    if (res.status === 403 && (await isInsufficientScope(res))) {
      return { kind: 'http', httpStatus: 403, insufficientScope: true }
    }
    return { kind: 'http', httpStatus: res.status }
  }

  private async loadProject(options?: RemoteRequestOptions): Promise<ProjectResult> {
    const res = await this.get(this.projectUrl, options)
    if (!res.ok) return { kind: 'failed', failure: await this.failure(res) }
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
    return { kind: 'ok', info }
  }

  async getRepoInfo(options?: RemoteRequestOptions): Promise<RepoInfoResult> {
    const result = await this.loadProject(options)
    if (result.kind === 'failed') return result
    return {
      kind: 'ok',
      branch: getSyncBranch(result.info.defaultBranch),
      isEmpty: result.info.isEmpty,
    }
  }

  async getHead(branch: string, options?: RemoteRequestOptions): Promise<HeadResult> {
    const res = await this.get(
      `${this.projectUrl}/repository/branches/${encodeURIComponent(branch)}`,
      options
    )
    if (res.status === 404) {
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
      return { kind: 'failed', failure: { kind: 'http', httpStatus: 404 } }
    }
    if (!res.ok) return { kind: 'failed', failure: await this.failure(res) }
    const commitSha = await commitIdOf(res)
    if (!commitSha)
      return { kind: 'failed', failure: { kind: 'malformed', httpStatus: res.status } }
    return { kind: 'ok', commitSha }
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
      if (!res.ok) return { kind: 'failed', stage: 'tree', failure: await this.failure(res) }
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
    if (!res.ok) return { kind: 'failed', failure: await this.failure(res) }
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

  async readFileAtHead(path: string): Promise<ReadFileResult> {
    const info = await this.getRepoInfo({ cache: 'no-store' })
    if (info.kind === 'failed') return info
    const res = await this.get(
      `${this.projectUrl}/repository/files/${encodeURIComponent(path)}/raw?ref=${encodeURIComponent(info.branch)}`,
      { cache: 'no-store' }
    )
    if (!res.ok) return { kind: 'failed', failure: await this.failure(res) }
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
    if (!res.ok) return { kind: 'failed', failure: await this.failure(res) }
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
   * Push の本体（設計書 §1.2）。H0 の tree と目標の tree の差分を actions にし、検算してから、
   * 送る直前に先端を読み直して H0 のままのときだけ Commits API を 1 回送る。
   * `force`・`start_sha`・作者は付けない。再送しない（E-3）
   */
  async commitTree(plan: CommitTreePlan): Promise<CommitTreeResult> {
    const { branch, baseCommitSha, onStage } = plan
    onStage?.('upload')

    // 1. 差分と検算（送る前に、送ってはいけないものを全部止める）。止めたときは何も送らず、
    // 診断に固定分類だけを残す（呼び出し側の写像では E-1017。応答が無いので、通信エラーと見分けるのは診断だけ）
    const notSent = (code: ActionsErrorCode): CommitTreeResult => {
      recordDiag('commit-failed', { reason: code })
      return { kind: 'failed', stage: 'commit', failure: { kind: 'malformed' } }
    }
    if (baseCommitSha !== null && plan.baseEntries === undefined) return notSent('self-check')
    const baseEntries = plan.baseEntries ?? []
    const built = await buildGitLabActions(baseEntries, plan.entries)
    if (built.kind === 'error') {
      console.warn('GitLabRemote.commitTree: actions were not built:', built.reason)
      return notSent(built.code)
    }
    const actions = built.actions
    // 変更が無ければ呼び出し側が先に成功で返す。ここで空のコミットは作らない
    if (actions.length === 0) return notSent('self-check')
    const verified = await verifyGitLabActions(baseEntries, actions, plan.entries)
    if (verified.kind === 'error') {
      console.warn('GitLabRemote.commitTree: actions did not pass the check:', verified.reason)
      return notSent(verified.code)
    }

    // 2. 送る直前に先端を読み直す。H0 から動いていたら送らない（同時 Push で負けた。取得し直して比較の流れへ）。
    // 読み直しの失敗は先端の読み取りの失敗なので、GitHub の HEAD の取得と同じ写像（E-1005・429 は E-1003）に乗せる段階 `head`
    const head = await this.getHead(branch, { cache: 'no-store' })
    if (head.kind === 'failed') return { kind: 'failed', stage: 'head', failure: head.failure }
    if (
      baseCommitSha === null
        ? head.kind === 'ok'
        : head.kind === 'ok' && head.commitSha !== baseCommitSha
    ) {
      recordDiag('commit-failed', { reason: 'head-moved' })
      return { kind: 'failed', stage: 'ref', failure: { kind: 'headMoved' }, raced: true }
    }
    if (baseCommitSha !== null && head.kind === 'empty') {
      return { kind: 'failed', stage: 'head', failure: { kind: 'http', httpStatus: 404 } }
    }

    // 3. C22 の窓を Agasteer 同士の同時 Push に対して閉じる: metadata.json の update・delete にだけ、
    // H0 での最終コミットを `last_commit_id` で付ける。Agasteer の Push は毎回 metadata.json（pushCount）を
    // 書き換えるので、読み直しから送信までの間に他端末が Push していれば、GitLab が 400
    // （The file has changed since you started editing it）で拒否する（同じパスの編集を黙って上書きしない）。
    // metadata.json に触れない他のコミット（GitLab の Web の編集・他のツール）には 1 往復分の窓が残る（§1.2）。
    // 全ファイルに付けると、ファイルの数だけリクエストが増えるので付けない
    const metaIndex = actions.findIndex(
      (a) => a.file_path === NOTES_METADATA_PATH && a.action !== 'create'
    )
    if (metaIndex >= 0 && baseCommitSha !== null) {
      const res = await this.get(
        `${this.projectUrl}/repository/files/${encodeURIComponent(NOTES_METADATA_PATH)}?ref=${encodeURIComponent(baseCommitSha)}`,
        { cache: 'no-store' }
      )
      if (!res.ok) return { kind: 'failed', stage: 'commit', failure: await this.failure(res) }
      let lastCommitId: unknown
      try {
        lastCommitId = (await res.json())?.last_commit_id
      } catch {
        lastCommitId = undefined
      }
      // 照合の値が無いまま送らない（窓が開いたままになる）
      if (typeof lastCommitId !== 'string' || !lastCommitId) {
        return {
          kind: 'failed',
          stage: 'commit',
          failure: { kind: 'malformed', httpStatus: res.status },
        }
      }
      actions[metaIndex] = { ...actions[metaIndex], last_commit_id: lastCommitId } as GitLabAction
    }

    // 4. Commits API を 1 回（再送しない）
    const res = await fetch(`${this.projectUrl}/repository/commits`, {
      method: 'POST',
      headers: { 'PRIVATE-TOKEN': this.settings.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ branch, commit_message: COMMIT_MESSAGE, actions }),
    })

    if (!res.ok) {
      const reason = await rejectionReason(res)
      recordDiag('commit-failed', { httpStatus: res.status, reason })
      // 同時 Push で負けた（`last_commit_id` の照合・既にあるパス・無いパス・ブランチの更新の比較）。取得し直して比較の流れへ。
      // 検算で全 action が H0 に対して正しいことを確かめ、読み直しで先端が H0 だと確かめているので、
      // 「既にある」「無い」は読み直しのあとに着地した他のコミットからしか来ない
      if (
        res.status === 400 &&
        (reason === 'file-changed' ||
          reason === 'already-exists' ||
          reason === 'missing' ||
          reason === 'ref-moved')
      ) {
        return {
          kind: 'failed',
          stage: 'commit',
          failure: { kind: 'http', httpStatus: 400 },
          raced: true,
        }
      }
      // 保護ブランチで拒否された（E-1016。専用の文言は設定画面と一緒に PR 12）
      if (reason === 'protected') {
        return { kind: 'failed', stage: 'ref', failure: { kind: 'http', httpStatus: res.status } }
      }
      return { kind: 'failed', stage: 'commit', failure: await this.failure(res) }
    }

    let data: { id?: unknown; parent_ids?: unknown } | null
    try {
      data = await res.json()
    } catch {
      data = null
    }
    const id = data?.id
    if (typeof id !== 'string' || !id) {
      return {
        kind: 'failed',
        stage: 'commit',
        failure: { kind: 'malformed', httpStatus: res.status },
      }
    }
    const parents = data?.parent_ids
    const parentSha = Array.isArray(parents) && typeof parents[0] === 'string' ? parents[0] : null
    // 親が H0 でなければ、他端末のコミットの上に積まれた。成功扱いにするかは呼び出し側が決める（§1.2）
    if (parentSha !== baseCommitSha) {
      recordDiag('commit-failed', { httpStatus: res.status, reason: 'parent-moved' })
    }
    onStage?.('commit')
    onStage?.('finalize')
    return { kind: 'ok', commitSha: id, parentSha }
  }

  async verifyHead(branch: string): Promise<VerifyHeadResult> {
    const res = await this.get(
      `${this.projectUrl}/repository/branches/${encodeURIComponent(branch)}`,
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
    if (!res.ok) return { kind: 'failed', stage: 'repo', failure: await this.failure(res) }
    return { kind: 'ok' }
  }
}

/** 権限不足の 403 か（本文の `error` が `insufficient_granular_scope`。C9・実測） */
async function isInsufficientScope(res: Response): Promise<boolean> {
  try {
    const body = await res.clone().json()
    return body?.error === 'insufficient_granular_scope'
  } catch {
    return false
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

/** `Link: <url>; rel="next"` の次ページ URL。無ければ null（最後のページには `Link` が無い。C15） */
function nextLink(res: Response): string | null {
  const link = res.headers.get('Link')
  if (!link) return null
  for (const part of link.split(',')) {
    const m = /<([^>]+)>\s*;\s*rel="?next"?/.exec(part)
    if (m) return m[1]
  }
  return null
}

/** `https://gitlab.com/api/v4/` 配下の絶対 URL か（相対・他ホスト・http・`..` で抜けるものは false） */
function isGitLabApiUrl(raw: string): boolean {
  try {
    const u = new URL(raw)
    return (
      u.protocol === 'https:' &&
      u.origin === new URL(GITLAB_API).origin &&
      u.pathname.startsWith(new URL(GITLAB_API).pathname + '/')
    )
  } catch {
    return false
  }
}

type CommitRejection =
  | 'file-changed'
  | 'already-exists'
  | 'missing'
  | 'ref-moved'
  | 'protected'
  | 'other'

/** 応答の `message` を文字列にする（文字列・配列・オブジェクトのどれでも。読めなければ空） */
function messageText(message: unknown): string {
  if (typeof message === 'string') return message
  if (Array.isArray(message)) return message.map(messageText).join(' ')
  if (message && typeof message === 'object') {
    return Object.values(message as Record<string, unknown>)
      .map(messageText)
      .join(' ')
  }
  return ''
}

/**
 * Commits API の失敗の応答を、固定の分類にする（本文はここでしか読まず、記録しない）。
 * 文言は実測（C1・C4・C14）と GitLab の実装の文言。判別できなければ `other`（一般の失敗に倒す）
 */
async function rejectionReason(res: Response): Promise<CommitRejection> {
  let text = ''
  try {
    const body = await res.clone().json()
    text = messageText(body?.message ?? body?.error ?? '')
  } catch {
    try {
      text = await res.clone().text()
    } catch {
      text = ''
    }
  }
  if (res.status === 400) {
    if (text.includes('The file has changed since you started editing it')) return 'file-changed'
    if (text.includes('A file with this name already exists')) return 'already-exists'
    if (text.includes("A file with this name doesn't exist")) return 'missing'
    if (text.includes('reference does not point to expected object')) return 'ref-moved'
  }
  if (
    (res.status === 400 || res.status === 403) &&
    (text.includes('You are not allowed to push into this branch') ||
      text.includes('protected branch'))
  ) {
    return 'protected'
  }
  return 'other'
}

/** 設定から GitLab 版を作る。GitLab と認識できない設定では null */
export function createGitLabRemote(
  settings: Pick<Settings, 'repoName'> & Partial<Pick<Settings, 'token' | 'gitlabToken'>>
): GitLabRemote | null {
  const { provider, repoName, token } = getSyncTarget(settings)
  if (provider !== 'gitlab') return null
  return new GitLabRemote({ projectPath: repoName, token })
}
