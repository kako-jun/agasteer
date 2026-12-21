// #316: ref 追従遅れの再確認（resolveStaleRefLag）の単体テスト。
// 時計と sleep を差し替えて、予算・間隔・分岐を固定する。
import { describe, expect, it, vi } from 'vitest'
import { resolveStaleRefLag, type RefLagDeps } from './stale-ref-lag'

const PUSH = 'aaaaaaa1'
const PARENT = 'bbbbbbb2'
const UNKNOWN = 'ccccccc3'

function makeDeps(overrides: Partial<RefLagDeps> = {}): { deps: RefLagDeps; sleeps: number[] } {
  const sleeps: number[] = []
  let now = 0
  const deps: RefLagDeps = {
    fetchHeadSha: vi.fn(async () => PARENT),
    fetchCommitInfo: vi.fn(async () => ({ kind: 'failed' as const })),
    budgetMs: 40_000,
    pollIntervalMs: 2_000,
    sleep: async (ms) => {
      sleeps.push(ms)
      now += ms
    },
    now: () => now,
    ...overrides,
  }
  return { deps, sleeps }
}

describe('resolveStaleRefLag', () => {
  it('リモートが既知列（親）で、コミット取得で親が一致すれば confirmed-commit（待ちなし）', async () => {
    const { deps, sleeps } = makeDeps({
      fetchCommitInfo: vi.fn(async () => ({ kind: 'ok' as const, parentSha: PARENT })),
    })
    const outcome = await resolveStaleRefLag({
      remoteSha: PARENT,
      pushSha: PUSH,
      pushParentSha: PARENT,
      deps,
    })
    expect(outcome).toEqual({ kind: 'confirmed-commit' })
    expect(sleeps).toEqual([])
    expect(deps.fetchHeadSha).not.toHaveBeenCalled()
  })

  it('リモートが未知のコミットなら not-candidate（確認を省かず従来の stale へ。コミット取得もしない）', async () => {
    const { deps } = makeDeps()
    const outcome = await resolveStaleRefLag({
      remoteSha: UNKNOWN,
      pushSha: PUSH,
      pushParentSha: PARENT,
      deps,
    })
    expect(outcome).toEqual({ kind: 'not-candidate' })
    expect(deps.fetchCommitInfo).not.toHaveBeenCalled()
    expect(deps.fetchHeadSha).not.toHaveBeenCalled()
  })

  it('親 SHA が保持されていない（由来が弱い）場合は not-candidate', async () => {
    const { deps } = makeDeps()
    const outcome = await resolveStaleRefLag({
      remoteSha: PARENT,
      pushSha: PUSH,
      pushParentSha: null,
      deps,
    })
    expect(outcome).toEqual({ kind: 'not-candidate' })
  })

  it('コミット取得で親が一致しなければ正の確認とはしない（ポーリングへ進み、追いつけば caught-up）', async () => {
    const heads = [PARENT, PUSH]
    const { deps } = makeDeps({
      fetchCommitInfo: vi.fn(async () => ({ kind: 'ok' as const, parentSha: UNKNOWN })),
      fetchHeadSha: vi.fn(async () => heads.shift() ?? PUSH),
    })
    const outcome = await resolveStaleRefLag({
      remoteSha: PARENT,
      pushSha: PUSH,
      pushParentSha: PARENT,
      deps,
    })
    expect(outcome).toEqual({ kind: 'caught-up' })
  })

  it('ポーリング中に別の未知コミットへ進んでいたら advanced（その SHA を返す）', async () => {
    const { deps } = makeDeps({
      fetchHeadSha: vi.fn(async () => UNKNOWN),
    })
    const outcome = await resolveStaleRefLag({
      remoteSha: PARENT,
      pushSha: PUSH,
      pushParentSha: PARENT,
      deps,
    })
    expect(outcome).toEqual({ kind: 'advanced', remoteSha: UNKNOWN })
  })

  it('予算を超えても古いままなら unresolved（総予算を超えて待たない）', async () => {
    const { deps, sleeps } = makeDeps({ budgetMs: 5_000, pollIntervalMs: 2_000 })
    const outcome = await resolveStaleRefLag({
      remoteSha: PARENT,
      pushSha: PUSH,
      pushParentSha: PARENT,
      deps,
    })
    expect(outcome).toEqual({ kind: 'unresolved' })
    expect(sleeps.reduce((a, b) => a + b, 0)).toBe(5_000)
  })

  it('読み直しが失敗し続けても予算で打ち切り unresolved', async () => {
    const { deps } = makeDeps({
      budgetMs: 3_000,
      pollIntervalMs: 1_000,
      fetchHeadSha: vi.fn(async () => null),
    })
    const outcome = await resolveStaleRefLag({
      remoteSha: PARENT,
      pushSha: PUSH,
      pushParentSha: PARENT,
      deps,
    })
    expect(outcome).toEqual({ kind: 'unresolved' })
  })

  it('リモートが既に Push 成功 SHA 本体なら caught-up', async () => {
    const { deps } = makeDeps()
    const outcome = await resolveStaleRefLag({
      remoteSha: PUSH,
      pushSha: PUSH,
      pushParentSha: PARENT,
      deps,
    })
    expect(outcome).toEqual({ kind: 'caught-up' })
  })
})
