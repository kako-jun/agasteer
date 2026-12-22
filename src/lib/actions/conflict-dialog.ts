import { get } from 'svelte/store'
import type { Settings, StaleCheckResult } from '../types'
import { fetchRemotePushCount } from '../api'
import { choiceAsync, type ChoiceOption, type ModalDetailLine } from '../ui'
import { syncIcons } from '../ui/icons'
import { syncProvider } from '../i18n/provider-name'
import { lastKnownCommitSha } from '../stores'
import { _ } from '../i18n'
// #317: バグレポート用診断ログ（記録専用）
import { recordDiag } from '../diagnostics/record'
// #321: 3方向マージの比較結果
import type { MergeAnalysis, WorldConflict } from './conflict-merge'

/**
 * 衝突ダイアログの種別
 *
 * - `stale-push`: push 操作で stale を検知（手動 push / auto-push 共通）
 * - `pull-dirty`: pull 操作時にローカルが dirty（通常時の3択）
 * - `startup-dirty`: 起動時にローカルが dirty（push first を出さない）
 * - `push-hang`: Push ハング復旧後に状態が不明で 3 択判断が必要（#205）。
 *   ボタン配置・並びは `stale-push` と同じ（pullFirst primary / pushOverwrite secondary / cancel）。
 *   本文だけ「Push 応答が消失した」状況を伝えるメッセージに差し替える。
 */
export type ConflictDialogKind = 'stale-push' | 'pull-dirty' | 'startup-dirty' | 'push-hang'

export type ConflictDialogChoice = 'pull' | 'push' | 'cancel' | null

/** #321: 自動マージしなかった理由（マージ可能な場合はダイアログを出さずに反映する） */
export type UnmergedAnalysis = Exclude<MergeAnalysis, { status: 'mergeable' }>

interface BaseParams {
  /**
   * stale 判定の結果。stale-push 経路では必須（リモート SHA を本文の診断情報に流用する）。
   * pull-dirty / startup-dirty でも、呼び出し側で stale 結果を持っている場合は渡すこと。
   * 未指定や `'stale'` 以外のときは remote SHA を `?` で表示する。
   */
  staleResult?: StaleCheckResult
  /** ローカル側の pushCount（メタデータの pushCount を渡す） */
  localPushCount: number
  /** リモート pushCount を取得するための GitHub 設定 */
  settings: Settings
  /**
   * #321: 共通の基準からの3方向比較で、自動マージしなかった結果。
   * - conflicts: 競合の対象・種類・行・双方の内容を詳細欄に出す
   * - unavailable: 判定できない理由を本文に出す
   */
  merge?: UnmergedAnalysis
}

/**
 * `disablePush: true` のとき、ヘルパーは push ボタンを生成しないため
 * 戻り値は `'pull' | 'cancel' | null` に絞られる（型レベルで保証）。
 */
export type ShowConflictDialogParams = BaseParams & {
  kind: ConflictDialogKind
  /** startup-dirty は常に true。stale-push も、リモートの状態が取れないとき（#360 T37）は true */
  disablePush?: boolean
}

interface DiagnosticValues extends Record<string, string | number> {
  localSha: string
  remoteSha: string
  localCount: number
  remoteCount: number | string
}

function shortSha(sha: string | null | undefined): string {
  if (!sha) return 'null'
  return sha.slice(0, 7)
}

function assertNever(x: never): never {
  throw new Error(`Unhandled ConflictDialogKind: ${String(x)}`)
}

async function buildDiagnostic(
  staleResult: StaleCheckResult | undefined,
  settings: Settings,
  localPushCount: number,
  $_: (key: string, options?: { values?: Record<string, unknown> }) => string
): Promise<string> {
  // 注意: 衝突ダイアログ表示のたびに fetchRemotePushCount を呼ぶ。
  // pull-dirty / startup-dirty 経路では本 PR (#200) で新たに発生する API 呼び出しだが、
  // 認証済み GitHub API は 5000 req/h なので、衝突確認頻度では実害なし。
  // rate-limit / ネットワークエラー時は '?' で表示にフォールバックする。
  const remotePushCountResult = await fetchRemotePushCount(settings)
  const remoteCount =
    remotePushCountResult.status === 'success' ? remotePushCountResult.pushCount : '?'

  let localSha: string
  let remoteSha: string
  if (staleResult && staleResult.status === 'stale') {
    localSha = shortSha(staleResult.localCommitSha)
    remoteSha = shortSha(staleResult.remoteCommitSha)
  } else {
    // pull-dirty / startup-dirty で staleResult が無い or 'stale' でない場合。
    // 手元で確実に分かる localCommitSha だけ表示し、remote は '?' とする。
    // remote SHA を別 API で改めて取りに行くのは無駄＆失敗時のフォールバックも増えるため避ける。
    localSha = shortSha(lastKnownCommitSha.value)
    remoteSha = '?'
  }

  const values: DiagnosticValues = {
    localSha,
    remoteSha,
    localCount: localPushCount,
    remoteCount,
  }
  return $_('modal.staleEditDiagnostic', { values })
}

