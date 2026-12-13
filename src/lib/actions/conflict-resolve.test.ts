// #321: 競合の全経路（stale-push / pull-dirty / startup-dirty / push-hang）が
// 同じ resolveConflict（比較 → 自動マージ、できなければダイアログ）を通ることを検証する。
// 実際の showConflictDialog を通し、比較・反映（conflict-merge）と choiceAsync だけを差し替える。
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Settings, StaleCheckResult } from '../types'

const lastKnownCommitSha = { value: 'base-sha' as string | null }
const mocks = vi.hoisted(() => ({
  fetchRemotePushCount: vi.fn(),
  choiceAsync: vi.fn(),
  analyzeConflictMerge: vi.fn(),
  applyConflictMerge: vi.fn(),
  toast: vi.fn(),
  executeStaleCheck: vi.fn(),
  recordDiag: vi.fn(),
}))

vi.mock('../stores', () => ({
  lastKnownCommitSha,
  executeStaleCheck: mocks.executeStaleCheck,
}))
vi.mock('../api', () => ({ fetchRemotePushCount: mocks.fetchRemotePushCount }))
vi.mock('../ui', () => ({ choiceAsync: mocks.choiceAsync, showPullToast: mocks.toast }))
vi.mock('../ui/icons', () => ({
  syncIcons: () => ({ pull: 'PULL_ICON', push: 'PUSH_ICON' }),
}))
vi.mock('../diagnostics/record', () => ({ recordDiag: mocks.recordDiag }))
vi.mock('./conflict-merge', () => ({
  analyzeConflictMerge: mocks.analyzeConflictMerge,
  applyConflictMerge: mocks.applyConflictMerge,
}))
vi.mock('../i18n', () => ({
  _: {
    subscribe(run: (t: (key: string, o?: { values?: object }) => string) => void) {
      // 理由は値として埋め込まれるので、値もそのまま出す
      run((key, o) => (o?.values ? `${key}${Object.values(o.values).join(',')}` : key))
      return () => {}
    },
  },
}))

const { resolveConflict, isResolvingConflict } = await import('./conflict-resolve')

const settings = { repoName: 'o/r' } as Settings
const stale: StaleCheckResult = {
  status: 'stale',
  localCommitSha: 'base-sha',
  remoteCommitSha: 'remote-sha',
}
const plan = { remoteSha: 'remote-sha', changesLocal: true }
const mergeable = { status: 'mergeable', plan }

const KINDS = ['stale-push', 'pull-dirty', 'startup-dirty', 'push-hang'] as const

function run(
  kind: (typeof KINDS)[number],
  extra: { attempts?: { used: number }; unattended?: boolean } = {}
) {
  return resolveConflict({
    kind,
    staleResult: stale,
    localPushCount: 1,
    settings,
    disablePush: kind === 'startup-dirty',
    ...extra,
  })
}

const conflicts = { status: 'conflicts', conflicts: [] }
/** 変化し続ける。上限が壊れたときに無限ループでなく回数の失敗になるよう、10 回で打ち切る */
function changesForever() {
  let calls = 0
  mocks.applyConflictMerge.mockImplementation(async () =>
    ++calls > 10 ? { status: 'applied' } : { status: 'changed', side: 'local' }
  )
}
const values = () => mocks.choiceAsync.mock.calls[0][1].map((o: { value: string }) => o.value)

beforeEach(async () => {
  vi.clearAllMocks()
  mocks.fetchRemotePushCount.mockResolvedValue({ status: 'success', pushCount: 1 })
  mocks.analyzeConflictMerge.mockReset().mockResolvedValue(mergeable)
  mocks.applyConflictMerge.mockReset().mockResolvedValue({ status: 'applied' })
  mocks.executeStaleCheck.mockResolvedValue(stale)
  mocks.choiceAsync.mockReset().mockResolvedValue('cancel')
  // 直前の反映失敗の記憶を消す（成功で忘れる）
  await run('stale-push')
  vi.clearAllMocks()
})

