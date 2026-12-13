/**
 * GitLab 版のメディアの操作（#383 PR 11b。設計書 gitlab-design.md §1.7 E-1・E-2、§1.10 の行 11・37〜43、§4.12）
 *
 * メディアは、ノートのプロジェクトと同じ namespace の `{project}-media`（private・README 付き）に置く。
 * リクエストは `PRIVATE-TOKEN` だけを付け、`https://gitlab.com/api/v4` にしか送らない（トークンを別ホストへ送らない）。
 * タイムアウトと本文の読み方は GitHub 版と同じ（`media/timeouts.ts`・`media/http.ts`。チェーン経路の本文は上限つき）。
 *
 * - `ensureRepo`: `GET /projects/:media`（no-store）→ 404 なら、ノートのプロジェクトの `namespace.id` を読み
 *   （応答の `path_with_namespace` がノートのパスと大文字小文字を区別せずに一致するときだけ）、
 *   `POST /projects`（`name`・`path`・`namespace_id`・`visibility: private`・`initialize_with_readme: true`）。
 *   作成が失敗したら、ステータスによらず `GET /projects/:media` で存在を確かめ、あれば成功（行 11。「同名あり」の
 *   ステータスに依存しない）。作成・確かめ直しの応答の `path_with_namespace` が読めてメディアのパスと違えば失敗。
 *   namespace が読めない・パスが違うときは `unexpected`（HTTP は成功しているので、ステータスを持たない）
 * - `exists`: `HEAD /repository/files/:file?ref=<既定ブランチ>`（200 ある・404 無い）
 * - `upload`: Commits API の `create` 1 件（応答の `id` が `MediaMutation.commitSha`、`treeSha` は null）。
 *   失敗したら存在を確かめ、あれば成功（行 38。同名＝同内容なので、並行の作成・応答だけ失われた作成を回収する）
 * - `remove`: Commits API の `delete` 1 件（行 39。blob SHA は使わない）
 * - `list`: `GET /projects/:media`（未作成・空は空）→ 非 recursive の tree を keyset で最後まで（行 40。大きさは返らない）
 * - `fetchFile`: `GET /repository/files/:file/raw?ref=<既定ブランチ>`（行 41。MIME は呼び出し側が拡張子から決める）
 * - `collapseHistory`: いつも `'unsupported'`（親なしコミットもブランチの付け替えも API が無い。E-1）
 * - `readRepositorySize`: `GET /projects/:media?statistics=true` の `statistics.repository_size`（E-1。設定画面の説明）
 *
 * 既定ブランチは、プロジェクトを読んだ応答（確保・作成・一覧）から覚え、ファイルの操作はそれを使う
 * （覚えていなければ 1 回だけ読む）。URL のブランチのセグメント（`main`）は使わない（#264 と同じ）。
 */

import { encodeArrayBufferToBase64 } from '../media/base64'
import { fetchWithTimeout, readJsonWithTimeout } from '../media/http'
import { GITLAB_MEDIA_URL_FORMAT } from '../media/media-url'
import { getMediaRepoFullName, MEDIA_REPO_SUFFIX } from '../media/naming'
import { MEDIA_API_TIMEOUT_MS, calcMediaPutTimeoutMs } from '../media/timeouts'
import {
  GITLAB_API,
  GITLAB_REDIRECT,
  gitlabProjectUrl,
  isGitLabApiUrl,
  nextLink,
} from './gitlab-url'
import type {
  MediaCollapseResult,
  MediaEnsureRepoResult,
  MediaExistsResult,
  MediaFileRef,
  MediaFileRemote,
  MediaFileResult,
  MediaHttpFailure,
  MediaListRemoteResult,
  MediaMutation,
  MediaMutationResult,
  MediaRemote,
  MediaTreeEntry,
  MediaUnexpectedResponse,
  MediaUploadFile,
} from './media-types'

/** 一覧の 1 ページの件数（ノートのツリーと同じ。§1.5） */
const MEDIA_TREE_PER_PAGE = 100
/** 一覧のページ数の上限（10 万件。超えたら `truncated`。ノートのツリーと同じ） */
export const MEDIA_TREE_MAX_PAGES = 1000

/** 既定ブランチが応答に無いとき（空のプロジェクト）。最初のコミットがこの名前でブランチを作る */
const FALLBACK_BRANCH = 'main'

/** セッション内で存在を確かめたメディアプロジェクト（フルパス）。重複 GET を避ける（GitHub 版と同じ） */
const ensuredMediaProjects = new Set<string>()
/** メディアプロジェクトの既定ブランチ（フルパス → ブランチ名） */
const mediaDefaultBranches = new Map<string, string>()