function isNeverSynced(staleResult: StaleCheckResult | undefined): boolean {
  return staleResult?.status === 'stale' && staleResult.localCommitSha === null
}

function bodyKey(kind: ConflictDialogKind, staleResult: StaleCheckResult | undefined): string {
  // #360 T38: 一度も同期していなければ、経路によらず「まず Pull」の案内にする（Push は出さない）
  if ((kind === 'stale-push' || kind === 'push-hang') && isNeverSynced(staleResult)) {
    return 'modal.neverSynced'
  }
  switch (kind) {
    case 'stale-push':
      // #332 B: リモートが進んでいない（stale でない）のに出るのは、端末の内容が完全か分からないとき
      return staleResult?.status === 'stale' ? 'modal.staleEdit' : 'modal.pushLocalMaybeIncomplete'
    case 'pull-dirty':
      return 'modal.unsavedChangesChoice'
    case 'startup-dirty':
      return 'modal.unsavedChangesOnStartup'
    case 'push-hang':
      return 'modal.pushHangRecovery'
    default:
      return assertNever(kind)
  }
}

/** #360 T27: pull-dirty / startup-dirty の「Pull で上書き」が何を上書きするかの1文（先頭の改行つき） */
function overwriteScopeNote(
  kind: ConflictDialogKind,
  merge: UnmergedAnalysis | undefined,
  $_: (key: string) => string
): string {
  if (kind !== 'pull-dirty' && kind !== 'startup-dirty') return ''
  if (merge?.status === 'conflicts') return '\n' + $_('modal.pullKeepsRest')
  // 試行上限（keepsChanging）は、範囲を言い切れないので添えない
  if (merge?.status === 'unavailable' && merge.reason === 'keepsChanging') return ''
  if (merge?.status === 'unavailable') return '\n' + $_('modal.pullOverwritesAll')
  return ''
}

type Translate = (key: string, options?: { values?: Record<string, unknown> }) => string

/** 競合の詳細欄に出す件数・行数の上限（長すぎるダイアログにしない） */
const MAX_CONFLICTS_SHOWN = 10
const MAX_EXCERPT_LINES = 3
const MAX_EXCERPT_CHARS = 80

/**
 * 抜粋ブロックの行（#443: 色分けは「diff の説明か、実際のテキストの中身か」で分ける。
 * 説明にあたる mergeEmpty・「あと n 行」だけをアクセント指定にし、
 * 実際のテキストの中身である抜粋行は通常色にする）
 */
function excerpt(lines: readonly string[], $_: Translate): ModalDetailLine[] {
  if (lines.length === 0) return [{ text: `    ${$_('modal.mergeEmpty')}`, accent: true }]
  const shown: ModalDetailLine[] = lines.slice(0, MAX_EXCERPT_LINES).map((line) => {
    const cut = line.length > MAX_EXCERPT_CHARS ? `${line.slice(0, MAX_EXCERPT_CHARS)}...` : line
    return { text: `    ${cut}` }
  })
  if (lines.length > MAX_EXCERPT_LINES) {
    shown.push({
      text: `    ${$_('modal.mergeMoreLines', { values: { count: lines.length - MAX_EXCERPT_LINES } })}`,
      accent: true,
    })
  }
  return shown
}

