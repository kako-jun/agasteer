/**
 * GitLab の Push の段階ごとの部品（#381。設計書 docs/development/gitlab-design.md §1.2・§4.9）
 *
 * `GitLabRemote.commitTree` が、送る前の検査 → 照合値（metadata.json の `last_commit_id`）→ 先端の読み直し →
 * 送信と応答の分類、の順に呼ぶ。差分と検算そのものは純関数の `gitlab-actions.ts`。ここは通信と診断の記録を持つ。
 * 照合値は不変の `ref=H0` で読むので、読み直しより前に取る（読み直しから送信までを 1 往復にする）
 */

import { NOTES_METADATA_PATH } from '../github/paths'
import { recordDiag } from '../../diagnostics/record'
import {
  buildGitLabActions,
  verifyGitLabActions,
  type ActionsErrorCode,
  type GitLabAction,
} from './gitlab-actions'
import { GITLAB_REDIRECT, gitlabFailure, gitlabGet, type GitLabClient } from './gitlab-http'
import type { CommitTreePlan, CommitTreeResult, HeadResult } from './types'

/** コミットメッセージ（GitHub と同じ文言。履歴上の見分けはこれでつく。§1.2） */
const COMMIT_MESSAGE = 'Agasteer pushed notes'

/** 段階の結果: 次の段階へ渡す値か、`commitTree` がそのまま返す失敗 */
export type CommitStep<T> = { kind: 'next'; value: T } | { kind: 'stop'; result: CommitTreeResult }

const next = <T>(value: T): CommitStep<T> => ({ kind: 'next', value })
const stop = (result: CommitTreeResult): CommitStep<never> => ({ kind: 'stop', result })

/**
 * 1. 送る前の検査: 差分を作り、検算する（送ってはいけないものを全部止める）。止めたときは何も送らず、
 * 診断に固定分類だけを残す（呼び出し側の写像では E-1017。応答が無いので、通信エラーと見分けるのは診断だけ）
 */
export async function prepareActions(plan: CommitTreePlan): Promise<CommitStep<GitLabAction[]>> {
  const notSent = (code: ActionsErrorCode): CommitStep<never> => {
    recordDiag('commit-failed', { reason: code })
    // パスの重なりだけは利用者が直せる（名前を変える）ので、印を付けて専用の文言にする（#384）
    const failure =
      code === 'duplicate-path'
        ? { kind: 'malformed' as const, duplicatePath: true as const }
        : { kind: 'malformed' as const }
    return stop({ kind: 'failed', stage: 'commit', failure })
  }
  if (plan.baseCommitSha !== null && plan.baseEntries === undefined) return notSent('self-check')
  const baseEntries = plan.baseEntries ?? []
  const built = await buildGitLabActions(baseEntries, plan.entries)
  if (built.kind === 'error') {
    console.warn('GitLabRemote.commitTree: actions were not built:', built.reason)
    return notSent(built.code)
  }
  // 変更が無ければ呼び出し側が先に成功で返す。ここで空のコミットは作らない
  if (built.actions.length === 0) return notSent('self-check')
  const verified = await verifyGitLabActions(baseEntries, built.actions, plan.entries)
  if (verified.kind === 'error') {
    console.warn('GitLabRemote.commitTree: actions did not pass the check:', verified.reason)
    return notSent(verified.code)
  }
  return next(built.actions)
}

/**
 * 2. 照合値: C22 の窓を Agasteer 同士の同時 Push に対して閉じる。metadata.json の update・delete にだけ、
 * H0 での最終コミットを `last_commit_id` で付ける。Agasteer の Push は毎回 metadata.json（pushCount）を
 * 書き換えるので、H0 から送信までの間に他端末が Push していれば、GitLab が 400
 * （The file has changed since you started editing it）で拒否する（同じパスの編集を黙って上書きしない）。
 * metadata.json に触れない他のコミット（GitLab の Web の編集・他のツール）には、読み直しから送信までの
 * 1 往復分の窓が残る（§1.2）。全ファイルに付けると、ファイルの数だけリクエストが増えるので付けない
 */
