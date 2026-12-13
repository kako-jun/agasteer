/**
 * 同期先の窓口（#360 PR 5）
 *
 * 同期先は保存値の URL から決まる（`getSyncTarget`）。GitLab は `parseSyncUrl` が認識する PR 12 から到達する。
 */
import type { Settings } from '../../types'
import { GithubRemote } from './github-remote'
import { createGitLabRemote } from './gitlab-remote'
import type { SyncRemote } from './types'

export * from './types'
export * from './media-types'
export { createMediaRemote } from './media-remote'
export { GithubRemote, EMPTY_TREE_SHA } from './github-remote'
export { GitLabRemote } from './gitlab-remote'

/** 設定から `SyncRemote` を作る（GitLab と認識できたときだけ GitLab 版、それ以外は GitHub 版） */
export function createSyncRemote(
  settings: Pick<Settings, 'repoName' | 'token'> & Partial<Pick<Settings, 'gitlabToken'>>
): SyncRemote {
  return createGitLabRemote(settings) ?? new GithubRemote(settings)
}