function conflictKindLabel(c: WorldConflict, $_: Translate): string {
  switch (c.kind) {
    case 'content':
      return $_('modal.mergeKind.content')
    case 'deleteEdit':
      return $_(
        c.deletedBy === 'local'
          ? 'modal.mergeKind.deletedByLocal'
          : 'modal.mergeKind.deletedByRemote'
      )
    case 'attribute': {
      // 移動先がルート（親なし）のときは空文字になるので、ラベルで示す
      const label = (v: string | undefined) =>
        c.field === 'location' && !v ? $_('modal.mergeRoot') : (v ?? '')
      return $_(`modal.mergeKind.${c.field ?? 'name'}`, {
        values: { local: label(c.localValue), remote: label(c.remoteValue) },
      })
    }
    case 'pathCollision':
      return $_('modal.mergeKind.pathCollision')
    case 'structure':
      return $_('modal.mergeKind.structure')
    default:
      return assertNeverKind(c.kind)
  }
}

function assertNeverKind(x: never): never {
  throw new Error(`Unhandled MergeConflictKind: ${String(x)}`)
}

/**
 * #321: 競合の一覧（対象・種類・該当行・双方の内容）を詳細欄用の行リストにする。
 * 本文・タイトルを含むが、テキストとして描画されるだけで診断ログには残さない。
 *
 * #443: 行範囲ごとの抜粋はリモートを先に出す（取り込む側を先に見る）。
 * 色分けは「diff の説明か、実際のテキストの中身か」で分け、説明にあたる
 * 見出し行・「（なし）」・「あと n 行」だけをアクセント指定にする。抜粋行と、
 * パス・種類・行範囲などのダイアログ側の行は通常色のままにする。
 */
export function formatConflictDetail(
  conflicts: readonly WorldConflict[],
  $_: Translate
): ModalDetailLine[] {
  const out: ModalDetailLine[] = []
  const push = (text: string) => out.push({ text })
  for (const c of conflicts.slice(0, MAX_CONFLICTS_SHOWN)) {
    if (out.length > 0) push('')
    const prefix = c.world === 'archive' ? `${$_('modal.mergeArchive')}: ` : ''
    push(`${prefix}${c.path}`)
    push(`  ${conflictKindLabel(c, $_)}`)
    for (const line of c.lines ?? []) {
      const count = line.baseEnd - line.baseStart
      const range =
        count === 0
          ? $_('modal.mergeLinesInsert', { values: { line: line.baseStart + 1 } })
          : count === 1
            ? $_('modal.mergeLine', { values: { line: line.baseStart + 1 } })
            : $_('modal.mergeLines', { values: { start: line.baseStart + 1, end: line.baseEnd } })
      push(`  ${range}`)
      out.push({ text: `   ${$_('modal.mergeRemote')}`, accent: true })
      out.push(...excerpt(line.remote, $_))
      out.push({ text: `   ${$_('modal.mergeLocal')}`, accent: true })
      out.push(...excerpt(line.local, $_))
    }
  }
  if (conflicts.length > MAX_CONFLICTS_SHOWN) {
    push('')
    push(
      $_('modal.mergeMoreConflicts', { values: { count: conflicts.length - MAX_CONFLICTS_SHOWN } })
    )
  }
  return out
}

/** #321: 比較結果を本文（1〜2行）と詳細欄に変換する */
export function describeMergeAnalysis(
  analysis: UnmergedAnalysis,
  $_: Translate
): { summary: string; detail?: ModalDetailLine[] } {
  switch (analysis.status) {
    case 'conflicts':
      return {
        summary: $_('modal.mergeConflicts', { values: { count: analysis.conflicts.length } }),
        detail: formatConflictDetail(analysis.conflicts, $_),
      }
    case 'unavailable':
      return {
        summary: $_('modal.mergeUnavailable', {
          values: { reason: $_(`modal.mergeReason.${analysis.reason}`) },
        }),
      }
  }
}

