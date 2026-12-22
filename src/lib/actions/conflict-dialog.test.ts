import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import type { Settings, StaleCheckResult } from '../types'

// stores: lastKnownCommitSha だけ参照される
const lastKnownCommitSha = { value: null as string | null }

// #317: 診断ログ記録の観測用
const diag = { recordDiag: vi.fn() }

const mocks = {
  fetchRemotePushCount: vi.fn(),
  choiceAsync: vi.fn(),
}

vi.mock('../stores', () => ({
  lastKnownCommitSha,
}))

vi.mock('../api', () => ({
  fetchRemotePushCount: mocks.fetchRemotePushCount,
}))

vi.mock('../ui', () => ({
  choiceAsync: mocks.choiceAsync,
}))

vi.mock('../diagnostics/record', () => ({ recordDiag: diag.recordDiag }))

// ボタンの絵（ui/icons）と同期先（i18n/provider-name）は本物を使う（#384: 同期先に合わせた絵を確かめる）

vi.mock('../i18n', () => ({
  _: {
    subscribe(
      run: (translate: (key: string, opts?: { values?: Record<string, unknown> }) => string) => void
    ) {
      run((key, opts) => {
        if (!opts?.values) return key
        // 値が出力に乗ることを検証できるように、values を直列化して連結する
        const valuesStr = Object.entries(opts.values)
          .map(([k, v]) => `${k}=${v}`)
          .join(',')
        return `${key}{${valuesStr}}`
      })
      return () => {}
    },
  },
}))

const { showConflictDialog, formatConflictDetail } = await import('./conflict-dialog')
const { PULL_ICON, PUSH_ICON, GITLAB_PULL_ICON, GITLAB_PUSH_ICON } = await import('../ui/icons')
const { setI18nProvider } = await import('../i18n/provider-name')

const settings = {} as Settings