interface ProjectInfo {
  defaultBranch: string | null
  emptyRepo: boolean
  namespaceId: number | null
  /** `path_with_namespace`（読めなければ null） */
  pathWithNamespace: string | null
}

type ProjectRead = { kind: 'ok'; info: ProjectInfo; httpStatus: number } | MediaHttpFailure

function failed(httpStatus: number): MediaHttpFailure {
  return { kind: 'failed', httpStatus }
}

/** HTTP は成功したが、応答の中身が想定と違う（確保で作成先を決められない・作ったものが置き場と違う） */
const UNEXPECTED: MediaUnexpectedResponse = { kind: 'unexpected' }

/** GitLab のパスは大文字小文字を区別しない（`Group/Notes` と `group/notes` は同じプロジェクト） */
function samePath(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase()
}

/** `namespace/…/project-media` から、ノートのプロジェクトのパス（`-media` を外したもの）を作る */
function notesProjectOf(mediaRepoPath: string): string | null {
  return mediaRepoPath.endsWith(MEDIA_REPO_SUFFIX)
    ? mediaRepoPath.slice(0, -MEDIA_REPO_SUFFIX.length)
    : null
}

/** 応答のプロジェクトの JSON から、使う項目だけを読む（形が違えば null の項目） */
function projectInfoOf(json: unknown): ProjectInfo {
  const d = json as {
    default_branch?: unknown
    empty_repo?: unknown
    namespace?: { id?: unknown } | null
    path_with_namespace?: unknown
  } | null
  return {
    defaultBranch: typeof d?.default_branch === 'string' ? d.default_branch : null,
    emptyRepo: d?.empty_repo === true,
    namespaceId: typeof d?.namespace?.id === 'number' ? d.namespace.id : null,
    pathWithNamespace: typeof d?.path_with_namespace === 'string' ? d.path_with_namespace : null,
  }
}

function rememberBranch(repoPath: string, info: ProjectInfo): void {
  if (info.defaultBranch) mediaDefaultBranches.set(repoPath, info.defaultBranch)
}

/** URL から読んだ置き場（メディアプロジェクトのフルパス）に対する操作。設定のノートのリポを持たない */
export class GitLabMediaFiles implements MediaFileRemote {
  readonly provider = 'gitlab' as const

  /** @param token GitLab のトークン（`settings.gitlabToken`）。gitlab.com の API にだけ送る */
  constructor(protected readonly token: string) {}

  protected request(
    url: string,
    init: { method?: string; body?: string; cache?: RequestCache } = {},
    timeoutMs = MEDIA_API_TIMEOUT_MS
  ): Promise<Response> {
    const headers: Record<string, string> = { 'PRIVATE-TOKEN': this.token }
    if (init.body !== undefined) headers['Content-Type'] = 'application/json'
    return fetchWithTimeout(
      url,
      {
        method: init.method ?? 'GET',
        headers,
        // リダイレクトを追わない（`PRIVATE-TOKEN` を別ホストへ送らない）
        redirect: GITLAB_REDIRECT,
        ...(init.body !== undefined ? { body: init.body } : {}),
        ...(init.cache ? { cache: init.cache } : {}),
      },
      timeoutMs
    )
  }

  /** プロジェクトを読む（no-store。本文は上限つきで読む） */
  private async readProject(projectPath: string): Promise<ProjectRead> {
    const res = await this.request(gitlabProjectUrl(projectPath), { cache: 'no-store' })
    if (!res.ok) return failed(res.status)
    const info = projectInfoOf(await readJsonWithTimeout(res))
    return { kind: 'ok', info, httpStatus: res.status }
  }

  /** 既定ブランチ（覚えていなければプロジェクトを 1 回読む） */
  private async branchOf(repoPath: string): Promise<{ branch: string } | MediaHttpFailure> {
    const known = mediaDefaultBranches.get(repoPath)
    if (known) return { branch: known }
    const project = await this.readProject(repoPath)
    if (project.kind === 'failed') return project
    rememberBranch(repoPath, project.info)
    return { branch: project.info.defaultBranch ?? FALLBACK_BRANCH }
  }

  private fileUrl(file: MediaFileRef, suffix: '' | '/raw', branch: string): string {
    return (
      `${gitlabProjectUrl(file.repoPath)}/repository/files/${encodeURIComponent(file.path)}` +
      `${suffix}?ref=${encodeURIComponent(branch)}`
    )
  }