function buttonsFor(
  kind: ConflictDialogKind,
  disablePush: boolean,
  $_: (key: string) => string
): ChoiceOption[] {
  const cancel: ChoiceOption = { label: $_('modal.cancel'), value: 'cancel', variant: 'cancel' }
  // ヘッダーの Push/Pull ボタンと同じく、同期先に合わせた絵にする（#384・§3.5）
  const icons = syncIcons(get(syncProvider))

  // kind による pull/push のラベル違い:
  // - stale-push: 「リモートが新しい」状況。pull で取り込むのが安全な primary
  // - pull-dirty / startup-dirty: 「ローカルに未保存変更あり」。pull すると失う。
  //   pullOverwrite が primary（明示的な上書き選択）、pushFirst が secondary
  switch (kind) {
    case 'stale-push':
    case 'push-hang': {
      // push-hang は「Push 応答が消失して状態不明」の状況。
      // 安全側として「リモートの最新を取り込む（pull）」を primary に置き、
      // ローカル上書き（push）を secondary とする stale-push と同じ並びにする。
      const pull: ChoiceOption = {
        label: $_('modal.pullFirst'),
        value: 'pull',
        variant: 'primary',
        icon: icons.pull,
      }
      const push: ChoiceOption = {
        label: $_('modal.pushOverwrite'),
        value: 'push',
        variant: 'secondary',
        icon: icons.push,
      }
      return disablePush ? [pull, cancel] : [pull, push, cancel]
    }
    case 'pull-dirty':
    case 'startup-dirty': {
      const pull: ChoiceOption = {
        label: $_('modal.pullOverwrite'),
        value: 'pull',
        variant: 'primary',
        icon: icons.pull,
      }
      const push: ChoiceOption = {
        label: $_('modal.pushFirst'),
        value: 'push',
        variant: 'secondary',
        icon: icons.push,
      }
      return disablePush ? [pull, cancel] : [pull, push, cancel]
    }
    default:
      return assertNever(kind)
  }
}

/**
 * push/pull 衝突確認ダイアログを統一形で表示する。
 *
 * 全経路（手動 push stale / auto-push stale / pull dirty / 起動時 dirty）が
 * このヘルパー経由になるため、本文・ボタン文言・診断情報の表示揺れがなくなる。
 *
 * @returns ユーザーの選択。`cancel` または `null`（モーダル外クリック等）はキャンセル扱い。
 *   `disablePush: true` のときはオーバーロードにより戻り値から `'push'` が型レベルで除外される。
 */
export function showConflictDialog(
  params: BaseParams & { kind: 'startup-dirty'; disablePush: true }
): Promise<Exclude<ConflictDialogChoice, 'push'>>
export function showConflictDialog(params: ShowConflictDialogParams): Promise<ConflictDialogChoice>
export async function showConflictDialog(
  params: ShowConflictDialogParams
): Promise<ConflictDialogChoice> {
  const { kind, staleResult, localPushCount, settings } = params
  const disablePush = params.disablePush === true
  const $_ = get(_)

  // #360 T38: 一度も同期していない（ローカルの SHA が null）ときは診断欄を出さない
  // （「ローカル: null」は意味が無く、本文の neverSynced が状況を説明する）
  const diagnostic = isNeverSynced(staleResult)
    ? ''
    : await buildDiagnostic(staleResult, settings, localPushCount, $_)
  // #321: 3方向比較の結果（マージ可能 / 競合の一覧 / 判定できない理由）
  const mergeInfo = params.merge ? describeMergeAnalysis(params.merge, $_) : undefined
  // 自動マージできない理由を先頭に置く。経路ごとの説明（Pull で失われる等）より先に、
  // なぜ聞かれているのかが分かるようにする（#321）
  const body =
    (mergeInfo ? mergeInfo.summary + '\n\n' : '') +
    $_(bodyKey(kind, staleResult)) +
    // #360 T27: 「Pull で上書き」の範囲。比較できたときは重なった箇所だけ、できなかったときは全部
    overwriteScopeNote(kind, params.merge, $_) +
    // #332 B: 判定不能（check_failed）のときは、どの選択もネットワークが要ることを添える
    (kind === 'stale-push' && staleResult?.status === 'check_failed'
      ? '\n\n' + $_('modal.pushNeedsNetwork')
      : '') +
    diagnostic +
    '\n\n' +
    $_('modal.conflictBugReportHint')
  recordDiag('conflict-dialog', {
    dialogKind: kind,
    localSha:
      staleResult?.status === 'stale' ? staleResult.localCommitSha : lastKnownCommitSha.value,
    remoteSha: staleResult?.status === 'stale' ? staleResult.remoteCommitSha : null,
  })
  const buttons = buttonsFor(kind, disablePush, $_)

  const choice = (await choiceAsync(
    body,
    buttons,
    'center',
    mergeInfo?.detail
  )) as ConflictDialogChoice
  // #317: 選択を記録（null＝モーダル外クリック等は cancel 扱いと同じ）。戻り値は変えない
  recordDiag('conflict-choice', {
    dialogKind: kind,
    choice: choice === 'pull' || choice === 'push' ? choice : 'cancel',
  })
  return choice
}
