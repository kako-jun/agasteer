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

describe('checkStaleStatus: 一度も同期していない（SHA が null）', () => {
  it('空のリモートは up_to_date（最初の Push が通る）', async () => {
    mocks.fetchRemoteHeadSha.mockResolvedValue({ status: 'empty_repository' })
    expect(await checkStaleStatus(settings, null)).toEqual({ status: 'up_to_date' })
  })

  // T38 の現状: 中身のあるリモートでも up_to_date になる（#360 T38 で stale に直す）
  it('中身のあるリモートも up_to_date（今の挙動）', async () => {
    mocks.fetchRemoteHeadSha.mockResolvedValue({ status: 'success', commitSha: 'b' })
    expect(await checkStaleStatus(settings, null)).toEqual({ status: 'up_to_date' })
  })

  it('取得失敗は check_failed', async () => {
    mocks.fetchRemoteHeadSha.mockResolvedValue({ status: 'auth_error' })
    expect((await checkStaleStatus(settings, null)).status).toBe('check_failed')
  })
})
