/**
 * GitHub 版のメディアの操作（#383 PR 11a。`SyncRemote.media`）
 *
 * `api/media.ts`・`api/media-library.ts` が GitHub の API を直に呼んでいた手順を、そのまま移したもの。
 * 同じ URL・同じ順・同じヘッダ・同じ本文・同じタイムアウト（`media/timeouts.ts`）・同じ本文の読み方
 * （チェーン経路は `readJsonWithTimeout`、一覧は素の `json()`）で通信する。変えたのは、応答の読み取り
 * （`default_branch`・`commit.sha`・`tree.sha`・`truncated`）と 404・409・422 の意味をここに閉じて、
 * 正規化した結果を返すことだけ。通信の例外は投げる（上の層が今と同じ場所で受ける）。
 *
 * - リポの確保: `GET /repos/{media}`（no-store）→ 404 なら `POST /user/repos`（private・auto_init）。422 は並行作成で成功扱い
 * - 存在確認: Contents API（object メディアタイプ・キャッシュバスター。1MB 超でも 200 が返る）
 * - アップロード: Contents API の PUT（サイズ比例のタイムアウト）。削除: Contents API の DELETE（sha 必須）
 * - 一覧: `GET /git/trees/HEAD`（非 recursive・no-store。#258）。409（空リポ）は空、404 はリポの有無で空か失敗か決める
 * - 表示: Contents API の raw（ref なし＝既定ブランチ追従。URL の `main` は使わない。#264）
 * - 履歴の畳み込み: `github-media-history.ts`（#250）
 */

import type { HostingProvider } from '../hosting'
import { encodeArrayBufferToBase64 } from '../media/base64'
import { fetchWithTimeout, readJsonWithTimeout } from '../media/http'
import { GITHUB_MEDIA_URL_FORMAT } from '../media/media-url'
import { getMediaRepoFullName } from '../media/naming'
import { MEDIA_API_TIMEOUT_MS, calcMediaPutTimeoutMs } from '../media/timeouts'
import {
  collapseMediaHistory,
  extractMutationCommit,
  recordMediaDefaultBranch,
} from './github-media-history'
import type {
  MediaCollapseResult,
  MediaEnsureRepoResult,
  MediaExistsResult,
  MediaFileRef,
  MediaFileRemote,
  MediaFileResult,
  MediaListRemoteResult,
  MediaMutation,
  MediaMutationResult,
  MediaRemote,
  MediaTreeEntry,
  MediaUploadFile,
} from './media-types'

const COMMITTER = { name: 'agasteer', email: 'agasteer@users.noreply.github.com' }

/** 存在確認の Contents API の指定（1MB 超の既存ファイルも 200 で返る object メディアタイプ） */
const EXISTS_OPTIONS = {
  encodePath: true,
  cacheBust: true,
  accept: 'application/vnd.github.object+json',
}

/** セッション内で存在確認済みのメディアリポ（フルネーム）。重複 GET を避ける */
const ensuredMediaRepos = new Set<string>()

/** Contents API の変更応答の本文から、畳み込みに渡すコミットを読む */
async function readMutation(res: Response): Promise<MediaMutation | null> {
  const commit = extractMutationCommit(await readJsonWithTimeout(res))
  return commit ? { commitSha: commit.sha, treeSha: commit.treeSha } : null
}

/**
 * URL から読んだ置き場（メディアリポのフルネーム）に対する操作。設定のノートのリポを持たない
 * （設定の同期先と URL の同期先が食い違っても、置き場を取り違えない。設計書 §4.12 の (j)）
 */
export class GithubMediaFiles implements MediaFileRemote {
  readonly provider = 'github' as const

  /** @param hosting GitHub のリクエストの組み立て（`GithubRemote` と同じもの） */
  constructor(private readonly hosting: HostingProvider) {}

