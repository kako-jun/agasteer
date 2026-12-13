/**
 * GitLab 版のメディアの操作（#383）。PR 11a では「未対応」を返すだけで、通信しない。
 *
 * PR 11b でここを埋める（設計書 gitlab-design.md §1.7 E-1・E-2、§1.10 の行 11・37〜43）:
 * - `ensureRepo`: `POST /projects`（`{notes のパス}-media`・同じ namespace・private・README 付き）。
 *   作成が失敗したらステータスによらず `GET /projects/:id` で存在を確かめ、あれば成功
 * - `exists`: `HEAD /repository/files/:file?ref=<既定ブランチ>`
 * - `upload`・`remove`: Commits API の `create`・`delete` 1 件（応答の `id` を `MediaMutation.commitSha`、
 *   `treeSha` は null）
 * - `list`: 非 recursive の tree を keyset で最後まで（`per_page=100`）
 * - `fetchFile`: `GET /repository/files/:file/raw?ref=<既定ブランチ>`（MIME は呼び出し側が拡張子から決める）
 * - `buildUrl`: `https://gitlab.com/{ns…}/{project}-media/-/raw/main/{file}`（形式は `media/media-url.ts` に足す）
 * - `collapseHistory`: 11b のあとも `'unsupported'`（親なしコミットもブランチの付け替えも API が無い。E-1）
 *
 * 11a では、上の層がメディアを GitHub の設定でしか動かさない（`isMediaConfigured`）ので、ここには到達しない。
 * 到達しても、上の層は `buildUrl` の例外（`uploadMedia`）と各操作の `unsupported` を not_configured にする
 * （一覧・削除は `list`・`remove` の `unsupported` で、`buildUrl` を呼ぶ前に返る）。
 */

import { getMediaRepoFullName } from '../media/naming'
import type {
  MediaCollapseResult,
  MediaEnsureRepoResult,
  MediaExistsResult,
  MediaFileResult,
  MediaListRemoteResult,
  MediaMutationResult,
  MediaRemote,
  MediaUnsupported,
} from './media-types'

const UNSUPPORTED: MediaUnsupported = { kind: 'unsupported' }

export class GitLabMedia implements MediaRemote {
  readonly provider = 'gitlab' as const

  /** @param projectPath ノートのプロジェクトのパス（`namespace/…/project`） */
  constructor(private readonly projectPath: string) {}

  get repoPath(): string {
    return getMediaRepoFullName(this.projectPath)
  }

  buildUrl(): string {
    // `isMediaConfigured` が GitLab の設定を通さないので呼ばれない。黙って GitHub の形を返さない
    throw new Error('GitLab media URLs are not supported yet')
  }

  async ensureRepo(): Promise<MediaEnsureRepoResult> {
    return UNSUPPORTED
  }

  async exists(): Promise<MediaExistsResult> {
    return UNSUPPORTED
  }

  async upload(): Promise<MediaMutationResult> {
    return UNSUPPORTED
  }

  async remove(): Promise<MediaMutationResult> {
    return UNSUPPORTED
  }

  async list(): Promise<MediaListRemoteResult> {
    return UNSUPPORTED
  }

  async fetchFile(): Promise<MediaFileResult> {
    return UNSUPPORTED
  }

  async collapseHistory(): Promise<MediaCollapseResult> {
    return 'unsupported'
  }
}
