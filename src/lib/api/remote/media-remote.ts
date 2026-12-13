/**
 * メディアの操作の窓口（#383 PR 11a。設計書 gitlab-design.md §1.7 E-2）
 *
 * `SyncRemote.media` と同じもの（GitHub 版 `GithubMedia`・GitLab 版 `GitLabMedia`）を、同期の本体
 * （tree・Push・まとめ取り）を読み込まずに作る。メディアの上の層（`api/media.ts`・`api/media-library.ts`）は
 * これだけを使う。
 *
 * メディアの URL は、URL のホストで同期先が決まる（設定の同期先ではない）。URL から始まる操作には、
 * `parseMediaUrl` が返した `provider` を渡す。省くと設定の同期先（`createSyncRemote` と同じ振り分け）。
 */
import type { Settings } from '../../types'
import { getSyncTarget } from '../../sync/sync-target'
import { createHostingProvider } from '../hosting'
import { GithubMedia } from './github-media'
import { GitLabMedia } from './gitlab-media'
import type { MediaProvider, MediaRemote } from './media-types'

/**
 * 設定からメディアの操作を作る。
 * - GitHub: `settings.token` で読む（`GithubRemote` と同じリクエストの組み立て）。メディアリポは
 *   `{getSyncTarget(settings).repoName}-media`（保存値が URL でも `owner/repo`）
 * - GitLab: PR 11b まで、どの操作も「未対応」を返す。設定の同期先が GitHub でも、ノートには GitLab の URL が
 *   残りうる（同期先を移ったあと）。11b は、その場合も `gitlabToken` で GitLab 版を作る（操作は URL から読んだ
 *   repoPath を受け取る）
 */
export function createMediaRemote(
  settings: Pick<Settings, 'repoName' | 'token'> & Partial<Pick<Settings, 'gitlabToken'>>,
  provider?: MediaProvider
): MediaRemote {
  const { provider: syncProvider, repoName } = getSyncTarget(settings)
  if ((provider ?? syncProvider) === 'gitlab') {
    return new GitLabMedia(repoName)
  }
  return new GithubMedia(createHostingProvider(settings), () => getSyncTarget(settings).repoName)
}
