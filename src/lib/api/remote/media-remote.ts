/**
 * メディアの操作の窓口（#383 PR 11a・11b。設計書 gitlab-design.md §1.7 E-2・§4.12）
 *
 * `SyncRemote.media` と同じもの（GitHub 版 `GithubMedia`・GitLab 版 `GitLabMedia`）を、同期の本体
 * （tree・Push・まとめ取り）を読み込まずに作る。メディアの上の層（`api/media.ts`・`api/media-library.ts`）は
 * これだけを使う。
 *
 * 窓口は 2 種類（§4.12 の (j)）:
 * - `createMediaRemote(settings)`: 設定の同期先の、設定のノートのリポに対応するメディアリポを持つ窓口
 *   （`repoPath`・`buildUrl`・容量）。新しい添付の URL を作る・一覧・削除に使う
 * - `createMediaRemote(settings, provider)`: URL のホストで決めた同期先の窓口（`parseMediaUrl` が返した `provider`）。
 *   設定のリポを持たない型（`MediaFileRemote`）なので、URL から読んだ置き場を引数で渡すしかなく、
 *   設定の同期先と食い違っても置き場を取り違えない。アップロードの続き・表示に使う
 *
 * トークンは同期先ごと（§3.2）: GitHub は `settings.token`、GitLab は `settings.gitlabToken`。
 * 設定の同期先が GitHub でも、ノートに残った GitLab の URL は `gitlabToken` で読む（逆も同じ）。
 * GitLab の窓口は gitlab.com の API にだけ、GitHub の窓口は api.github.com にだけトークンを送る。
 */
import type { Settings } from '../../types'
import { getSyncTarget } from '../../sync/sync-target'
import { createHostingProvider } from '../hosting'
import { GithubMedia, GithubMediaFiles } from './github-media'
import { GitLabMedia, GitLabMediaFiles } from './gitlab-media'
import type { MediaFileRemote, MediaProvider, MediaRemote } from './media-types'

type MediaSettings = Pick<Settings, 'repoName' | 'token'> & Partial<Pick<Settings, 'gitlabToken'>>

/**
 * 設定からメディアの操作を作る。
 * - GitHub: `settings.token` で読む（`GithubRemote` と同じリクエストの組み立て）。メディアリポは
 *   `{getSyncTarget(settings).repoName}-media`（保存値が URL でも `owner/repo`）
 * - GitLab: `settings.gitlabToken` で読む。メディアリポは同じ namespace の `{project}-media`
 * - 認識できない設定は GitHub 版（今までと同じ。上の層は `isMediaConfigured` で先に止める）
 */
export function createMediaRemote(settings: MediaSettings): MediaRemote
/** URL から読んだ同期先の操作を作る（設定のリポを持たない）。トークンはその同期先のもの */
export function createMediaRemote(settings: MediaSettings, provider: MediaProvider): MediaFileRemote
export function createMediaRemote(
  settings: MediaSettings,
  provider?: MediaProvider
): MediaRemote | MediaFileRemote {
  if (provider === 'gitlab') return new GitLabMediaFiles(settings.gitlabToken ?? '')
  if (provider === 'github') return new GithubMediaFiles(createHostingProvider(settings))
  const target = getSyncTarget(settings)
  if (target.provider === 'gitlab') {
    return new GitLabMedia(getSyncTarget(settings).repoName, target.token)
  }
  return new GithubMedia(createHostingProvider(settings), () => getSyncTarget(settings).repoName)
}
