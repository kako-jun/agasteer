/**
 * Pull の読み込み基盤（副作用層・#332 A）
 *
 * Pull は「1 つのコミットの完全な状態を全部読めた時だけ成功」とする。
 * そのために、ブランチの ref を必須にして、tree と本文を同じコミットに固定する。
 * 競合比較用の `fetchCommitSnapshot`（snapshot.ts）が守る規則と揃える。
 *
 * - ref が 404/409 の場合だけ空リポジトリとして空の成功にする（ref の失敗は Pull の失敗）
 * - tree はコミット SHA で読む（読んでいる間にブランチが進んでも混ざらない）
 * - tree が 404/409 の場合は、そのコミットの tree が空 tree のときだけ空の成功にする
 * - metadata.json は tree にあるのに読めないなら失敗。ファイルの内容自体が壊れている
 *   （blob の SHA が tree と一致するのに JSON として読めない）ときだけ初期値で続行する
 */

import type { Metadata } from '../../types'
import { isRateLimitedFailure, type RemoteFailure, type SyncRemote } from '../remote'
import type { RateLimitInfo } from './rate-limit'
import { normalizePulledMetadata } from './metadata'
import { calculateGitBlobShaFromBytes } from './sha'

export interface PullTreeEntry {
  path: string
  type: string
  sha: string
}

/** 呼び出し側（Home / アーカイブ）ごとのエラーコード */
export interface PullErrorCodes {
  refRateLimited: string
  refFailed: string
  treeRateLimited: string
  treeFailed: string
  treeTruncated: string
  commitFailed: string
  commitRateLimited: string
  /** tree が 404/409 なのに、コミットの tree が空 tree でない */
  treeMissing: string
  metadataFetchFailed: string
  metadataUnreadable: string
}

export interface PullFailure {
  success: false
  message: string
  errorCode: string
  httpStatus?: number
  rateLimitInfo?: RateLimitInfo
}

export type PullBase =
  | { kind: 'ready'; commitSha: string; entries: PullTreeEntry[] }
  /** 正当な空（空リポジトリ: commitSha なし / 全ファイル削除: 空 tree のコミット） */
  | { kind: 'empty'; commitSha?: string }
  | { kind: 'failed'; failure: PullFailure }

function failed(failure: PullFailure): PullBase {
  return { kind: 'failed', failure }
}

/**
 * レート制限なら rateLimited、そうでなければ message・errorCode で、HTTP ステータスを添えた失敗にする。
 * 権限不足の 403（GitLab だけ）は、その段階の E コードのまま固定文言 `settings.gitlab.scopeMissing`（#384）
 */
function httpPullFailure(
  failure: Extract<RemoteFailure, { kind: 'http' }>,
  message: string,
  errorCode: string,
  rateLimitedCode: string
): PullFailure {
  if (failure.insufficientScope) {
    return {
      success: false,
      message: 'settings.gitlab.scopeMissing',
      errorCode,
      httpStatus: failure.httpStatus,
    }
  }
  if (isRateLimitedFailure(failure)) {
    return {
      success: false,
      message: 'github.rateLimited',
      errorCode: rateLimitedCode,
      httpStatus: failure.httpStatus,
      rateLimitInfo: failure.rateLimitInfo,
    }
  }
  return { success: false, message, errorCode, httpStatus: failure.httpStatus }
}

/** リポジトリ情報の読み取りの失敗のエラーコード（Home / アーカイブ） */
export interface RepoInfoErrorCodes {
  notFound: string
  rateLimited: string
  /** 401 の専用のコード。無ければ 401 も `failed` */
  noPermission?: string
  failed: string
}

/**
 * Pull の最初のリポジトリ情報の読み取りの HTTP の失敗（純粋関数）。
 * 404 は repoNotFound（GitLab は repoNotFoundOrNoAccess）、レート制限は rateLimited、401 は（コードがあれば）
 * noPermission（GitLab は `settings.gitlab.invalidToken`）、それ以外は repoFetchFailed。
 * 権限不足の 403（GitLab だけ）は `failed` のコードのまま固定文言 `settings.gitlab.scopeMissing`（#384）。
 * GitLab は見えないプロジェクトにも 404 を返すので、404 の文言に「アクセス権がない」も含める（§3.4。#384 PR 12b）。
 * GitLab の 401 はトークンが無効か期限切れ（最長 1 年）のときだけなので、コードは同じまま（`noPermission`、無ければ
 * `failed`）文言だけ「無効か期限切れ」にする（§4.14 の直し 1）
 */
export function repoInfoPullFailure(
  failure: Extract<RemoteFailure, { kind: 'http' }>,
  codes: RepoInfoErrorCodes,
  provider: 'github' | 'gitlab' = 'github'
): PullFailure {
  const fail = (message: string, errorCode: string): PullFailure => ({
    success: false,
    message,
    errorCode,
    httpStatus: failure.httpStatus,
  })
  if (failure.insufficientScope) return fail('settings.gitlab.scopeMissing', codes.failed)
  if (failure.httpStatus === 404) {
    const message = provider === 'gitlab' ? 'github.repoNotFoundOrNoAccess' : 'github.repoNotFound'
    return fail(message, codes.notFound)
  }
  if (isRateLimitedFailure(failure)) {
    return {
      ...fail('github.rateLimited', codes.rateLimited),
      rateLimitInfo: failure.rateLimitInfo,
    }
  }
  if (failure.httpStatus === 401 && provider === 'gitlab') {
    return fail('settings.gitlab.invalidToken', codes.noPermission ?? codes.failed)
  }
  if (failure.httpStatus === 401 && codes.noPermission) {
    return fail('github.noPermission', codes.noPermission)
  }
  return fail('github.repoFetchFailed', codes.failed)
}