  /**
   * メディアリポの存在を確認し、404 なら lazy 作成する。
   * private + auto_init（default branch と初期コミットを持たせ、Contents API を即使えるようにする）。
   * 確認・作成の応答から default branch を捕捉する（畳み込みの ref 更新先）
   */
  async ensureRepo(repoPath: string): Promise<MediaEnsureRepoResult> {
    if (ensuredMediaRepos.has(repoPath)) {
      return { kind: 'ok' }
    }
    const repoReq = this.hosting.getRepo(repoPath, { cache: 'no-store' })
    const repoRes = await fetchWithTimeout(repoReq.url, repoReq.init, MEDIA_API_TIMEOUT_MS)
    if (repoRes.ok) {
      ensuredMediaRepos.add(repoPath)
      // 本文読みは上限つき（チェーン経路で素の json() を待つと #252 の HOL 保証を破る）
      const repoJson = (await readJsonWithTimeout(repoRes)) as { default_branch?: unknown } | null
      if (typeof repoJson?.default_branch === 'string') {
        recordMediaDefaultBranch(repoPath, repoJson.default_branch)
      }
      return { kind: 'ok' }
    }
    if (repoRes.status !== 404) {
      return { kind: 'failed', httpStatus: repoRes.status }
    }
    const createReq = this.hosting.createUserRepo(
      JSON.stringify({
        // POST /user/repos の name は owner なしの短縮名
        name: repoPath.slice(repoPath.indexOf('/') + 1),
        private: true,
        auto_init: true,
        description: 'Agasteer media attachments',
      })
    )
    const createRes = await fetchWithTimeout(createReq.url, createReq.init, MEDIA_API_TIMEOUT_MS)
    // 422 = name already exists（並行タブとの作成 race）→ 存在するので成功扱い
    if (createRes.ok || createRes.status === 422) {
      ensuredMediaRepos.add(repoPath)
      if (createRes.ok) {
        const createJson = (await readJsonWithTimeout(createRes)) as {
          default_branch?: unknown
        } | null
        if (typeof createJson?.default_branch === 'string') {
          recordMediaDefaultBranch(repoPath, createJson.default_branch)
        }
      }
      return { kind: 'ok' }
    }
    return { kind: 'failed', httpStatus: createRes.status }
  }

  async exists(file: MediaFileRef): Promise<MediaExistsResult> {
    const req = this.hosting.getContents(file.repoPath, file.path, EXISTS_OPTIONS)
    const res = await fetchWithTimeout(req.url, req.init, MEDIA_API_TIMEOUT_MS)
    if (res.ok) return { kind: 'present' }
    if (res.status === 404) return { kind: 'absent' }
    return { kind: 'failed', httpStatus: res.status }
  }

  async upload(file: MediaFileRef, content: MediaUploadFile): Promise<MediaMutationResult> {
    const body = JSON.stringify({
      message: `Agasteer media upload: ${content.fileName}`,
      content: encodeArrayBufferToBase64(content.data),
      committer: COMMITTER,
    })
    // PUT はボディが大きい（base64 で元サイズの約 4/3）ため、サイズ比例のタイムアウトにする（#252）
    const req = this.hosting.putContents(file.repoPath, file.path, body, { encodePath: true })
    const res = await fetchWithTimeout(req.url, req.init, calcMediaPutTimeoutMs(body.length))
    // 422 = 同名パスが並行作成された race。同名=同内容なので成功扱い（応答にコミットは無い）
    if (!res.ok && res.status !== 422) {
      return { kind: 'failed', httpStatus: res.status }
    }
    return { kind: 'ok', mutation: res.ok ? await readMutation(res) : null }
  }

  async remove(file: MediaFileRef, sha: string): Promise<MediaMutationResult> {
    const req = this.hosting.deleteContents(
      file.repoPath,
      file.path,
      JSON.stringify({
        message: `Agasteer media delete: ${file.path}`,
        sha,
        committer: COMMITTER,
      }),
      { encodePath: true }
    )
    const res = await fetchWithTimeout(req.url, req.init, MEDIA_API_TIMEOUT_MS)
    if (!res.ok) {
      return { kind: 'failed', httpStatus: res.status }
    }
    // 本文読みは上限つき（ストールで削除 UI を無限に待たせない）
    return { kind: 'ok', mutation: await readMutation(res) }
  }

