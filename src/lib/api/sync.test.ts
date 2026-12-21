// #360 T38: checkStaleStatus（リモート HEAD と最後に同期したコミットの比較）。
// リモート HEAD の取得だけを差し替え、判定の分類を検証する。
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Settings } from '../types'

const mocks = vi.hoisted(() => ({ fetchRemoteHeadSha: vi.fn() }))

vi.mock('./github', () => ({
  fetchRemoteHeadSha: mocks.fetchRemoteHeadSha,
  pushAllWithTreeAPI: vi.fn(),
  pullFromGitHub: vi.fn(),
}))

const { checkStaleStatus } = await import('./sync')

const settings = { token: 't', repoName: 'o/r' } as Settings

beforeEach(() => {
  mocks.fetchRemoteHeadSha.mockReset()
})

describe('checkStaleStatus: 最後に同期したコミットがある', () => {
  it('リモート HEAD が同じなら up_to_date', async () => {
    mocks.fetchRemoteHeadSha.mockResolvedValue({ status: 'success', commitSha: 'a' })
    expect(await checkStaleStatus(settings, 'a')).toEqual({ status: 'up_to_date' })
  })

  it('リモート HEAD が違えば stale（両方の SHA を返す）', async () => {
    mocks.fetchRemoteHeadSha.mockResolvedValue({ status: 'success', commitSha: 'b' })
    expect(await checkStaleStatus(settings, 'a')).toEqual({
      status: 'stale',
      remoteCommitSha: 'b',
      localCommitSha: 'a',
    })
  })

  it('空のリモートは up_to_date', async () => {
    mocks.fetchRemoteHeadSha.mockResolvedValue({ status: 'empty_repository' })
    expect(await checkStaleStatus(settings, 'a')).toEqual({ status: 'up_to_date' })
  })

  it('取得失敗は check_failed（理由を添える）', async () => {
    const failure = { status: 'network_error' }
    mocks.fetchRemoteHeadSha.mockResolvedValue(failure)
    expect(await checkStaleStatus(settings, 'a')).toEqual({
      status: 'check_failed',
      reason: failure,
    })
  })
})