  /**
   * Commits API に 1 件の action を送る（作者・`start_sha`・`force` は付けない。ノートの Push と同じ）。
   * アップロードは本文が大きい（base64 で元の約 4/3）ので、サイズ比例のタイムアウト（GitHub の PUT と同じ。#252）
   */
  private commit(
    repoPath: string,
    branch: string,
    message: string,
    action: Record<string, string>,
    timeout: 'upload' | 'api'
  ): Promise<Response> {
    const body = JSON.stringify({ branch, commit_message: message, actions: [action] })
    const timeoutMs =
      timeout === 'upload' ? calcMediaPutTimeoutMs(body.length) : MEDIA_API_TIMEOUT_MS
    return this.request(
      `${gitlabProjectUrl(repoPath)}/repository/commits`,
      { method: 'POST', body },
      timeoutMs
    )
  }

  async ensureRepo(repoPath: string): Promise<MediaEnsureRepoResult> {
    if (ensuredMediaProjects.has(repoPath)) return { kind: 'ok' }
    const existing = await this.readProject(repoPath)
    if (existing.kind === 'ok') return this.markEnsured(repoPath, existing.info)
    const notesPath = notesProjectOf(repoPath)
    if (existing.httpStatus !== 404 || notesPath === null) return existing
    // 作成先の namespace は、ノートのプロジェクトの namespace（サブグループを含む。§1.10 行 11）。
    // 応答のプロジェクトが URL から読んだノートのパスと同じと確かめてから使う（違う namespace に作らない）。
    // namespace が読めない・パスが違うときは、HTTP は成功しているので、ステータスを持たない失敗にする
    const notes = await this.readProject(notesPath)
    if (notes.kind === 'failed') return notes
    const notesInfo = notes.info
    if (
      notesInfo.namespaceId === null ||
      notesInfo.pathWithNamespace === null ||
      !samePath(notesInfo.pathWithNamespace, notesPath)
    ) {
      return UNEXPECTED
    }
    const name = repoPath.slice(repoPath.lastIndexOf('/') + 1)
    const createRes = await this.request(`${GITLAB_API}/projects`, {
      method: 'POST',
      body: JSON.stringify({
        name,
        path: name,
        namespace_id: notesInfo.namespaceId,
        visibility: 'private',
        initialize_with_readme: true,
        description: 'Agasteer media attachments',
      }),
    })
    if (createRes.ok) {
      return this.markEnsured(repoPath, projectInfoOf(await readJsonWithTimeout(createRes)))
    }
    // ステータスによらず存在を確かめる（並行タブの作成・応答だけ失われた作成・「同名あり」の形の違い）
    const recheck = await this.readProject(repoPath)
    if (recheck.kind === 'ok') return this.markEnsured(repoPath, recheck.info)
    return failed(createRes.status)
  }

  /**
   * 確保できたことにする。応答の `path_with_namespace` が読めて置き場と違えば（大文字小文字は区別しない）、
   * 別のプロジェクトなので確保しない。読めない（作成の応答が JSON でない）ときは 2xx を信じる
   */
  private markEnsured(repoPath: string, info: ProjectInfo): MediaEnsureRepoResult {
    if (info.pathWithNamespace !== null && !samePath(info.pathWithNamespace, repoPath)) {
      return UNEXPECTED
    }
    ensuredMediaProjects.add(repoPath)
    rememberBranch(repoPath, info)
    return { kind: 'ok' }
  }

  async exists(file: MediaFileRef): Promise<MediaExistsResult> {
    const ref = await this.branchOf(file.repoPath)
    if ('kind' in ref) return ref
    const res = await this.request(this.fileUrl(file, '', ref.branch), {
      method: 'HEAD',
      cache: 'no-store',
    })
    if (res.ok) return { kind: 'present' }
    if (res.status === 404) return { kind: 'absent' }
    return failed(res.status)
  }

  async upload(file: MediaFileRef, content: MediaUploadFile): Promise<MediaMutationResult> {
    const ref = await this.branchOf(file.repoPath)
    if ('kind' in ref) return ref
    const res = await this.commit(
      file.repoPath,
      ref.branch,
      `Agasteer media upload: ${content.fileName}`,
      {
        action: 'create',
        file_path: file.path,
        content: encodeArrayBufferToBase64(content.data),
        encoding: 'base64',
      },
      'upload'
    )
    if (res.ok) return { kind: 'ok', mutation: await readMutation(res) }
    // ステータスによらず存在を確かめ、あれば成功（同名＝同内容。行 38）。確かめが失敗なら元の失敗を返す
    const present = await this.exists(file)
    if (present.kind === 'present') return { kind: 'ok', mutation: null }
    return failed(res.status)
  }

  async remove(file: MediaFileRef): Promise<MediaMutationResult> {
    const ref = await this.branchOf(file.repoPath)
    if ('kind' in ref) return ref
    const res = await this.commit(
      file.repoPath,
      ref.branch,
      `Agasteer media delete: ${file.path}`,
      { action: 'delete', file_path: file.path },
      'api'
    )
    if (!res.ok) return failed(res.status)
    return { kind: 'ok', mutation: await readMutation(res) }
  }

