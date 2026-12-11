/**
 * 同期先の窓口（#360 PR 5）
 *
 * 現在は GitHub のみ。同期先の選択（GitLab）は PR 6a 以降。
 */
import type { Settings } from '../../types'
import { GithubRemote } from './github-remote'
import type { SyncRemote } from './types'

export * from './types'
export { GithubRemote, EMPTY_TREE_SHA } from './github-remote'

/** 設定から `SyncRemote` を作る（今は常に GitHub） */
export function createSyncRemote(settings: Pick<Settings, 'repoName' | 'token'>): SyncRemote {
  return new GithubRemote(settings)
}