describe('resolveConflict: 全経路で同じ比較 → 自動マージ', () => {
  it.each(KINDS)('%s: マージ可能なら聞かずに反映し、通知して merged', async (kind) => {
    expect(await run(kind)).toBe('merged')

    expect(mocks.analyzeConflictMerge).toHaveBeenCalledWith(stale, settings)
    expect(mocks.applyConflictMerge).toHaveBeenCalledWith(plan, settings)
    expect(mocks.choiceAsync).not.toHaveBeenCalled()
    expect(mocks.toast).toHaveBeenCalledExactlyOnceWith('modal.mergeDone', 'success')
    expect(mocks.recordDiag).toHaveBeenCalledWith('auto-merge', {
      dialogKind: kind,
      result: 'applied',
    })
  })

  it.each(KINDS)('%s: 判定不能なら理由を本文に出して聞く', async (kind) => {
    mocks.analyzeConflictMerge.mockResolvedValue({ status: 'unavailable', reason: 'timeout' })

    expect(await run(kind)).toBe('cancel')

    expect(mocks.choiceAsync.mock.calls[0][0]).toContain('modal.mergeUnavailable')
    expect(values()).toEqual(
      kind === 'startup-dirty' ? ['pull', 'cancel'] : ['pull', 'push', 'cancel']
    )
    expect(mocks.applyConflictMerge).not.toHaveBeenCalled()
  })

  it.each(KINDS)('%s: 競合ならダイアログで聞き、反映しない', async (kind) => {
    mocks.analyzeConflictMerge.mockResolvedValue(conflicts)
    expect(await run(kind)).toBe('cancel')
    expect(mocks.choiceAsync).toHaveBeenCalledTimes(1)
    expect(mocks.applyConflictMerge).not.toHaveBeenCalled()
  })

  it('比較後に変化していたら、stale 判定からやり直して聞かずに反映する', async () => {
    const newer = { ...stale, remoteCommitSha: 'newer-sha' }
    mocks.executeStaleCheck.mockResolvedValue(newer)
    mocks.applyConflictMerge.mockResolvedValueOnce({ status: 'changed', side: 'remote' })

    expect(await run('pull-dirty')).toBe('merged')

    expect(mocks.executeStaleCheck).toHaveBeenCalledExactlyOnceWith(settings, 'base-sha')
    expect(mocks.analyzeConflictMerge).toHaveBeenLastCalledWith(newer, settings)
    expect(mocks.choiceAsync).not.toHaveBeenCalled()
    expect(mocks.toast).toHaveBeenCalledExactlyOnceWith('modal.mergeDone', 'success')
  })

  // #360 T37: やり直した判定が check_failed なら、stale-push でも「Push で上書き」を出さない
  it('やり直した判定が check_failed なら、stale-push のダイアログに Push が出ない', async () => {
    mocks.executeStaleCheck.mockResolvedValue({
      status: 'check_failed',
      reason: { status: 'network_error' },
    })
    mocks.applyConflictMerge.mockResolvedValueOnce({ status: 'changed', side: 'remote' })
    mocks.analyzeConflictMerge
      .mockResolvedValueOnce(mergeable)
      .mockResolvedValueOnce({ status: 'unavailable', reason: 'remoteStateUnknown' })
    mocks.choiceAsync.mockResolvedValue('push')

    expect(await run('stale-push')).toBe('cancel')
    expect(values()).toEqual(['pull', 'cancel'])
  })

  // #360 T38: 一度も同期していない（stale・localCommitSha=null）なら、どの経路でも Push を出さない
  it.each(KINDS)(
    '一度も同期していない stale × %s: 自動で反映できないとき Push が出ない',
    async (kind) => {
      mocks.analyzeConflictMerge.mockResolvedValue({
        status: 'unavailable',
        reason: 'baseUnavailable',
      })
      mocks.choiceAsync.mockResolvedValue('push')
      const result = await resolveConflict({
        kind,
        staleResult: { status: 'stale', localCommitSha: null, remoteCommitSha: 'remote-sha' },
        localPushCount: 1,
        settings,
      })
      expect(result).toBe('cancel')
      expect(values()).toEqual(['pull', 'cancel'])
    }
  )

  // T38 と T27 の整合: 基準が取れない（baseUnavailable）なら、衝突箇所が分からないので従来どおり全上書きの Pull
  it.each(['pull-dirty', 'startup-dirty'] as const)(
    '一度も同期していない stale × %s: 基準が無ければ「Pull で上書き」は従来どおり pull（全部上書き）',
    async (kind) => {
      const never: StaleCheckResult = {
        status: 'stale',
        localCommitSha: null,
        remoteCommitSha: 'remote-sha',
      }
      mocks.executeStaleCheck.mockResolvedValue(never)
      mocks.analyzeConflictMerge.mockResolvedValue({
        status: 'unavailable',
        reason: 'baseUnavailable',
      })
      mocks.choiceAsync.mockResolvedValue('pull')
      const result = await resolveConflict({
        kind,
        staleResult: never,
        localPushCount: 1,
        settings,
      })
      expect(result).toBe('pull')
      expect(values()).toEqual(['pull', 'cancel'])
    }
  )

  it('一度も同期していない stale でも、自動マージできれば反映する', async () => {
    expect(
      await resolveConflict({
        kind: 'stale-push',
        staleResult: { status: 'stale', localCommitSha: null, remoteCommitSha: 'remote-sha' },
        localPushCount: 1,
        settings,
      })
    ).toBe('merged')
  })

  it('同期済み（SHA あり）の stale は、今までどおり Push が出る', async () => {
    mocks.analyzeConflictMerge.mockResolvedValue(conflicts)
    mocks.choiceAsync.mockResolvedValue('push')
    expect(await run('stale-push')).toBe('push')
    expect(values()).toEqual(['pull', 'push', 'cancel'])
  })

  // #399: 直前の確認で「Push」を選び済みの Push は、同じリモート HEAD なら聞き直さない
  describe('presetPushForRemoteSha (#399)', () => {
    const preset = (sha: string, kind: (typeof KINDS)[number] = 'stale-push') =>
      resolveConflict({
        kind,
        staleResult: stale,
        localPushCount: 1,
        settings,
        presetPushForRemoteSha: sha,
      })

    it('競合で、同じリモート HEAD なら聞かずに push', async () => {
      mocks.analyzeConflictMerge.mockResolvedValue(conflicts)
      expect(await preset('remote-sha')).toBe('push')
      expect(mocks.choiceAsync).not.toHaveBeenCalled()
    })

    it('リモート HEAD が違えば（さらに進んでいれば）従来どおり聞く', async () => {
      mocks.analyzeConflictMerge.mockResolvedValue(conflicts)
      expect(await preset('older-sha')).toBe('cancel')
      expect(mocks.choiceAsync).toHaveBeenCalledTimes(1)
    })

    it('自動マージできるなら、印があってもマージする', async () => {
      expect(await preset('remote-sha')).toBe('merged')
      expect(mocks.applyConflictMerge).toHaveBeenCalled()
      expect(mocks.choiceAsync).not.toHaveBeenCalled()
    })

    it('Push を出せない状態（一度も同期していない stale）では効かず、聞く', async () => {
      mocks.analyzeConflictMerge.mockResolvedValue(conflicts)
      const neverSynced = { ...stale, localCommitSha: null }
      expect(
        await resolveConflict({
          kind: 'stale-push',
          staleResult: neverSynced as StaleCheckResult,
          localPushCount: 1,
          settings,
          presetPushForRemoteSha: 'remote-sha',
        })
      ).toBe('cancel')
      expect(mocks.choiceAsync).toHaveBeenCalledTimes(1)
    })

    it('check_failed（リモートの状態が取れない）では効かず、聞く（stale でない）', async () => {
      mocks.analyzeConflictMerge.mockResolvedValue(conflicts)
      expect(
        await resolveConflict({
          kind: 'stale-push',
          staleResult: { status: 'check_failed' } as StaleCheckResult,
          localPushCount: 1,
          settings,
          presetPushForRemoteSha: 'remote-sha',
        })
      ).toBe('cancel')
      expect(mocks.choiceAsync).toHaveBeenCalledTimes(1)
    })

    it('shownRemoteSha: 比較のやり直しで変わった後の、ダイアログに見せた最新の HEAD が入る', async () => {
      const newer = { ...stale, remoteCommitSha: 'newer-sha' }
      mocks.executeStaleCheck.mockResolvedValue(newer)
      mocks.applyConflictMerge.mockResolvedValueOnce({ status: 'changed', side: 'remote' })
      mocks.analyzeConflictMerge.mockResolvedValueOnce(mergeable).mockResolvedValueOnce(conflicts)
      mocks.choiceAsync.mockResolvedValue('push')
      const shown: { value?: string } = {}

      await resolveConflict({
        kind: 'pull-dirty',
        staleResult: stale,
        localPushCount: 1,
        settings,
        shownRemoteSha: shown,
      })

      expect(shown.value).toBe('newer-sha')
      // その値を印にした Push は、同じ HEAD なら聞き直さない。元の HEAD の印では聞く（見ていない内容は上書きしない）
      mocks.analyzeConflictMerge.mockReset().mockResolvedValue(conflicts)
      mocks.choiceAsync.mockClear()
      expect(
        await resolveConflict({
          kind: 'stale-push',
          staleResult: newer,
          localPushCount: 1,
          settings,
          presetPushForRemoteSha: shown.value,
        })
      ).toBe('push')
      expect(mocks.choiceAsync).not.toHaveBeenCalled()
      mocks.choiceAsync.mockResolvedValue('cancel')
      expect(
        await resolveConflict({
          kind: 'stale-push',
          staleResult: newer,
          localPushCount: 1,
          settings,
          presetPushForRemoteSha: 'remote-sha',
        })
      ).toBe('cancel')
      expect(mocks.choiceAsync).toHaveBeenCalledTimes(1)
    })

    it('印が無ければ従来どおり聞く', async () => {
      mocks.analyzeConflictMerge.mockResolvedValue(conflicts)
      expect(await run('stale-push')).toBe('cancel')
      expect(mocks.choiceAsync).toHaveBeenCalledTimes(1)
    })
  })

  it('やり直した比較が競合になれば、その結果でダイアログを出す', async () => {
    mocks.applyConflictMerge.mockResolvedValueOnce({ status: 'changed', side: 'local' })
    mocks.analyzeConflictMerge.mockResolvedValueOnce(mergeable).mockResolvedValueOnce(conflicts)
    expect(await run('stale-push')).toBe('cancel')
    expect(mocks.choiceAsync.mock.calls[0][0]).toContain('modal.mergeConflicts')
  })

  it.each(KINDS)('%s: 変化し続けても上限で止まり、理由つきのダイアログに戻る', async (kind) => {
    changesForever()

    expect(await run(kind)).toBe('cancel')

    expect(mocks.applyConflictMerge).toHaveBeenCalledTimes(3)
    expect(mocks.analyzeConflictMerge).toHaveBeenCalledTimes(4)
    expect(mocks.choiceAsync).toHaveBeenCalledTimes(1)
    expect(mocks.choiceAsync.mock.calls[0][0]).toContain('modal.mergeReason.keepsChanging')
    expect(values()).not.toContain('merge')
    expect(mocks.toast).not.toHaveBeenCalled()
  })

  it('反映後の再 Push を重ねた回数も上限に数え、使った回数を呼び出し元へ返す', async () => {
    changesForever()
    const almost = { used: 2 }
    await run('stale-push', { attempts: almost })
    expect(mocks.applyConflictMerge).toHaveBeenCalledTimes(1)
    expect(almost.used).toBe(3)

    vi.clearAllMocks()
    expect(await run('stale-push', { attempts: { used: 3 } })).toBe('cancel')
    expect(mocks.applyConflictMerge).not.toHaveBeenCalled()
    expect(mocks.choiceAsync.mock.calls[0][0]).toContain('modal.mergeReason.keepsChanging')
  })

  it('比較のやり直しも使った回数に数える', async () => {
    const attempts = { used: 0 }
    mocks.applyConflictMerge.mockResolvedValueOnce({ status: 'changed', side: 'remote' })
    expect(await run('stale-push', { attempts })).toBe('merged')
    expect(attempts.used).toBe(2)
  })

  it('リモートから取り込むものが無い反映は、通知しない', async () => {
    mocks.analyzeConflictMerge.mockResolvedValue({
      status: 'mergeable',
      plan: { ...plan, changesLocal: false },
    })
    expect(await run('startup-dirty')).toBe('merged')
    expect(mocks.toast).not.toHaveBeenCalled()
  })

  it.each([
    ['save', 'modal.mergeSaveFailed'],
    ['remote', 'modal.mergeApplyFailed'],
  ])('反映失敗(%s)は聞かず、理由を知らせて mergeFailed', async (reason, message) => {
    mocks.applyConflictMerge.mockResolvedValue({ status: 'failed', reason })
    expect(await run('push-hang')).toBe('mergeFailed')
    expect(mocks.toast).toHaveBeenCalledExactlyOnceWith(message, 'error')
    expect(mocks.choiceAsync).not.toHaveBeenCalled()
    expect(mocks.executeStaleCheck).not.toHaveBeenCalled()
  })

  it('無人の自動 Push は同じ失敗の通知を繰り返さない。手動は毎回知らせ、成功で忘れる', async () => {
    mocks.applyConflictMerge.mockResolvedValue({ status: 'failed', reason: 'save' })
    for (let i = 0; i < 3; i++) await run('stale-push', { unattended: true })
    expect(mocks.toast).toHaveBeenCalledTimes(1)

    await run('stale-push')
    expect(mocks.toast).toHaveBeenCalledTimes(2)

    // 理由が変われば知らせる
    mocks.applyConflictMerge.mockResolvedValue({ status: 'failed', reason: 'remote' })
    await run('stale-push', { unattended: true })
    expect(mocks.toast).toHaveBeenCalledTimes(3)

    // 成功を挟めば、同じ失敗もまた知らせる
    mocks.applyConflictMerge.mockResolvedValueOnce({ status: 'applied' })
    await run('stale-push', { unattended: true })
    await run('stale-push', { unattended: true })
    expect(mocks.toast).toHaveBeenCalledTimes(5)
  })

  it('ダイアログの選択はそのまま返す（null は cancel、startup の push は返さない）', async () => {
    mocks.analyzeConflictMerge.mockResolvedValue(conflicts)
    mocks.choiceAsync.mockResolvedValueOnce('pull')
    expect(await run('push-hang')).toBe('pull')
    mocks.choiceAsync.mockResolvedValueOnce('push')
    expect(await run('push-hang')).toBe('push')
    mocks.choiceAsync.mockResolvedValueOnce(null)
    expect(await run('stale-push')).toBe('cancel')
    mocks.choiceAsync.mockResolvedValueOnce('push')
    expect(await run('startup-dirty')).toBe('cancel')
  })

  // #360 T27: 「Pull で上書き」は pull-dirty / startup-dirty だけ、衝突した最小範囲だけをリモートにする
  describe('Pull で上書き: 衝突した範囲だけリモートに (#360 T27)', () => {
    const DIRTY = ['pull-dirty', 'startup-dirty'] as const
    const partialPlan = { remoteSha: 'remote-sha', changesLocal: true, overwritten: 2 }
    const newer = { ...stale, remoteCommitSha: 'newer-sha' }

    /** 1回目（ダイアログ前）は競合、「Pull で上書き」後の比較（preferRemote）は計画を返す */
    function arrange(second: unknown = { status: 'mergeable', plan: partialPlan }) {
      mocks.analyzeConflictMerge.mockImplementation(async (_s, _set, opts) =>
        opts?.preferRemote ? second : conflicts
      )
      mocks.choiceAsync.mockResolvedValueOnce('pull')
      mocks.executeStaleCheck.mockResolvedValue(newer)
    }

    it.each(DIRTY)(
      '%s: 選んだ時点で比べ直し、反映して merged（全部上書きの Pull に進まない）',
      async (kind) => {
        arrange()
        expect(await run(kind)).toBe('merged')
        expect(mocks.executeStaleCheck).toHaveBeenCalledWith(settings, 'base-sha')
        expect(mocks.analyzeConflictMerge).toHaveBeenLastCalledWith(newer, settings, {
          preferRemote: true,
        })
        expect(mocks.applyConflictMerge).toHaveBeenCalledWith(partialPlan, settings)
        expect(mocks.toast).toHaveBeenCalledExactlyOnceWith('modal.pullOverwriteDone2', 'success')
        expect(mocks.recordDiag).toHaveBeenCalledWith('auto-merge', {
          dialogKind: kind,
          result: 'applied',
        })
      }
    )

    it.each(DIRTY)(
      '%s: 競合を見せたのに比べ直しで比較できなくなったら、全部上書きに落とさず mergeFailed（手元を残す）',
      async (kind) => {
        for (const reason of ['rateLimited', 'timeout', 'remoteUnavailable', 'failed']) {
          vi.clearAllMocks()
          arrange({ status: 'unavailable', reason })
          expect(await run(kind)).toBe('mergeFailed')
          expect(mocks.applyConflictMerge).not.toHaveBeenCalled()
          expect(mocks.toast).toHaveBeenCalledExactlyOnceWith(
            'modal.pullOverwriteUnavailable',
            'error'
          )
        }
      }
    )

    it.each(DIRTY)(
      '%s: 反映前に変わって比べ直したら比較できなくなった場合も、mergeFailed',
      async (kind) => {
        arrange()
        mocks.analyzeConflictMerge.mockImplementation(async (_s, _set, opts) =>
          opts?.preferRemote
            ? mocks.analyzeConflictMerge.mock.calls.filter((c) => c[2]?.preferRemote).length === 1
              ? { status: 'mergeable', plan: partialPlan }
              : { status: 'unavailable', reason: 'rateLimited' }
            : conflicts
        )
        mocks.applyConflictMerge.mockResolvedValueOnce({ status: 'changed', side: 'remote' })
        expect(await run(kind)).toBe('mergeFailed')
        expect(mocks.toast).toHaveBeenCalledExactlyOnceWith(
          'modal.pullOverwriteUnavailable',
          'error'
        )
      }
    )

    it.each(DIRTY)(
      '%s: ダイアログ自体が判定不能（全部上書きと伝えた）なら、比べ直しが判定不能でも pull（全部上書き）',
      async (kind) => {
        mocks.analyzeConflictMerge.mockResolvedValue({
          status: 'unavailable',
          reason: 'baseUnavailable',
        })
        mocks.choiceAsync.mockResolvedValueOnce('pull')
        expect(await run(kind)).toBe('pull')
        expect(mocks.applyConflictMerge).not.toHaveBeenCalled()
        expect(mocks.toast).not.toHaveBeenCalled()
      }
    )

    it.each(DIRTY)(
      '%s: 試行上限（keepsChanging）で出したダイアログからの選択も、比較不能なら全部上書きに落とさない',
      async (kind) => {
        changesForever()
        mocks.executeStaleCheck.mockResolvedValue(stale)
        let preferCalls = 0
        mocks.analyzeConflictMerge.mockImplementation(async (_s, _set, opts) =>
          opts?.preferRemote
            ? ++preferCalls && { status: 'unavailable', reason: 'timeout' }
            : mergeable
        )
        mocks.choiceAsync.mockResolvedValueOnce('pull')
        expect(await run(kind)).toBe('mergeFailed')
        expect(mocks.toast).toHaveBeenCalledWith('modal.pullOverwriteUnavailable', 'error')
      }
    )

    it('比べ直したら重なりが無かった（overwritten=0。並び順だけの食い違いを含む）なら、その旨の通知', async () => {
      arrange({ status: 'mergeable', plan: { ...partialPlan, overwritten: 0 } })
      expect(await run('pull-dirty')).toBe('merged')
      expect(mocks.toast).toHaveBeenCalledExactlyOnceWith('modal.pullOverwriteNoOverlap', 'success')
    })

    it('反映前にリモート/手元が変わったら、比べ直してもう一度反映する', async () => {
      arrange()
      mocks.applyConflictMerge.mockResolvedValueOnce({ status: 'changed', side: 'remote' })
      expect(await run('pull-dirty')).toBe('merged')
      expect(mocks.analyzeConflictMerge).toHaveBeenCalledTimes(3)
      expect(mocks.executeStaleCheck).toHaveBeenCalledTimes(2)
    })

    it('変わり続けたら上限で止め、手元を消さずに mergeFailed', async () => {
      arrange()
      changesForever()
      expect(await run('pull-dirty')).toBe('mergeFailed')
      expect(mocks.applyConflictMerge).toHaveBeenCalledTimes(3)
      expect(mocks.toast).toHaveBeenCalledExactlyOnceWith('modal.mergeApplyFailed', 'error')
    })

    it.each([
      ['save', 'modal.mergeSaveFailed'],
      ['remote', 'modal.mergeApplyFailed'],
    ])('反映失敗(%s)は mergeFailed（全部上書きにはしない）', async (reason, message) => {
      arrange()
      mocks.applyConflictMerge.mockResolvedValue({ status: 'failed', reason })
      expect(await run('pull-dirty')).toBe('mergeFailed')
      expect(mocks.toast).toHaveBeenCalledExactlyOnceWith(message, 'error')
    })

    it.each(['stale-push', 'push-hang'] as const)(
      '%s: 「Pull」は従来どおり（比べ直さず pull。2回目の pull-dirty のダイアログで効く）',
      async (kind) => {
        mocks.analyzeConflictMerge.mockResolvedValue(conflicts)
        mocks.choiceAsync.mockResolvedValueOnce('pull')
        expect(await run(kind)).toBe('pull')
        expect(mocks.analyzeConflictMerge).toHaveBeenCalledTimes(1)
        expect(mocks.applyConflictMerge).not.toHaveBeenCalled()
      }
    )

    it.each(DIRTY)('%s: キャンセル・push は従来どおり。比べ直さない', async (kind) => {
      mocks.analyzeConflictMerge.mockResolvedValue(conflicts)
      mocks.choiceAsync.mockResolvedValueOnce('cancel')
      expect(await run(kind)).toBe('cancel')
      expect(mocks.analyzeConflictMerge).toHaveBeenCalledTimes(1)
    })
  })

  it('isResolvingConflict は解決中だけ true（例外で終わっても戻る）', async () => {
    mocks.analyzeConflictMerge.mockResolvedValue(conflicts)
    let finish: (v: string) => void = () => {}
    mocks.choiceAsync.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        })
    )
    expect(isResolvingConflict()).toBe(false)
    const pending = run('stale-push')
    await vi.waitFor(() => expect(mocks.choiceAsync).toHaveBeenCalled())
    expect(isResolvingConflict()).toBe(true)
    finish('cancel')
    await pending
    expect(isResolvingConflict()).toBe(false)

    mocks.analyzeConflictMerge.mockRejectedValueOnce(new Error('x'))
    await expect(run('pull-dirty')).rejects.toThrow('x')
    expect(isResolvingConflict()).toBe(false)
  })
})