export async function attachLastCommitId(
  client: GitLabClient,
  actions: GitLabAction[],
  baseCommitSha: string | null
): Promise<CommitStep<GitLabAction[]>> {
  const metaIndex = actions.findIndex(
    (a) => a.file_path === NOTES_METADATA_PATH && a.action !== 'create'
  )
  if (metaIndex < 0 || baseCommitSha === null) return next(actions)
  const got = await fetchLastCommitId(client, baseCommitSha)
  if (got.kind === 'stop') return got
  const guarded = actions.slice()
  guarded[metaIndex] = { ...guarded[metaIndex], last_commit_id: got.value } as GitLabAction
  return next(guarded)
}

/**
 * metadata.json の H0 での最終コミット（`ref` はブランチ名でなく H0。読んだあとに先端が動いても値は変わらない）。
 * 読めなければ送らない（照合の値が無いまま送ると窓が開いたままになる）。失敗は `other` で記録する
 */
async function fetchLastCommitId(
  client: GitLabClient,
  baseCommitSha: string
): Promise<CommitStep<string>> {
  const url =
    `${client.projectUrl}/repository/files/${encodeURIComponent(NOTES_METADATA_PATH)}` +
    `?ref=${encodeURIComponent(baseCommitSha)}`
  let res: Response
  try {
    res = await gitlabGet(client, url, { cache: 'no-store' })
  } catch (e) {
    // 通信の例外は呼び出し側で E-1017 になる。応答が無いので httpStatus なし
    recordDiag('commit-failed', { reason: 'other' })
    throw e
  }
  if (!res.ok) {
    recordDiag('commit-failed', { httpStatus: res.status, reason: 'other' })
    return stop({ kind: 'failed', stage: 'commit', failure: await gitlabFailure(res) })
  }
  let lastCommitId: unknown
  try {
    lastCommitId = (await res.json())?.last_commit_id
  } catch {
    lastCommitId = undefined
  }
  if (typeof lastCommitId !== 'string' || !lastCommitId) {
    recordDiag('commit-failed', { httpStatus: res.status, reason: 'other' })
    return stop({
      kind: 'failed',
      stage: 'commit',
      failure: { kind: 'malformed', httpStatus: res.status },
    })
  }
  return next(lastCommitId)
}

/**
 * 3. 読み直しの判定: 送る直前に読んだ先端が H0 から動いていたら送らない（同時 Push で負けた。取得し直して比較の流れへ）。
 * 読み直しの失敗は先端の読み取りの失敗なので、GitHub の HEAD の取得と同じ写像（E-1005・429 は E-1003）に乗せる段階 `head`。
 * 送ってよければ null
 */
export function rereadResult(
  head: HeadResult,
  baseCommitSha: string | null
): CommitTreeResult | null {
  if (head.kind === 'failed') return { kind: 'failed', stage: 'head', failure: head.failure }
  const moved =
    baseCommitSha === null
      ? head.kind === 'ok'
      : head.kind === 'ok' && head.commitSha !== baseCommitSha
  if (moved) {
    recordDiag('commit-failed', { reason: 'head-moved' })
    return { kind: 'failed', stage: 'ref', failure: { kind: 'headMoved' }, raced: true }
  }
  if (baseCommitSha !== null && head.kind === 'empty') {
    return { kind: 'failed', stage: 'head', failure: { kind: 'http', httpStatus: 404 } }
  }
  return null
}

/**
 * 4. 送信と応答: Commits API を 1 回（`force`・`start_sha`・作者なし。再送しない。E-3）。
 * 成功でない応答は `rejected`、2xx は `accepted` で読む
 */
export async function sendCommit(
  client: GitLabClient,
  branch: string,
  actions: GitLabAction[],
  baseCommitSha: string | null
): Promise<CommitTreeResult> {
  const res = await fetch(`${client.projectUrl}/repository/commits`, {
    method: 'POST',
    headers: { 'PRIVATE-TOKEN': client.token, 'Content-Type': 'application/json' },
    redirect: GITLAB_REDIRECT,
    body: JSON.stringify({ branch, commit_message: COMMIT_MESSAGE, actions }),
  })
  return res.ok ? accepted(res, baseCommitSha) : rejected(res)
}