describe('checkStaleStatus: #316 ref 追従遅れ（由来が Push 成功のときだけ渡される lag 文脈）', () => {
  const lag = { pushSha: 'push-sha', pushParentSha: 'parent-sha' }
  // 時計は sleep でだけ進む（実時計と同じく、now() の呼び出し回数では進まない）。
  // 呼び出し回数で進む時計だと、予算チェックの回数を変えただけで結果が変わってしまう
  const instantDeps = (() => {
    let t = 0
    return {
      budgetMs: 3_000,
      pollIntervalMs: 1_000,
      sleep: async (ms: number) => {
        t += ms
      },
      now: () => t,
    }
  })()

  it('コミット取得で Push 成功 SHA の実在と親が確認できれば up_to_date', async () => {
    mocks.fetchRemoteHeadSha.mockResolvedValue({ status: 'success', commitSha: 'parent-sha' })
    const result = await checkStaleStatus(settings, 'push-sha', {
      lag,
      deps: {
        ...instantDeps,
        fetchCommitInfo: async () => ({ kind: 'ok', parentSha: 'parent-sha' }),
        fetchHeadSha: async () => 'parent-sha',
      },
    })
    expect(result).toEqual({ status: 'up_to_date' })
  })

  it('リモートが未知のコミットなら再確認せず従来の stale', async () => {
    mocks.fetchRemoteHeadSha.mockResolvedValue({ status: 'success', commitSha: 'other-sha' })
    const fetchCommitInfo = vi.fn(async () => ({ kind: 'failed' as const }))
    const result = await checkStaleStatus(settings, 'push-sha', {
      lag,
      deps: { ...instantDeps, fetchCommitInfo, fetchHeadSha: async () => 'other-sha' },
    })
    expect(result).toEqual({
      status: 'stale',
      remoteCommitSha: 'other-sha',
      localCommitSha: 'push-sha',
    })
    expect(fetchCommitInfo).not.toHaveBeenCalled()
  })

  it('予算内に追いつかなければ stale ではなく check_failed（安全に中止）', async () => {
    mocks.fetchRemoteHeadSha.mockResolvedValue({ status: 'success', commitSha: 'parent-sha' })
    const result = await checkStaleStatus(settings, 'push-sha', {
      lag,
      deps: {
        ...instantDeps,
        fetchCommitInfo: async () => ({ kind: 'failed' }),
        fetchHeadSha: async () => 'parent-sha',
      },
    })
    expect(result.status).toBe('check_failed')
  })

  it('ポーリング中に別の未知コミットへ進んだら、その SHA で stale', async () => {
    mocks.fetchRemoteHeadSha.mockResolvedValue({ status: 'success', commitSha: 'parent-sha' })
    const result = await checkStaleStatus(settings, 'push-sha', {
      lag,
      deps: {
        ...instantDeps,
        fetchCommitInfo: async () => ({ kind: 'failed' }),
        fetchHeadSha: async () => 'other-sha',
      },
    })
    expect(result).toEqual({
      status: 'stale',
      remoteCommitSha: 'other-sha',
      localCommitSha: 'push-sha',
    })
  })

  it('signal は初回 HEAD 取得と再確認の fetch に貫通する', async () => {
    mocks.fetchRemoteHeadSha.mockResolvedValue({ status: 'success', commitSha: 'parent-sha' })
    const controller = new AbortController()
    const fetchCommitInfo = vi.fn(async (_sha: string, _signal?: AbortSignal) => ({
      kind: 'failed' as const,
    }))
    const fetchHeadSha = vi.fn(async (_signal?: AbortSignal) => 'parent-sha')
    const result = await checkStaleStatus(settings, 'push-sha', {
      lag,
      signal: controller.signal,
      deps: { ...instantDeps, fetchCommitInfo, fetchHeadSha },
    })
    expect(result.status).toBe('check_failed')
    // 初回 HEAD 取得（fetchRemoteHeadSha は signal 引数をサポート済み）
    expect(mocks.fetchRemoteHeadSha).toHaveBeenCalledWith(settings, controller.signal)
    // 再確認側の fetch にも、呼び出し側の signal を合成した signal が渡る
    const commitSignal = fetchCommitInfo.mock.calls[0][1]
    expect(commitSignal).toBeInstanceOf(AbortSignal)
    expect(commitSignal).not.toBe(controller.signal)
    const headSignal = fetchHeadSha.mock.calls[0][0]
    expect(headSignal).toBeInstanceOf(AbortSignal)
  })

  it('onLagRecheck は遅れ候補のときだけ 1 回呼ばれる', async () => {
    const onLagRecheck = vi.fn()
    mocks.fetchRemoteHeadSha.mockResolvedValue({ status: 'success', commitSha: 'parent-sha' })
    await checkStaleStatus(settings, 'push-sha', {
      lag,
      onLagRecheck,
      deps: {
        ...instantDeps,
        fetchCommitInfo: async () => ({ kind: 'ok', parentSha: 'parent-sha' }),
        fetchHeadSha: async () => 'parent-sha',
      },
    })
    expect(onLagRecheck).toHaveBeenCalledTimes(1)

    // 未知のコミット（候補でない）ときは呼ばれない
    onLagRecheck.mockClear()
    mocks.fetchRemoteHeadSha.mockResolvedValue({ status: 'success', commitSha: 'other-sha' })
    await checkStaleStatus(settings, 'push-sha', {
      lag,
      onLagRecheck,
      deps: { ...instantDeps, fetchCommitInfo: async () => ({ kind: 'failed' }) },
    })
    expect(onLagRecheck).not.toHaveBeenCalled()
  })

  it('lag 文脈の pushSha が保持 SHA と一致しない場合は救済しない', async () => {
    mocks.fetchRemoteHeadSha.mockResolvedValue({ status: 'success', commitSha: 'parent-sha' })
    const result = await checkStaleStatus(settings, 'push-sha', {
      lag: { pushSha: 'someone-else', pushParentSha: 'parent-sha' },
      deps: {
        ...instantDeps,
        fetchCommitInfo: async () => ({ kind: 'ok', parentSha: 'parent-sha' }),
        fetchHeadSha: async () => 'parent-sha',
      },
    })
    expect(result).toEqual({
      status: 'stale',
      remoteCommitSha: 'parent-sha',
      localCommitSha: 'push-sha',
    })
  })
})

describe('checkStaleStatus: 一度も同期していない（SHA が null）', () => {
  it('空のリモートは up_to_date（最初の Push が通る）', async () => {
    mocks.fetchRemoteHeadSha.mockResolvedValue({ status: 'empty_repository' })
    expect(await checkStaleStatus(settings, null)).toEqual({ status: 'up_to_date' })
  })

  // 中身のあるリモートは stale（一度も同期していないので、Push の前にまず Pull が要る）
  it.each([null, ''])(
    '中身のあるリモート（SHA=%j）は stale、localCommitSha は null',
    async (sha) => {
      mocks.fetchRemoteHeadSha.mockResolvedValue({ status: 'success', commitSha: 'b' })
      expect(await checkStaleStatus(settings, sha)).toEqual({
        status: 'stale',
        remoteCommitSha: 'b',
        localCommitSha: null,
      })
    }
  )

  it('取得失敗は check_failed', async () => {
    mocks.fetchRemoteHeadSha.mockResolvedValue({ status: 'auth_error' })
    expect((await checkStaleStatus(settings, null)).status).toBe('check_failed')
  })
})
