/**
 * Push のテスト（`push-parity.test.ts`・`push-gitlab.test.ts`）が共有する `vi.mock` の工場関数（#381 / #360 PR 9）。
 *
 * PR 11 まで `parseSyncUrl` が GitLab の URL を認識しなかったので、同期先の判別（`getSyncTarget`・
 * `validateSyncSettings`）だけを GitLab を認識する版（`parseSyncUrlWith(value, true)`）に差し替える。
 * GitHub の設定の判別は元の関数のまま。PR 12a からは本物も GitLab を認識する（差し替えは残している）。
 *
 * `vi.mock` は巻き上げられるので、各テストファイルでは工場の中で動的 import して呼ぶ:
 * `vi.mock(path, async (orig) => (await import('./push-kit-mocks')).gitlabAwareSyncTarget(orig))`
 */
type SyncTargetModule = typeof import('../../../sync/sync-target')

export async function gitlabAwareSyncTarget(
  importOriginal: <T = unknown>() => Promise<T>
): Promise<SyncTargetModule> {
  const m = await importOriginal<SyncTargetModule>()
  type Source = Parameters<typeof m.getSyncTarget>[0]
  const getSyncTarget = (s: Source): ReturnType<typeof m.getSyncTarget> => {
    const parsed = m.parseSyncUrlWith(s.repoName ?? '', true)
    if (!('error' in parsed) && parsed.provider === 'gitlab') {
      return {
        provider: 'gitlab',
        host: parsed.host,
        token: s.gitlabToken ?? '',
        repoName: parsed.path,
        key: m.repoKeyOf(parsed.provider, parsed.host, parsed.path),
      }
    }
    return m.getSyncTarget(s)
  }
  const validateSyncSettings = (s: Source): ReturnType<typeof m.validateSyncSettings> => {
    const t = getSyncTarget(s)
    if (t.provider === 'gitlab') {
      return t.token ? { valid: true } : { valid: false, errorKey: 'github.tokenNotSet' }
    }
    return m.validateSyncSettings(s)
  }
  return { ...m, getSyncTarget, validateSyncSettings }
}