  /**
   * ルート直下の一覧（#258: Git Trees API の非 recursive。Contents API の 1000 件の silent cap を避ける）。
   * - 409（空リポ = コミット 0 件で HEAD なし）は空
   * - 404 は「リポ未作成」と「ref/tree 解決失敗」を区別できないので、リポを読み、未作成のときだけ空
   *   （それ以外は tree の 404 の失敗。空に見せかけない）
   * - `tree` が配列でない応答（想定外）は空
   */
  async list(repoPath: string): Promise<MediaListRemoteResult> {
    const treeReq = this.hosting.getTree(repoPath, 'HEAD', {}, { cache: 'no-store' })
    const res = await fetchWithTimeout(treeReq.url, treeReq.init, MEDIA_API_TIMEOUT_MS)
    if (res.status === 409) {
      return { kind: 'empty' }
    }
    if (res.status === 404) {
      const repoReq = this.hosting.getRepo(repoPath, { cache: 'no-store' })
      const repoRes = await fetchWithTimeout(repoReq.url, repoReq.init, MEDIA_API_TIMEOUT_MS)
      if (repoRes.status === 404) {
        return { kind: 'empty' }
      }
      return { kind: 'failed', httpStatus: res.status }
    }
    if (!res.ok) {
      return { kind: 'failed', httpStatus: res.status }
    }
    const json = await res.json()
    const tree = json?.tree
    if (!Array.isArray(tree)) {
      return { kind: 'empty' }
    }
    // Trees API のエントリはそのまま一覧の形（path・type・sha・size）
    return { kind: 'ok', entries: tree as MediaTreeEntry[], truncated: json.truncated === true }
  }

  async fetchFile(file: MediaFileRef): Promise<MediaFileResult> {
    // ref は付けない（既定ブランチ追従。#264）。パスは防御の二重化としてエンコードも掛ける
    // #262: ヘッダ到着までを 30 秒で有限化。100MB 級の本文ダウンロードは切られない
    const req = this.hosting.getContents(file.repoPath, file.path, {
      encodePath: true,
      raw: true,
    })
    const res = await fetchWithTimeout(req.url, req.init, MEDIA_API_TIMEOUT_MS)
    if (!res.ok) {
      return { kind: 'failed', httpStatus: res.status }
    }
    return { kind: 'ok', data: await res.arrayBuffer() }
  }

  async collapseHistory(repoPath: string, mutation: MediaMutation): Promise<MediaCollapseResult> {
    // GitHub の変更応答は必ず tree SHA を持つ（読めなければ mutation 自体が null）
    if (mutation.treeSha === null) return 'failed'
    return collapseMediaHistory(this.hosting, repoPath, mutation.commitSha, mutation.treeSha)
  }
}

/** 設定のノートのリポに対応するメディアリポ（`{owner/repo}-media`）を持つ窓口（`SyncRemote.media`） */
export class GithubMedia extends GithubMediaFiles implements MediaRemote {
  /**
   * @param hosting GitHub のリクエストの組み立て（`GithubRemote` と同じもの）
   * @param notesRepo API に渡すノートのリポの `owner/repo`（保存値が URL でも `owner/repo`）
   */
  constructor(
    hosting: HostingProvider,
    private readonly notesRepo: () => string
  ) {
    super(hosting)
  }

  get repoPath(): string {
    return getMediaRepoFullName(this.notesRepo())
  }

  buildUrl(fileName: string): string {
    return GITHUB_MEDIA_URL_FORMAT.build(this.repoPath, fileName)
  }

  /** GitHub は履歴を畳むので容量の説明を出さない（E-1）。通信しない */
  async readRepositorySize(): Promise<number | null> {
    return null
  }
}