/**
 * ブランチの ref → コミット → tree を読み、Pull の基準となるコミットと tree を確定する。
 *
 * fixedCommitSha を渡すと ref を読まず、そのコミットの tree を読む（#332 D: アーカイブを
 * 最後に同期したコミットで読む）。tree の 404/409 の扱いは ref から辿る場合と同じ
 */
export async function resolvePullBase(
  remote: SyncRemote,
  branch: string,
  codes: PullErrorCodes,
  fixedCommitSha?: string
): Promise<PullBase> {
  let commitSha: string
  if (fixedCommitSha) {
    commitSha = fixedCommitSha
  } else {
    const head = await resolveBranchHead(remote, branch, codes)
    if (typeof head !== 'string') return head
    commitSha = head
  }
  return readCommitTree(remote, commitSha, codes)
}

/** ref を読んでブランチ先頭のコミット SHA を返す。読めなければ空リポジトリ / 失敗 */
async function resolveBranchHead(
  remote: SyncRemote,
  branch: string,
  codes: PullErrorCodes
): Promise<string | PullBase> {
  // cache: 'no-store' は必須。キャッシュで古い SHA を拾うと stale 検出が狂う。
  const head = await remote.getHead(branch, { cache: 'no-store' })
  // ブランチが無い・空リポジトリ → 空
  if (head.kind === 'empty') return { kind: 'empty' }
  if (head.kind === 'failed') {
    const f = head.failure
    if (f.kind === 'http') {
      return failed(
        httpPullFailure(f, 'github.branchFetchFailed', codes.refFailed, codes.refRateLimited)
      )
    }
    return failed({
      success: false,
      message: 'github.branchFetchFailed',
      errorCode: codes.refFailed,
    })
  }
  return head.commitSha
}

/** コミットの tree を読む（コミット SHA は不変なので、tree は常にコミットで読む） */
async function readCommitTree(
  remote: SyncRemote,
  commitSha: string,
  codes: PullErrorCodes
): Promise<PullBase> {
  const tree = await remote.readTree(commitSha, { purpose: 'pull', cache: 'no-store' })
  if (tree.kind === 'empty') return { kind: 'empty', commitSha }
  if (tree.kind === 'ready') {
    return { kind: 'ready', commitSha, entries: (tree.entries as PullTreeEntry[] | null) || [] }
  }
  const f = tree.failure
  if (tree.stage === 'commit') {
    if (f.kind === 'http') {
      return failed(
        httpPullFailure(f, 'github.commitFetchFailed', codes.commitFailed, codes.commitRateLimited)
      )
    }
    return failed({
      success: false,
      message: 'github.commitFetchFailed',
      errorCode: codes.commitFailed,
    })
  }
  switch (f.kind) {
    case 'http':
      return failed(
        httpPullFailure(f, 'github.treeFetchFailed', codes.treeFailed, codes.treeRateLimited)
      )
    case 'truncated':
      return failed({
        success: false,
        message: 'github.treeTruncated',
        errorCode: codes.treeTruncated,
      })
    case 'treeMissing':
      return failed({
        success: false,
        message: 'github.treeFetchFailed',
        errorCode: codes.treeMissing,
        httpStatus: f.httpStatus,
      })
    case 'malformed':
      return failed({
        success: false,
        message: 'github.treeFetchFailed',
        errorCode: codes.treeFailed,
      })
  }
}

export type MetadataReadResult =
  | {
      ok: true
      metadata: Metadata
      /**
       * ファイル自体が壊れていたので、中身は初期値（#394）。呼び出し側は、手元の構造を引き継ぐ
       * （`carryOverLocalMetadata`）ことで静かな初期化を避け、警告を出す。正常に読めたときは付かない
       */
      repaired?: true
    }
  | { ok: false; failure: PullFailure }

/**
 * tree にある metadata.json を blob API で読む。
 * 取得できない・内容を取り出せないなら失敗。ファイル自体が壊れている
 * （blob の SHA が tree のエントリと一致するのに JSON として読めない）ときだけ、初期値に `repaired: true` を付けて返す。
 */
export async function readPulledMetadata(
  remote: SyncRemote,
  entry: PullTreeEntry,
  codes: PullErrorCodes
): Promise<MetadataReadResult> {
  const blob = await remote.readBlob(entry.sha)
  const unreadable: MetadataReadResult = {
    ok: false,
    failure: {
      success: false,
      message: 'github.metadataUnreadable',
      errorCode: codes.metadataUnreadable,
    },
  }
  if (blob.kind === 'failed') {
    // 応答が壊れている（ファイルの問題かどうか分からない）→ 失敗
    if (blob.failure.kind !== 'http') return unreadable
    return {
      ok: false,
      failure: httpPullFailure(
        blob.failure,
        'github.metadataFetchFailed',
        codes.metadataFetchFailed,
        codes.metadataFetchFailed
      ),
    }
  }

  // 元のバイト列を保つ。文字列に直すと BOM の除去や不正な UTF-8 の置換で内容が変わり、
  // blob SHA の照合が一致しなくなる
  const bytes = blob.bytes
  const jsonText = new TextDecoder().decode(bytes)
  try {
    return { ok: true, metadata: normalizePulledMetadata(JSON.parse(jsonText)) }
  } catch {
    // 受け取った内容が、tree の指す blob と同一ならファイル自体が壊れている → 初期値で続行
    if ((await calculateGitBlobShaFromBytes(bytes)) === entry.sha) {
      console.warn('metadata.json is invalid in the repository, using defaults')
      return {
        ok: true,
        metadata: { version: 1, notes: {}, leaves: {}, pushCount: 0 },
        repaired: true,
      }
    }
    return unreadable
  }
}
