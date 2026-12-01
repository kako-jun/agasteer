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
  setPersistedDeletionDeclined: vi.fn(),
}))
vi.mock('../data', () => ({
  getPersistedDeletionDeclined: vi.fn(() => false),
  setPersistedDeletionDeclined: mocks.setPersistedDeletionDeclined,
}))

vi.mock('../stores', () => ({
  lastKnownCommitSha,
  executeStaleCheck: mocks.executeStaleCheck,
}))
vi.mock('../api', () => ({ fetchRemotePushCount: mocks.fetchRemotePushCount }))
vi.mock('../ui', () => ({ choiceAsync: mocks.choiceAsync, showPullToast: mocks.toast }))
vi.mock('../ui/icons', () => ({ PULL_ICON: 'PULL_ICON', PUSH_ICON: 'PUSH_ICON' }))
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
const { resetLocalCompleteness, autoPushPauseReason } = await import('../stores/local-completeness')

const settings = { repoName: 'o/r' } as Settings
const stale: StaleCheckResult = {
  status: 'stale',
  localCommitSha: 'base-sha',
  remoteCommitSha: 'remote-sha',
}
const plan = { remoteSha: 'remote-sha', changesLocal: true, deletions: [] as unknown[] }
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

describe('手元の削除を含むマージは聞く (#321)', () => {
  const del = (id: string, path = `Work/${id}`, world = 'home', kind = 'leaf') => ({
    id,
    path,
    world,
    kind,
  })
  const withDeletions = (...deletions: unknown[]) => ({
    status: 'mergeable',
    plan: { ...plan, deletions },
  })
  const shown = (n: number) => mocks.choiceAsync.mock.calls[n][3] as string

  beforeEach(() => {
    resetLocalCompleteness(false)
    mocks.analyzeConflictMerge.mockResolvedValue(withDeletions(del('Memo')))
  })

  it.each(KINDS)('%s: 削除されるものを示し、確認ボタンを押した場合だけ反映する', async (kind) => {
    mocks.choiceAsync.mockResolvedValue('merge-delete')

    expect(await run(kind)).toBe('merged')

    const [body, options] = mocks.choiceAsync.mock.calls[0]
    expect(body).toContain('modal.deleteMergeBody1')
    expect(options.map((o: { value: string; label: string }) => [o.value, o.label])).toEqual([
      ['merge-delete', 'modal.deleteMergeButton'],
      ['cancel', 'modal.cancel'],
    ])
    expect(shown(0)).toBe('Work/Memo')
    expect(mocks.choiceAsync.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.applyConflictMerge.mock.invocationCallOrder[0]
    )
    expect(mocks.recordDiag).toHaveBeenCalledWith('delete-confirm', {
      dialogKind: kind,
      count: 1,
      result: 'confirmed',
    })
  })

  it.each(KINDS)(
    '%s: キャンセルや外側クリックでは何も反映せず、自動 Push も止める',
    async (kind) => {
      for (const answer of ['cancel', null]) {
        resetLocalCompleteness(false)
        mocks.choiceAsync.mockResolvedValue(answer)
        expect(await run(kind)).toBe('cancel')
        expect(autoPushPauseReason()).toBe('deletionDeclined')
      }
      expect(mocks.applyConflictMerge).not.toHaveBeenCalled()
    }
  )

  it('件数が多くても全件を省略せず示し、ノートとアーカイブは区別する', async () => {
    const many = Array.from({ length: 60 }, (_v, i) => del(`L${i}`))
    mocks.analyzeConflictMerge.mockResolvedValue(
      withDeletions(...many, del('n', 'Work', 'home', 'note'), del('o', 'Old/X', 'archive'))
    )
    await run('stale-push')

    const lines = shown(0).split('\n')
    expect(lines).toHaveLength(62)
    expect(lines).toContain('Work/L59')
    expect(lines).toContain('modal.deleteMergeNoteWork')
    expect(lines).toContain('modal.mergeArchive: Old/X')
    expect(mocks.choiceAsync.mock.calls[0][0]).toContain('modal.deleteMergeBody62')
  })

  it('押した後の比較し直しで削除が増えたら、反映せずにもう一度全件を示して聞く', async () => {
    mocks.choiceAsync.mockResolvedValueOnce('merge-delete').mockResolvedValueOnce('cancel')
    mocks.applyConflictMerge.mockResolvedValueOnce({ status: 'changed', side: 'local' })
    mocks.analyzeConflictMerge
      .mockResolvedValueOnce(withDeletions(del('Memo')))
      .mockResolvedValueOnce(withDeletions(del('Memo'), del('Todo')))

    expect(await run('pull-dirty')).toBe('cancel')

    expect(mocks.choiceAsync).toHaveBeenCalledTimes(2)
    expect(shown(1)).toBe('Work/Memo\nWork/Todo')
    // 反映を試みたのは、示した削除だけの1回目だけ
    expect(mocks.applyConflictMerge).toHaveBeenCalledTimes(1)
  })

  it('比較し直しても削除が示した範囲なら、聞き直さずに反映する', async () => {
    mocks.choiceAsync.mockResolvedValue('merge-delete')
    mocks.applyConflictMerge.mockResolvedValueOnce({ status: 'changed', side: 'remote' })
    expect(await run('stale-push')).toBe('merged')
    expect(mocks.choiceAsync).toHaveBeenCalledTimes(1)
    expect(mocks.applyConflictMerge).toHaveBeenCalledTimes(2)
  })

  it('反映できたら、前のキャンセルによる自動 Push の停止を解く', async () => {
    mocks.choiceAsync.mockResolvedValueOnce('cancel').mockResolvedValueOnce('merge-delete')
    await run('stale-push')
    await run('stale-push')
    expect(autoPushPauseReason()).toBeNull()
  })
})

describe('削除の確認の記録と聞き直し (#321)', () => {
  const del = (path: string) => ({ id: 'x', path, world: 'home', kind: 'leaf' })
  const withDeletions = (...deletions: unknown[]) => ({
    status: 'mergeable',
    plan: { ...plan, deletions },
  })
  const records = () => mocks.setPersistedDeletionDeclined.mock.calls

  beforeEach(() => {
    resetLocalCompleteness(false)
    mocks.analyzeConflictMerge.mockResolvedValue(withDeletions(del('Work/Memo')))
  })

  it('キャンセルはそのリポの永続状態に残し、反映できたら解く', async () => {
    mocks.choiceAsync.mockResolvedValueOnce('cancel').mockResolvedValueOnce('merge-delete')
    await run('stale-push')
    expect(records()).toEqual([['o/r', true]])
    await run('stale-push')
    expect(records().at(-1)).toEqual(['o/r', false])
  })

  it('確認の後の比べ直しで、対象のパスだけが変わっていても聞き直す', async () => {
    mocks.choiceAsync.mockResolvedValueOnce('merge-delete').mockResolvedValueOnce('cancel')
    mocks.applyConflictMerge.mockResolvedValueOnce({ status: 'changed', side: 'remote' })
    mocks.analyzeConflictMerge
      .mockResolvedValueOnce(withDeletions(del('Work/Memo')))
      .mockResolvedValueOnce(withDeletions(del('Renamed/Memo')))

    expect(await run('pull-dirty')).toBe('cancel')

    expect(mocks.choiceAsync).toHaveBeenCalledTimes(2)
    expect(mocks.choiceAsync.mock.calls[1][3]).toBe('Renamed/Memo')
    expect(mocks.applyConflictMerge).toHaveBeenCalledTimes(1)
  })
})
