/**
 * バグレポート用診断ログ（#317）: ref PATCH 直後の読み直し確認
 *
 * github.ts の PATCH 直後に呼ばれ、ref を読み直して PATCH した SHA との一致を
 * 記録する。記録専用: 不一致でも失敗しても Push の成否には一切影響しない。
 * api 層の github.ts との循環 import を避けるため、依存は同期先の窓口（api/remote）のみ。
 * `api/remote/index.ts` の re-export 経由で GitHub 版（github-remote）も読み込まれるが、github.ts には依存しない。
 */
import type { Settings } from '../types'
import { createSyncRemote } from '../api/remote'
import { recordDiag } from './record'

/**
 * 同期先と、その同期先のトークン。設定をそのまま渡す（GitHub は `token`、GitLab は `gitlabToken` を
 * `getSyncTarget` が選ぶ。#384。以前はリポのパスと GitHub のトークンを渡していて、GitLab の設定では
 * GitHub への読み直しになっていた）
 */
export type RefVerificationSettings = Pick<Settings, 'repoName' | 'token'> &
  Partial<Pick<Settings, 'gitlabToken'>>

export async function recordRefVerification(
  settings: RefVerificationSettings,
  branch: string,
  pushedSha: string
): Promise<void> {
  try {
    const { httpStatus, refSha } = await createSyncRemote(settings).verifyHead(branch)
    recordDiag('ref-verify', {
      pushedSha,
      refSha,
      match: refSha === pushedSha,
      httpStatus,
    })
  } catch (e) {
    console.warn('diagnostics: ref verify failed', e)
  }
}