describe('showConflictDialog', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    diag.recordDiag.mockReset()
    lastKnownCommitSha.value = null
    mocks.fetchRemotePushCount.mockResolvedValue({ status: 'success', pushCount: 7 })
    mocks.choiceAsync.mockResolvedValue('cancel')
  })

  it('stale-push: 本文に modal.staleEdit と diagnostic（local/remote SHA + pushCount）を含める', async () => {
    const staleResult: StaleCheckResult = {
      status: 'stale',
      localCommitSha: 'aaaaaaaabb',
      remoteCommitSha: 'ccccccccdd',
    }

    await showConflictDialog({
      kind: 'stale-push',
      staleResult,
      localPushCount: 3,
      settings,
    })

    expect(mocks.choiceAsync).toHaveBeenCalledTimes(1)
    const [body, options] = mocks.choiceAsync.mock.calls[0]
    expect(body).toContain('modal.staleEdit')
    expect(body).toContain('localSha=aaaaaaa') // shortSha
    expect(body).toContain('remoteSha=ccccccc')
    expect(body).toContain('localCount=3')
    expect(body).toContain('remoteCount=7')
    // 3 ボタン: pullFirst / pushOverwrite / cancel
    expect(options).toHaveLength(3)
    expect(options.map((o: { value: string }) => o.value)).toEqual(['pull', 'push', 'cancel'])
    expect(options[0].label).toBe('modal.pullFirst')
    expect(options[1].label).toBe('modal.pushOverwrite')
  })

  it('pull-dirty: staleResult なしのときは remote SHA を ? で表示する', async () => {
    lastKnownCommitSha.value = 'eeeeeeeeff'

    await showConflictDialog({
      kind: 'pull-dirty',
      localPushCount: 2,
      settings,
    })

    const [body, options] = mocks.choiceAsync.mock.calls[0]
    expect(body).toContain('modal.unsavedChangesChoice')
    expect(body).toContain('localSha=eeeeeee')
    expect(body).toContain('remoteSha=?')
    expect(body).toContain('localCount=2')
    expect(body).toContain('remoteCount=7')
    expect(options.map((o: { value: string }) => o.value)).toEqual(['pull', 'push', 'cancel'])
    expect(options[0].label).toBe('modal.pullOverwrite')
    expect(options[1].label).toBe('modal.pushFirst')
  })

  it('pull-dirty: stale な staleResult が渡されたときは remote SHA を流用する', async () => {
    const staleResult: StaleCheckResult = {
      status: 'stale',
      localCommitSha: '1111111122',
      remoteCommitSha: '3333333344',
    }

    await showConflictDialog({
      kind: 'pull-dirty',
      staleResult,
      localPushCount: 1,
      settings,
    })

    const [body] = mocks.choiceAsync.mock.calls[0]
    expect(body).toContain('localSha=1111111')
    expect(body).toContain('remoteSha=3333333')
  })

  it('startup-dirty + disablePush=true: push ボタンを生成しない（2択）', async () => {
    await showConflictDialog({
      kind: 'startup-dirty',
      localPushCount: 0,
      settings,
      disablePush: true,
    })

    const [body, options] = mocks.choiceAsync.mock.calls[0]
    expect(body).toContain('modal.unsavedChangesOnStartup')
    expect(options).toHaveLength(2)
    expect(options.map((o: { value: string }) => o.value)).toEqual(['pull', 'cancel'])
  })

  it('fetchRemotePushCount が失敗したら remoteCount を ? にフォールバックする', async () => {
    mocks.fetchRemotePushCount.mockResolvedValue({ status: 'error', reason: 'rate-limit' })

    await showConflictDialog({
      kind: 'stale-push',
      staleResult: {
        status: 'stale',
        localCommitSha: 'aaaa',
        remoteCommitSha: 'bbbb',
      },
      localPushCount: 5,
      settings,
    })

    const [body] = mocks.choiceAsync.mock.calls[0]
    expect(body).toContain('remoteCount=?')
    expect(body).toContain('localCount=5')
  })

  it('staleResult.status が up_to_date のときは remote SHA を ? で表示する（誤った値を出さない）', async () => {
    lastKnownCommitSha.value = '9999999900'

    await showConflictDialog({
      kind: 'pull-dirty',
      staleResult: { status: 'up_to_date' },
      localPushCount: 4,
      settings,
    })

    const [body] = mocks.choiceAsync.mock.calls[0]
    expect(body).toContain('localSha=9999999')
    expect(body).toContain('remoteSha=?')
  })

  it('#360 T38: 一度も同期していない stale は専用の本文で、Push を出さない（disablePush）', async () => {
    await showConflictDialog({
      kind: 'stale-push',
      staleResult: { status: 'stale', localCommitSha: null, remoteCommitSha: 'ccccccccdd' },
      localPushCount: 0,
      settings,
      disablePush: true,
    })
    const [body, options] = mocks.choiceAsync.mock.calls[0]
    expect(body).toContain('modal.neverSynced')
    expect(body).not.toContain('modal.staleEdit\n')
    // 未同期のとき「ローカル: null」の診断行は出さない（リモートの push 数の取得もしない）
    expect(body).not.toContain('localSha=')
    expect(body).not.toContain('modal.staleEditDiagnostic')
    expect(mocks.fetchRemotePushCount).not.toHaveBeenCalled()
    expect(options.map((o: { value: string }) => o.value)).toEqual(['pull', 'cancel'])
  })

  it('#360 T38: push-hang でも、一度も同期していなければ neverSynced の本文で Push を出さない', async () => {
    await showConflictDialog({
      kind: 'push-hang',
      staleResult: { status: 'stale', localCommitSha: null, remoteCommitSha: 'ccccccccdd' },
      localPushCount: 0,
      settings,
      disablePush: true,
    })
    const [body, options] = mocks.choiceAsync.mock.calls[0]
    expect(body).toContain('modal.neverSynced')
    expect(body).not.toContain('modal.pushHangRecovery')
    expect(options.map((o: { value: string }) => o.value)).toEqual(['pull', 'cancel'])
  })

  it('localCommitSha が null のときは "null" 文字列で表示する', async () => {
    lastKnownCommitSha.value = null

    await showConflictDialog({
      kind: 'pull-dirty',
      localPushCount: 0,
      settings,
    })

    const [body] = mocks.choiceAsync.mock.calls[0]
    expect(body).toContain('localSha=null')
  })

  it('push-hang: 本文に modal.pushHangRecovery を含み、stale-push と同じ並び（pull/push/cancel）', async () => {
    // #205: Push ハング復旧後の判断は専用 UI ではなく共通 3 択に寄せる。
    // ボタン配置は stale-push と同一（pullFirst primary / pushOverwrite secondary / cancel）。
    const staleResult: StaleCheckResult = {
      status: 'stale',
      localCommitSha: '4444444455',
      remoteCommitSha: '6666666677',
    }

    await showConflictDialog({
      kind: 'push-hang',
      staleResult,
      localPushCount: 9,
      settings,
    })

    const [body, options] = mocks.choiceAsync.mock.calls[0]
    expect(body).toContain('modal.pushHangRecovery')
    expect(body).toContain('localSha=4444444')
    expect(body).toContain('remoteSha=6666666')
    expect(body).toContain('localCount=9')
    expect(options).toHaveLength(3)
    expect(options.map((o: { value: string }) => o.value)).toEqual(['pull', 'push', 'cancel'])
    expect(options[0].label).toBe('modal.pullFirst')
    expect(options[1].label).toBe('modal.pushOverwrite')
  })

  it('choiceAsync の戻り値をそのまま返す', async () => {
    mocks.choiceAsync.mockResolvedValue('pull')

    const result = await showConflictDialog({
      kind: 'stale-push',
      staleResult: {
        status: 'stale',
        localCommitSha: 'a',
        remoteCommitSha: 'b',
      },
      localPushCount: 1,
      settings,
    })

    expect(result).toBe('pull')
  })

  // ---- #317: バグレポート案内と診断ログ記録 ----

  it('#317: 4 kind すべてで本文の末尾に modal.conflictBugReportHint が付き、既存の本文も保たれる', async () => {
    const bodies: Record<string, string> = {
      'stale-push': 'modal.staleEdit',
      'pull-dirty': 'modal.unsavedChangesChoice',
      'startup-dirty': 'modal.unsavedChangesOnStartup',
      'push-hang': 'modal.pushHangRecovery',
    }
    for (const [kind, key] of Object.entries(bodies)) {
      mocks.choiceAsync.mockClear()
      await showConflictDialog({ kind: kind as any, localPushCount: 1, settings })
      const [body] = mocks.choiceAsync.mock.calls[0]
      expect(body).toContain(key)
      expect(body.endsWith('\n\nmodal.conflictBugReportHint')).toBe(true)
    }
  })

  it('#317: 4 kind すべてで conflict-dialog が dialogKind 付きで 1 回ずつ記録される', async () => {
    for (const kind of ['stale-push', 'pull-dirty', 'startup-dirty', 'push-hang'] as const) {
      diag.recordDiag.mockClear()
      await showConflictDialog({ kind: kind as any, localPushCount: 1, settings })
      const dialogCalls = diag.recordDiag.mock.calls.filter((c) => c[0] === 'conflict-dialog')
      expect(dialogCalls).toHaveLength(1)
      expect(dialogCalls[0][1].dialogKind).toBe(kind)
    }
  })

  it('#317: 選択（pull / push / cancel）が conflict-choice として表示の後に記録され、戻り値は不変', async () => {
    for (const choice of ['pull', 'push', 'cancel'] as const) {
      diag.recordDiag.mockClear()
      mocks.choiceAsync.mockResolvedValue(choice)
      const r = await showConflictDialog({ kind: 'stale-push', localPushCount: 1, settings })
      expect(r).toBe(choice)
      expect(diag.recordDiag.mock.calls.map((c) => c[0])).toEqual([
        'conflict-dialog',
        'conflict-choice',
      ])
      expect(diag.recordDiag).toHaveBeenLastCalledWith('conflict-choice', {
        dialogKind: 'stale-push',
        choice,
      })
    }
  })

  it('#317: null（モーダル外クリック）は cancel として記録し、戻り値は null のまま', async () => {
    mocks.choiceAsync.mockResolvedValue(null)
    const r = await showConflictDialog({ kind: 'pull-dirty', localPushCount: 1, settings })
    expect(r).toBeNull()
    expect(diag.recordDiag).toHaveBeenLastCalledWith('conflict-choice', {
      dialogKind: 'pull-dirty',
      choice: 'cancel',
    })
  })

  it('#317: 選択前（ダイアログ表示中）は conflict-choice を記録しない', async () => {
    mocks.choiceAsync.mockImplementation(() => new Promise(() => {}))
    void showConflictDialog({ kind: 'stale-push', localPushCount: 1, settings })
    await new Promise((r) => setTimeout(r, 10))
    expect(diag.recordDiag.mock.calls.map((c) => c[0])).toEqual(['conflict-dialog'])
  })

  it('#317: stale のとき localSha / remoteSha は staleResult の全桁 SHA', async () => {
    await showConflictDialog({
      kind: 'stale-push',
      staleResult: { status: 'stale', localCommitSha: 'aaaaaaaabb', remoteCommitSha: 'ccccccccdd' },
      localPushCount: 1,
      settings,
    })
    expect(diag.recordDiag).toHaveBeenCalledWith('conflict-dialog', {
      dialogKind: 'stale-push',
      localSha: 'aaaaaaaabb',
      remoteSha: 'ccccccccdd',
    })
  })

  it('#317: 非 stale のとき localSha は lastKnownCommitSha・remoteSha は null', async () => {
    lastKnownCommitSha.value = 'eeeeeeeeff'
    await showConflictDialog({ kind: 'pull-dirty', localPushCount: 1, settings })
    expect(diag.recordDiag).toHaveBeenCalledWith('conflict-dialog', {
      dialogKind: 'pull-dirty',
      localSha: 'eeeeeeeeff',
      remoteSha: null,
    })
  })

  it('#317: staleResult が up_to_date のときも remoteSha は null（誤った値を記録しない）', async () => {
    lastKnownCommitSha.value = null
    await showConflictDialog({
      kind: 'pull-dirty',
      staleResult: { status: 'up_to_date' } as StaleCheckResult,
      localPushCount: 1,
      settings,
    })
    expect(diag.recordDiag).toHaveBeenCalledWith('conflict-dialog', {
      dialogKind: 'pull-dirty',
      localSha: null,
      remoteSha: null,
    })
  })

  it('#317: ボタン構成は案内追加で増えない（stale-push は 3 択のまま）', async () => {
    await showConflictDialog({ kind: 'stale-push', localPushCount: 1, settings })
    expect(mocks.choiceAsync.mock.calls[0][1]).toHaveLength(3)
  })
})

