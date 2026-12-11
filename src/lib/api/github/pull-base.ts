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
import type { HostingProvider } from '../hosting'
import { parseRateLimitResponse, type RateLimitInfo } from './rate-limit'
import { decodeBase64ToBytes } from './encoding'
import { normalizePulledMetadata } from './metadata'
import { calculateGitBlobShaFromBytes } from './sha'

// ファイルが 1 つも無い tree の SHA（git で固定）。全ファイルを削除した HEAD が指す
export const EMPTY_TREE_SHA = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'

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
 * ブランチの ref → コミット → tree を読み、Pull の基準となるコミットと tree を確定する。
 *
 * fixedCommitSha を渡すと ref を読まず、そのコミットの tree を読む（#332 D: アーカイブを
 * 最後に同期したコミットで読む）。tree の 404/409 の扱いは ref から辿る場合と同じ
 */
export async function resolvePullBase(
  repoName: string,
  branch: string,
  provider: HostingProvider,
  codes: PullErrorCodes,
  fixedCommitSha?: string
): Promise<PullBase> {
  let commitSha: string
  if (fixedCommitSha) {
    commitSha = fixedCommitSha
  } else {
    const head = await resolveBranchHead(repoName, branch, provider, codes)
    if (typeof head !== 'string') return head
    commitSha = head
  }
  return readCommitTree(repoName, commitSha, provider, codes)
}

/** ref を読んでブランチ先頭のコミット SHA を返す。読めなければ空リポジトリ / 失敗 */
async function resolveBranchHead(
  repoName: string,
  branch: string,
  provider: HostingProvider,
  codes: PullErrorCodes
): Promise<string | PullBase> {
  // cache: 'no-store' は必須。キャッシュで古い SHA を拾うと stale 検出が狂う。
  const refReq = provider.getRef(repoName, branch, { cache: 'no-store' })
  const refRes = await fetch(refReq.url, refReq.init)
  const refRate = parseRateLimitResponse(refRes)
  if (refRate.isRateLimited) {
    return failed({
      success: false,
      message: 'github.rateLimited',
      errorCode: codes.refRateLimited,
      httpStatus: refRes.status,
      rateLimitInfo: refRate,
    })
  }
  // 404: ブランチが無い / 409: Git Repository is empty（GitHub APIの仕様）→ 空リポジトリ
  if (refRes.status === 404 || refRes.status === 409) return { kind: 'empty' }
  if (!refRes.ok) {
    return failed({
      success: false,
      message: 'github.branchFetchFailed',
      errorCode: codes.refFailed,
      httpStatus: refRes.status,
    })
  }
  const refData = await refRes.json()
  const commitSha: unknown = refData?.object?.sha
  if (typeof commitSha !== 'string' || !commitSha) {
    return failed({
      success: false,
      message: 'github.branchFetchFailed',
      errorCode: codes.refFailed,
    })
  }
  return commitSha
}

/** コミットの tree を読む（コミット SHA は不変なので、tree は常にコミットで読む） */
async function readCommitTree(
  repoName: string,
  commitSha: string,
  provider: HostingProvider,
  codes: PullErrorCodes
): Promise<PullBase> {
  const treeReq = provider.getTree(repoName, commitSha, { recursive: true }, { cache: 'no-store' })
  const treeRes = await fetch(treeReq.url, treeReq.init)
  const treeRate = parseRateLimitResponse(treeRes)
  if (treeRate.isRateLimited) {
    return failed({
      success: false,
      message: 'github.rateLimited',
      errorCode: codes.treeRateLimited,
      httpStatus: treeRes.status,
      rateLimitInfo: treeRate,
    })
  }

  if (treeRes.status === 404 || treeRes.status === 409) {
    // 空 tree は取得すると 404 になり得る。そのコミットの tree が空 tree のときだけ空の成功にする
    const commitReq = provider.getCommit(repoName, commitSha, { cache: 'no-store' })
    const commitRes = await fetch(commitReq.url, commitReq.init)
    const commitRate = parseRateLimitResponse(commitRes)
    if (commitRate.isRateLimited) {
      return failed({
        success: false,
        message: 'github.rateLimited',
        errorCode: codes.commitRateLimited,
        httpStatus: commitRes.status,
        rateLimitInfo: commitRate,
      })
    }
    if (!commitRes.ok) {
      return failed({
        success: false,
        message: 'github.commitFetchFailed',
        errorCode: codes.commitFailed,
        httpStatus: commitRes.status,
      })
    }
    const commitData = await commitRes.json()
    if (commitData?.tree?.sha === EMPTY_TREE_SHA) return { kind: 'empty', commitSha }
    return failed({
      success: false,
      message: 'github.treeFetchFailed',
      errorCode: codes.treeMissing,
      httpStatus: treeRes.status,
    })
  }
  if (!treeRes.ok) {
    return failed({
      success: false,
      message: 'github.treeFetchFailed',
      errorCode: codes.treeFailed,
      httpStatus: treeRes.status,
    })
  }

  const treeData = await treeRes.json()
  if (treeData.truncated) {
    return failed({
      success: false,
      message: 'github.treeTruncated',
      errorCode: codes.treeTruncated,
    })
  }
  return { kind: 'ready', commitSha, entries: (treeData.tree as PullTreeEntry[]) || [] }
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
  repoName: string,
  provider: HostingProvider,
  entry: PullTreeEntry,
  codes: PullErrorCodes
): Promise<MetadataReadResult> {
  const blobReq = provider.getBlob(repoName, entry.sha)
  const blobRes = await fetch(blobReq.url, blobReq.init)
  const rate = parseRateLimitResponse(blobRes)
  if (rate.isRateLimited) {
    return {
      ok: false,
      failure: {
        success: false,
        message: 'github.rateLimited',
        errorCode: codes.metadataFetchFailed,
        httpStatus: blobRes.status,
        rateLimitInfo: rate,
      },
    }
  }
  if (!blobRes.ok) {
    return {
      ok: false,
      failure: {
        success: false,
        message: 'github.metadataFetchFailed',
        errorCode: codes.metadataFetchFailed,
        httpStatus: blobRes.status,
      },
    }
  }

  const unreadable: MetadataReadResult = {
    ok: false,
    failure: {
      success: false,
      message: 'github.metadataUnreadable',
      errorCode: codes.metadataUnreadable,
    },
  }
  // 元のバイト列を保つ。文字列に直すと BOM の除去や不正な UTF-8 の置換で内容が変わり、
  // blob SHA の照合が一致しなくなる
  let bytes: Uint8Array
  let jsonText: string
  try {
    const blobData = await blobRes.json()
    bytes = decodeBase64ToBytes(blobData.content)
    jsonText = new TextDecoder().decode(bytes)
  } catch {
    // 応答が壊れている（ファイルの問題かどうか分からない）→ 失敗
    return unreadable
  }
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
