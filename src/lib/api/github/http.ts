/**
 * 同期の並列ワーカー・設定検証（GitHub 設定）
 *
 * Contents API の fetch は `api/remote/github-remote.ts` に移した（#377）。
 */

import type { Settings } from '../../types'

/**
 * 複数アイテムを並列上限付きで処理する
 * worker が null を返した要素は結果から除外する
 */
export async function runWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R | null>
): Promise<R[]> {
  const results: R[] = []
  let index = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const currentIndex = index++
      if (currentIndex >= items.length) break
      const item = items[currentIndex]
      const result = await worker(item, currentIndex)
      if (result !== null) {
        results.push(result)
      }
    }
  })
  await Promise.all(workers)
  return results
}

/**
 * GitHub設定を検証
 * @returns valid: true または valid: false と i18nキー
 */
export function validateGitHubSettings(settings: Settings): { valid: boolean; errorKey?: string } {
  if (!settings.token) {
    return { valid: false, errorKey: 'github.tokenNotSet' }
  }
  if (!settings.repoName || !settings.repoName.includes('/')) {
    return { valid: false, errorKey: 'github.invalidRepoName' }
  }
  return { valid: true }
}