describe('#321: 3方向比較の結果の表示', () => {
  const staleResult: StaleCheckResult = {
    status: 'stale',
    localCommitSha: 'aaaaaaaabb',
    remoteCommitSha: 'ccccccccdd',
  }

  it.each([
    ['stale-push', 'modal.staleEdit'],
    ['pull-dirty', 'modal.unsavedChangesChoice'],
    ['startup-dirty', 'modal.unsavedChangesOnStartup'],
    ['push-hang', 'modal.pushHangRecovery'],
  ] as const)(
    '%s: 自動マージできない理由を本文の先頭に出し、経路の説明はその後ろ',
    async (kind, explanation) => {
      for (const [merge, summary] of [
        [{ status: 'conflicts', conflicts: [] }, 'modal.mergeConflicts{count=0}'],
        [
          { status: 'unavailable', reason: 'timeout' },
          'modal.mergeUnavailable{reason=modal.mergeReason.timeout}',
        ],
      ] as const) {
        mocks.choiceAsync.mockClear()
        await showConflictDialog({
          kind,
          staleResult,
          localPushCount: 1,
          settings,
          merge: merge as never,
          disablePush: kind === 'startup-dirty',
        } as Parameters<typeof showConflictDialog>[0] as never)
        const body = mocks.choiceAsync.mock.calls[0][0] as string
        expect(body.startsWith(`${summary}\n\n${explanation}`)).toBe(true)
        expect(body.endsWith('\n\nmodal.conflictBugReportHint')).toBe(true)
        expect(body.indexOf('modal.staleEditDiagnostic')).toBeGreaterThan(body.indexOf(explanation))
      }
    }
  )

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.fetchRemotePushCount.mockResolvedValue({ status: 'success', pushCount: 7 })
    mocks.choiceAsync.mockResolvedValue('cancel')
  })

  it('競合あり: 従来の3択のまま、競合の一覧を詳細欄に出す', async () => {
    await showConflictDialog({
      kind: 'stale-push',
      staleResult,
      localPushCount: 1,
      settings,
      merge: {
        status: 'conflicts',
        conflicts: [
          {
            world: 'home',
            kind: 'content',
            target: 'leaf',
            path: 'Work/Todo',
            lines: [{ baseStart: 1, baseEnd: 2, base: ['b'], local: ['L'], remote: ['R'] }],
          },
        ],
      },
    })
    const [body, options, position, detail] = mocks.choiceAsync.mock.calls[0]
    expect(body).toContain('modal.mergeConflicts{count=1}')
    expect(options.map((o: { value: string }) => o.value)).toEqual(['pull', 'push', 'cancel'])
    expect(position).toBe('center')
    // #443: 詳細欄は構造化形式（行配列）。テキストとしてつないで中身を見る
    const detailText = (detail as { text: string }[]).map((l) => l.text).join('\n')
    expect(detailText).toContain('Work/Todo')
    expect(detailText).toContain('modal.mergeKind.content')
    expect(detailText).toContain('modal.mergeLine{line=2}')
    expect(detailText).toContain('L')
    expect(detailText).toContain('R')
  })

  it('判定不能: 理由を本文に出し、従来の3択のまま', async () => {
    await showConflictDialog({
      kind: 'stale-push',
      staleResult,
      localPushCount: 1,
      settings,
      merge: { status: 'unavailable', reason: 'baseUnavailable' },
    })
    const [body, options] = mocks.choiceAsync.mock.calls[0]
    expect(body).toContain('modal.mergeUnavailable{reason=modal.mergeReason.baseUnavailable}')
    expect(options).toHaveLength(3)
  })

  it('formatConflictDetail: 種類ごとの文言・アーカイブの印・削除側・抜粋の打ち切り・件数の打ち切り', () => {
    const t = (key: string, opts?: { values?: Record<string, unknown> }) =>
      opts?.values ? `${key}(${JSON.stringify(opts.values)})` : key
    const many = Array.from({ length: 12 }, (_, i) => ({
      world: 'home' as const,
      kind: 'pathCollision' as const,
      target: 'leaf' as const,
      path: `N/L${i}`,
    }))
    const detail = formatConflictDetail(
      [
        {
          world: 'archive',
          kind: 'deleteEdit',
          target: 'leaf',
          path: 'Old/Done',
          deletedBy: 'local',
        },
        {
          world: 'home',
          kind: 'attribute',
          target: 'note',
          path: 'Work',
          field: 'name',
          localValue: 'Job',
          remoteValue: 'Office',
        },
        {
          world: 'home',
          kind: 'content',
          target: 'leaf',
          path: 'Work/Long',
          lines: [
            {
              baseStart: 3,
              baseEnd: 3,
              base: [],
              local: ['1', '2', '3', '4', '5'],
              remote: [],
            },
          ],
        },
        ...many,
      ],
      t
    )
    const text = detail.map((l) => l.text).join('\n')
    expect(text).toContain('modal.mergeArchive: Old/Done')
    expect(text).toContain('modal.mergeKind.deletedByLocal')
    expect(text).toContain('modal.mergeKind.name({"local":"Job","remote":"Office"})')
    expect(text).toContain('modal.mergeLinesInsert({"line":4})')
    expect(text).toContain('modal.mergeMoreLines({"count":2})')
    expect(text).toContain('modal.mergeEmpty')
    // 10 件まで表示し、残りは件数だけ
    expect(text).toContain('modal.mergeMoreConflicts({"count":5})')
    expect(text).not.toContain('N/L7')
  })

  it('location 競合でルート（空文字）は「ルート」のラベルで表示する', () => {
    const t = (key: string, opts?: { values?: Record<string, unknown> }) =>
      opts?.values ? `${key}(${JSON.stringify(opts.values)})` : key
    const detail = formatConflictDetail(
      [
        {
          world: 'home',
          kind: 'attribute',
          target: 'note',
          path: 'Sub',
          field: 'location',
          localValue: '',
          remoteValue: 'Work',
        },
      ],
      t
    )
    expect(detail.map((l) => l.text).join('\n')).toContain(
      'modal.mergeKind.location({"local":"modal.mergeRoot","remote":"Work"})'
    )
  })
})

