/**
 * ホスティング層のエントリ（#360 第1段階）
 *
 * 現在は GitHub のみ。同期先の選択（設定・GitLab 実装）は第2段階以降。
 */
import type { Settings } from '../../types'
import { GitHubProvider } from './github-provider'
import type { HostingProvider } from './types'

export type { GetContentsOptions, HostingProvider, HostingRequest, RequestExtras } from './types'
export { GitHubProvider } from './github-provider'

/** トークンから HostingProvider を作る（第1段階は常に GitHub） */
export function createHostingProvider(settings: Pick<Settings, 'token'>): HostingProvider {
  return new GitHubProvider(settings.token)
}