  /**
   * ルート直下の一覧。プロジェクトが無い（404）・空（`empty_repo`）は空。tree は `ref=<既定ブランチ>` の
   * 非 recursive で、keyset の `Link` が無くなるまで追う。上限のページ数で `truncated`（黙って切らない。#258）
   */
  async list(repoPath: string): Promise<MediaListRemoteResult> {
    const project = await this.readProject(repoPath)
    if (project.kind === 'failed') {
      return project.httpStatus === 404 ? { kind: 'empty' } : project
    }
    if (project.info.emptyRepo) return { kind: 'empty' }
    rememberBranch(repoPath, project.info)
    const branch = project.info.defaultBranch ?? FALLBACK_BRANCH
    const entries: MediaTreeEntry[] = []
    let url: string | null =
      `${gitlabProjectUrl(repoPath)}/repository/tree?ref=${encodeURIComponent(branch)}` +
      `&per_page=${MEDIA_TREE_PER_PAGE}&pagination=keyset`
    for (let page = 0; url; page++) {
      if (page >= MEDIA_TREE_MAX_PAGES) return { kind: 'ok', entries, truncated: true }
      const res: Response = await this.request(url, { cache: 'no-store' })
      if (!res.ok) return failed(res.status)
      const items = await readJsonWithTimeout(res)
      if (!Array.isArray(items)) {
        // 1 ページ目の想定外の形は空（GitHub 版と同じ）。途中のページは、一部だけを見せないよう失敗にする
        return page === 0 ? { kind: 'empty' } : failed(res.status)
      }
      for (const item of items) {
        const e = (item ?? {}) as { id?: unknown; path?: unknown; type?: unknown }
        if (typeof e.id !== 'string' || typeof e.path !== 'string' || typeof e.type !== 'string') {
          continue
        }
        // GitLab の tree は大きさを返さない（null。§4.12）
        entries.push({ path: e.path, type: e.type, sha: e.id, size: null })
      }
      url = nextLink(res)
      // 次ページの URL にもトークンを付けて送るので、GitLab の API の外を指すものは追わない
      if (url !== null && !isGitLabApiUrl(url)) return failed(res.status)
    }
    return { kind: 'ok', entries, truncated: false }
  }

  async fetchFile(file: MediaFileRef): Promise<MediaFileResult> {
    const ref = await this.branchOf(file.repoPath)
    if ('kind' in ref) return ref
    // #262: ヘッダ到着までを 30 秒で有限化。本文の取得は切らない（GitHub 版と同じ）
    const res = await this.request(this.fileUrl(file, '/raw', ref.branch))
    if (!res.ok) return failed(res.status)
    return { kind: 'ok', data: await res.arrayBuffer() }
  }

  async collapseHistory(): Promise<MediaCollapseResult> {
    // 親なしコミットを作る API も、ブランチを任意のコミットへ付け替える API も無い（E-1）
    return 'unsupported'
  }
}

/** Commits API の応答のコミット ID（読めなければ null。GitLab は畳み込まないので、上の層は使わない） */
async function readMutation(res: Response): Promise<MediaMutation | null> {
  const json = (await readJsonWithTimeout(res)) as { id?: unknown } | null
  return typeof json?.id === 'string' && json.id ? { commitSha: json.id, treeSha: null } : null
}

/** 設定のノートのプロジェクトに対応するメディアプロジェクト（`{project}-media`）を持つ窓口 */
export class GitLabMedia extends GitLabMediaFiles implements MediaRemote {
  /**
   * @param projectPath ノートのプロジェクトのパス（`namespace/…/project`）
   * @param token GitLab のトークン
   */
  constructor(
    private readonly projectPath: string,
    token: string
  ) {
    super(token)
  }

  get repoPath(): string {
    return getMediaRepoFullName(this.projectPath)
  }

  buildUrl(fileName: string): string {
    return GITLAB_MEDIA_URL_FORMAT.build(this.repoPath, fileName)
  }

  /** 容量の目安（E-1）。統計は遅れて更新される（C12）。読めなければ null（例外を投げない） */
  async readRepositorySize(): Promise<number | null> {
    try {
      const res = await this.request(`${gitlabProjectUrl(this.repoPath)}?statistics=true`, {
        cache: 'no-store',
      })
      if (!res.ok) return null
      const json = (await readJsonWithTimeout(res)) as {
        statistics?: { repository_size?: unknown } | null
      } | null
      const size = json?.statistics?.repository_size
      return typeof size === 'number' && Number.isFinite(size) && size >= 0 ? size : null
    } catch {
      return null
    }
  }
}