describe('#443: プレビューの順序（リモート先行）とアクセント指定', () => {
  const t = (key: string, opts?: { values?: Record<string, unknown> }) =>
    opts?.values ? `${key}(${JSON.stringify(opts.values)})` : key

  const detail = formatConflictDetail(
    [
      {
        world: 'home',
        kind: 'content',
        target: 'leaf',
        path: 'Work/Todo',
        lines: [
          {
            baseStart: 0,
            baseEnd: 1,
            base: ['base'],
            local: ['L1', 'L2', 'L3', 'L4'],
            remote: ['R1'],
          },
          {
            baseStart: 5,
            baseEnd: 5,
            base: [],
            local: [],
            remote: ['R2'],
          },
        ],
      },
    ],
    t
  )

  it('行範囲ごとにリモートのブロックがローカルより先に出る', () => {
    const texts = detail.map((l) => l.text)
    const remoteHeads = texts.flatMap((s, i) => (s.includes('modal.mergeRemote') ? [i] : []))
    const localHeads = texts.flatMap((s, i) => (s.includes('modal.mergeLocal') ? [i] : []))
    expect(remoteHeads).toHaveLength(2)
    expect(localHeads).toHaveLength(2)
    // 各行範囲で remote 見出し → remote 抜粋 → local 見出し → local 抜粋
    expect(remoteHeads[0]).toBeLessThan(localHeads[0])
    expect(localHeads[0]).toBeLessThan(remoteHeads[1])
    expect(texts.indexOf('    R1')).toBeGreaterThan(remoteHeads[0])
    expect(texts.indexOf('    R1')).toBeLessThan(localHeads[0])
    expect(texts.indexOf('    L1')).toBeGreaterThan(localHeads[0])
  })

  it('アクセントは説明にあたる行だけに付き、抜粋の本文行とダイアログ側の行には付かない', () => {
    const byText = new Map(detail.map((l) => [l.text, l.accent === true]))
    // 見出し行（説明）
    expect(byText.get('   modal.mergeRemote')).toBe(true)
    expect(byText.get('   modal.mergeLocal')).toBe(true)
    // 抜粋行は実際のテキストの中身なので通常色
    expect(byText.get('    R1')).toBe(false)
    expect(byText.get('    L1')).toBe(false)
    // 抜粋の打ち切り（あと n 行）は説明としてアクセント
    expect(detail.some((l) => l.text.includes('modal.mergeMoreLines') && l.accent === true)).toBe(
      true
    )
    // 空の抜粋（なし）も説明としてアクセント
    expect(byText.get('    modal.mergeEmpty')).toBe(true)
    // ダイアログ側の行（パス・種類・行範囲）は通常色
    expect(byText.get('Work/Todo')).toBe(false)
    expect(byText.get('  modal.mergeKind.content')).toBe(false)
    expect(detail.filter((l) => l.text.startsWith('  modal.mergeLine'))).toEqual([
      { text: '  modal.mergeLine({"line":1})' },
      { text: '  modal.mergeLinesInsert({"line":6})' },
    ])
  })

  it('区切りの空行と「あと n 件」行は通常色', () => {
    const many = Array.from({ length: 11 }, (_, i) => ({
      world: 'home' as const,
      kind: 'pathCollision' as const,
      target: 'leaf' as const,
      path: `N/L${i}`,
    }))
    const d = formatConflictDetail(many, t)
    expect(d.filter((l) => l.text === '').every((l) => l.accent !== true)).toBe(true)
    const more = d.find((l) => l.text.includes('modal.mergeMoreConflicts'))
    expect(more?.accent).not.toBe(true)
  })
})

