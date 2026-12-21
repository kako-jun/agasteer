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

  it('fetchCommitInfo が throw したらポーリングへ進む（追いつけば caught-up）', async () => {
    const { deps } = makeDeps({
      fetchCommitInfo: vi.fn(async () => {
        throw new Error('network')
      }),
      fetchHeadSha: vi.fn(async () => PUSH),
    })
    const outcome = await resolveStaleRefLag({
      remoteSha: PARENT,
      pushSha: PUSH,
      pushParentSha: PARENT,
      deps,
    })
    expect(outcome).toEqual({ kind: 'caught-up' })
  })

  it('fetchHeadSha が throw したら読めなかったものとして予算まで続け、unresolved', async () => {
    const { deps } = makeDeps({
      budgetMs: 3_000,
      pollIntervalMs: 1_000,
      fetchHeadSha: vi.fn(async () => {
        throw new Error('network')
      }),
    })
    const outcome = await resolveStaleRefLag({
      remoteSha: PARENT,
      pushSha: PUSH,
      pushParentSha: PARENT,
      deps,
    })
    expect(outcome).toEqual({ kind: 'unresolved' })
    // 予算 3 秒・間隔 1 秒: 読み直しは 2 回（3 回目の前に残り時間が尽きる）
    expect(deps.fetchHeadSha).toHaveBeenCalledTimes(2)
  })

  it('signal が実行前に中断済みなら、fetch を呼ばず unresolved', async () => {
    const controller = new AbortController()
    controller.abort()
    const { deps } = makeDeps({ signal: controller.signal })
    const outcome = await resolveStaleRefLag({
      remoteSha: PARENT,
      pushSha: PUSH,
      pushParentSha: PARENT,
      deps,
    })
    expect(outcome).toEqual({ kind: 'unresolved' })
    expect(deps.fetchCommitInfo).not.toHaveBeenCalled()
    expect(deps.fetchHeadSha).not.toHaveBeenCalled()
  })

  it('ポーリング中の sleep で signal が中断されたら、読み直さず unresolved', async () => {
    const controller = new AbortController()
    const { deps } = makeDeps({
      signal: controller.signal,
      sleep: async () => {
        controller.abort()
      },
    })
    const outcome = await resolveStaleRefLag({
      remoteSha: PARENT,
      pushSha: PUSH,
      pushParentSha: PARENT,
      deps,
    })
    expect(outcome).toEqual({ kind: 'unresolved' })
    expect(deps.fetchHeadSha).not.toHaveBeenCalled()
  })

  it('予算はコミット取得の時間も含めて開始から起算する（取得に 3 秒使えば残りは 2 秒）', async () => {
    let now = 0
    const sleeps: number[] = []
    const deps: RefLagDeps = {
      fetchHeadSha: vi.fn(async () => PARENT),
      fetchCommitInfo: vi.fn(async () => {
        now += 3_000
        return { kind: 'failed' as const }
      }),
      budgetMs: 5_000,
      pollIntervalMs: 2_000,
      sleep: async (ms) => {
        sleeps.push(ms)
        now += ms
      },
      now: () => now,
    }
    const outcome = await resolveStaleRefLag({
      remoteSha: PARENT,
      pushSha: PUSH,
      pushParentSha: PARENT,
      deps,
    })
    expect(outcome).toEqual({ kind: 'unresolved' })
    // 取得の後に起算し直していたら sleep 合計は 5_000 になる。開始起算なら 2_000 で打ち切る
    expect(sleeps.reduce((a, b) => a + b, 0)).toBe(2_000)
    expect(deps.fetchHeadSha).not.toHaveBeenCalled()
  })
})

describe('resolveStaleRefLag: 応答しない fetch でも予算で必ず戻る（実時計）', () => {
  // signal が切れるまで解決しない fetch（実 fetch がハングした状態の再現）。
  // 渡された signal が実際に効いていなければ、このテストは終わらない
  function hangingCommitInfo(capture: (s: AbortSignal | undefined) => void) {
    return vi.fn(
      (_sha: string, signal?: AbortSignal) =>
        new Promise<{ kind: 'ok' | 'failed'; parentSha?: string | null }>((_resolve, reject) => {
          capture(signal)
          signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        })
    )
  }
  function hangingHeadSha(capture: (s: AbortSignal | undefined) => void) {
    return vi.fn(
      (signal?: AbortSignal) =>
        new Promise<string | null>((_resolve, reject) => {
          capture(signal)
          signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        })
    )
  }

  function realDeps(overrides: Partial<RefLagDeps>): RefLagDeps {
    return {
      fetchHeadSha: vi.fn(async () => PARENT),
      fetchCommitInfo: vi.fn(async () => ({ kind: 'failed' as const })),
      budgetMs: 120,
      pollIntervalMs: 20,
      sleep: (ms) => new Promise<void>((r) => setTimeout(r, ms)),
      now: () => Date.now(),
      ...overrides,
    }
  }

  it('fetchCommitInfo が応答しなくても予算で unresolved（渡した signal が切れる）', async () => {
    let seenSignal: AbortSignal | undefined
    const deps = realDeps({
      fetchCommitInfo: hangingCommitInfo((s) => {
        seenSignal = s
      }),
    })
    const started = Date.now()
    const outcome = await resolveStaleRefLag({
      remoteSha: PARENT,
      pushSha: PUSH,
      pushParentSha: PARENT,
      deps,
    })
    expect(outcome).toEqual({ kind: 'unresolved' })
    expect(seenSignal?.aborted).toBe(true)
    expect(Date.now() - started).toBeLessThan(5_000)
  })

  it('ポーリングの fetchHeadSha が応答しなくても予算で unresolved', async () => {
    let seenSignal: AbortSignal | undefined
    const deps = realDeps({
      fetchHeadSha: hangingHeadSha((s) => {
        seenSignal = s
      }),
    })
    const started = Date.now()
    const outcome = await resolveStaleRefLag({
      remoteSha: PARENT,
      pushSha: PUSH,
      pushParentSha: PARENT,
      deps,
    })
    expect(outcome).toEqual({ kind: 'unresolved' })
    expect(seenSignal?.aborted).toBe(true)
    expect(Date.now() - started).toBeLessThan(5_000)
  })
})