/** 同時 Push の負けとみなす 400 の分類 */
const RACED_REJECTIONS: ReadonlySet<CommitRejection> = new Set([
  'file-changed',
  'already-exists',
  'missing',
  'ref-moved',
])

async function rejected(res: Response): Promise<CommitTreeResult> {
  const reason = await rejectionReason(res)
  recordDiag('commit-failed', { httpStatus: res.status, reason })
  // 同時 Push で負けた（`last_commit_id` の照合・既にあるパス・無いパス・ブランチの更新の比較）。取得し直して比較の流れへ。
  // 検算で全 action が H0 に対して正しいことを確かめ、読み直しで先端が H0 だと確かめているので、
  // 「既にある」「無い」は読み直しのあとに着地した他のコミットからしか来ない
  if (res.status === 400 && RACED_REJECTIONS.has(reason)) {
    return {
      kind: 'failed',
      stage: 'commit',
      failure: { kind: 'http', httpStatus: 400 },
      raced: true,
    }
  }
  // 保護ブランチで拒否された（E-1016。専用の文言 `github.protectedBranch`。#384）
  if (reason === 'protected') {
    return {
      kind: 'failed',
      stage: 'ref',
      failure: { kind: 'http', httpStatus: res.status, protectedBranch: true },
    }
  }
  return { kind: 'failed', stage: 'commit', failure: await gitlabFailure(res) }
}

async function accepted(res: Response, baseCommitSha: string | null): Promise<CommitTreeResult> {
  let data: { id?: unknown; parent_ids?: unknown } | null
  try {
    data = await res.json()
  } catch {
    data = null
  }
  const id = data?.id
  if (typeof id !== 'string' || !id) {
    // コミットは着地している可能性がある（呼び出し側で E-1017。次の stale 判定が先端を見る）
    recordDiag('commit-failed', { httpStatus: res.status, reason: 'other' })
    return {
      kind: 'failed',
      stage: 'commit',
      failure: { kind: 'malformed', httpStatus: res.status },
    }
  }
  const parents = data?.parent_ids
  const parentSha = Array.isArray(parents) && typeof parents[0] === 'string' ? parents[0] : null
  // 親が H0 でなければ、他端末のコミットの上に積まれた。成功扱いにするかは呼び出し側が決める（§1.2）
  if (parentSha !== baseCommitSha) {
    recordDiag('commit-failed', { httpStatus: res.status, reason: 'parent-moved' })
  }
  return { kind: 'ok', commitSha: id, parentSha }
}

type CommitRejection =
  | 'file-changed'
  | 'already-exists'
  | 'missing'
  | 'ref-moved'
  | 'protected'
  | 'other'

/** 応答の `message` を文字列にする（文字列・配列・オブジェクトのどれでも。読めなければ空） */
function messageText(message: unknown): string {
  if (typeof message === 'string') return message
  if (Array.isArray(message)) return message.map(messageText).join(' ')
  if (message && typeof message === 'object') {
    return Object.values(message as Record<string, unknown>)
      .map(messageText)
      .join(' ')
  }
  return ''
}

/**
 * Commits API の失敗の応答を、固定の分類にする（本文はここでしか読まず、記録しない）。
 * 文言は実測（C1・C4・C14）と GitLab の実装の文言。判別できなければ `other`（一般の失敗に倒す）
 */
async function rejectionReason(res: Response): Promise<CommitRejection> {
  let text = ''
  try {
    const body = await res.clone().json()
    text = messageText(body?.message ?? body?.error ?? '')
  } catch {
    try {
      text = await res.clone().text()
    } catch {
      text = ''
    }
  }
  if (res.status === 400) {
    if (text.includes('The file has changed since you started editing it')) return 'file-changed'
    if (text.includes('A file with this name already exists')) return 'already-exists'
    if (text.includes("A file with this name doesn't exist")) return 'missing'
    if (text.includes('reference does not point to expected object')) return 'ref-moved'
  }
  if (
    (res.status === 400 || res.status === 403) &&
    (text.includes('You are not allowed to push into this branch') ||
      text.includes('protected branch'))
  ) {
    return 'protected'
  }
  return 'other'
}