// #360 T27: 「Pull で上書き」の範囲を本文で伝える
describe('#360 T27: 「Pull で上書き」の範囲の説明', () => {
  const staleResult: StaleCheckResult = {
    status: 'stale',
    localCommitSha: 'aaaaaaaabb',
    remoteCommitSha: 'ccccccccdd',
  }
  const show = async (kind: 'stale-push' | 'pull-dirty' | 'startup-dirty', merge: unknown) => {
    mocks.choiceAsync.mockClear()
    await showConflictDialog({
      kind,
      staleResult,
      localPushCount: 1,
      settings,
      merge,
      disablePush: kind === 'startup-dirty',
    } as never)
    return mocks.choiceAsync.mock.calls[0][0] as string
  }

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.fetchRemotePushCount.mockResolvedValue({ status: 'success', pushCount: 7 })
    mocks.choiceAsync.mockResolvedValue('cancel')
  })

  it.each(['pull-dirty', 'startup-dirty'] as const)(
    '%s: 競合を見せているときは「重なった箇所だけ」リモートになると添える',
    async (kind) => {
      const body = await show(kind, { status: 'conflicts', conflicts: [] })
      expect(body).toContain('modal.pullKeepsRest')
      expect(body).not.toContain('modal.pullOverwritesAll')
    }
  )

  it.each(['pull-dirty', 'startup-dirty'] as const)(
    '%s: 判定不能のときは「手元の変更はすべて」リモートになると添える',
    async (kind) => {
      const body = await show(kind, { status: 'unavailable', reason: 'timeout' })
      expect(body).toContain('modal.pullOverwritesAll')
      expect(body).not.toContain('modal.pullKeepsRest')
    }
  )

  it.each(['pull-dirty', 'startup-dirty'] as const)(
    '%s: 試行上限（keepsChanging）のときは、全部上書きとも重なった箇所だけとも言わない',
    async (kind) => {
      const body = await show(kind, { status: 'unavailable', reason: 'keepsChanging' })
      expect(body).not.toContain('modal.pullOverwritesAll')
      expect(body).not.toContain('modal.pullKeepsRest')
    }
  )

  it('stale-push には添えない（1回目のダイアログは変えない）', async () => {
    const body = await show('stale-push', { status: 'conflicts', conflicts: [] })
    expect(body).not.toContain('modal.pullKeepsRest')
    expect(body).not.toContain('modal.pullOverwritesAll')
  })
})

describe('#384: ボタンの絵は同期先に合わせる（§3.5）', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    lastKnownCommitSha.value = null
    mocks.fetchRemotePushCount.mockResolvedValue({ status: 'success', pushCount: 7 })
    mocks.choiceAsync.mockResolvedValue('cancel')
  })
  afterEach(() => setI18nProvider(null))

  const staleResult: StaleCheckResult = {
    status: 'stale',
    localCommitSha: 'aaaaaaaabb',
    remoteCommitSha: 'ccccccccdd',
  }
  const iconsOf = async () => {
    await showConflictDialog({ kind: 'stale-push', staleResult, localPushCount: 3, settings })
    const options = mocks.choiceAsync.mock.calls[0][1] as { value: string; icon?: string }[]
    return {
      pull: options.find((o) => o.value === 'pull')!.icon,
      push: options.find((o) => o.value === 'push')!.icon,
    }
  }

  it('同期先が GitLab なら tanuki の Pull/Push の絵', async () => {
    setI18nProvider('gitlab')
    expect(await iconsOf()).toEqual({ pull: GITLAB_PULL_ICON, push: GITLAB_PUSH_ICON })
  })

  it.each([null, 'github'] as const)('同期先が %s なら今と同じ Octocat の絵', async (provider) => {
    setI18nProvider(provider)
    expect(await iconsOf()).toEqual({ pull: PULL_ICON, push: PUSH_ICON })
  })
})
