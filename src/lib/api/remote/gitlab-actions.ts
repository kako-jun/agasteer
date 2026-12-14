/**
 * GitLab の Push の actions（#360 PR 9・#381）。純関数だけ
 *
 * GitHub は目標の tree を `base_tree` ＋差分で送って作り直すが（#426。できる tree は丸ごと送った場合と同じ）、GitLab の Commits API は「先端の tree に当てる差分」
 * （actions）を受け取る。ここでは、H0 の tree と目標の tree から actions を作り（`buildGitLabActions`）、
 * 送る前に「H0 の tree ＋ actions ＝ 目標の tree」になることを、GitLab の適用規則どおりに検算する
 * （`verifyGitLabActions`）。設計書 gitlab-design.md §1.2、実測は gitlab-probe-results.md の C4・C10・C20。
 *
 * - 比べるのは `.agasteer/notes/` と `.agasteer/archive/` の下の blob だけ（GitHub もこの 2 つだけを作り直す）。
 *   それ以外のパスには `update`・`delete` を出さない（GitHub の preserveItems と同じ）。例外は、H0 に無いパスへの
 *   空ファイルの `create` で、空リポジトリの最初の Push のルートの `.gitkeep` がこれに当たる
 * - 順序は `delete` → `update` → `create`（同じ種類の中はパスの昇順）。ファイルとディレクトリの入れ替えで、
 *   `create` が先に来ると黙って落ちる組がある（C4）
 * - `move`・作者・mode は使わない
 * - `.`・`..`・空の段を含むパスは送らない（GitLab は途中の `..` を黙って解決し、別の場所に書く。C10）
 * - 目標に同じパスが 2 回ある入力は送らない（どちらを書くべきか決まらない。黙って片方に寄せない）
 */

import type { TreeItem } from '../github/push-tree'
import { ARCHIVE_PATH, NOTES_PATH } from '../github/paths'
import { calculateGitBlobSha, calculateGitBlobShaFromBytes } from '../github/sha'
import { decodeBase64ToBytes, encodeContent } from '../github/encoding'
import type { RemoteTreeEntry } from './types'

/** Commits API の action 1 件（送る形そのまま） */
export type GitLabAction =
  | { action: 'delete'; file_path: string; last_commit_id?: string }
  | {
      action: 'update'
      file_path: string
      encoding: 'base64'
      content: string
      last_commit_id?: string
    }
  /** `content` を省いた `create` は空ファイルになる（C20） */
  | { action: 'create'; file_path: string; encoding: 'base64'; content?: string }

/**
 * 送らずに止めた理由の固定分類（診断 `commit-failed` の `reason` にそのまま使う）。
 * unsafe-path = `.`・`..`・空の段・先頭の `/` を含むパス、duplicate-path = 目標に同じパスが 2 回ある、
 * self-check = それ以外の不整合（内容の無い新しい SHA・検算の不一致）
 */
export type ActionsErrorCode = 'unsafe-path' | 'duplicate-path' | 'self-check'

export type BuildActionsResult =
  | { kind: 'ok'; actions: GitLabAction[] }
  | { kind: 'error'; code: ActionsErrorCode; reason: string }

export type VerifyActionsResult =
  | { kind: 'ok' }
  | { kind: 'error'; code: ActionsErrorCode; reason: string }

/** 空の blob の SHA（`.gitkeep`） */
const EMPTY_BLOB_SHA = 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391'

const ORDER: Record<GitLabAction['action'], number> = { delete: 0, update: 1, create: 2 }

/** 作り直しの対象（`.agasteer/notes/`・`.agasteer/archive/` の下）か */
function inScope(path: string): boolean {
  return path.startsWith(`${NOTES_PATH}/`) || path.startsWith(`${ARCHIVE_PATH}/`)
}

/**
 * GitLab に送ってよいパスか。空・先頭の `/`・空の段・`.`・`..` の段を拒否する（C10。#372 の名前の置き換えの多重の守り）
 */
export function isSafeActionPath(path: string): boolean {
  if (path === '' || path.startsWith('/')) return false
  return path.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..')
}

/** tree のエントリから blob だけを path → SHA にする */
function blobMap(entries: RemoteTreeEntry[]): Map<string, string> {
  const out = new Map<string, string>()
  for (const e of entries) if (e.type === 'blob') out.set(e.path, e.sha)
  return out
}

interface TargetBlob {
  sha: string
  /** 新しい内容（UTF-8 のテキスト）。既存の blob の再利用なら undefined */
  content?: string
}

/**
 * 目標のファイル集合を path → {SHA, 内容} にする。同じパスが 2 回あれば null（どちらを書くべきか決まらないので、
 * 黙ってどちらかに寄せず、送らずに失敗させる）
 */
async function targetMap(entries: TreeItem[]): Promise<Map<string, TargetBlob> | null> {
  const out = new Map<string, TargetBlob>()
  for (const e of entries) {
    if (e.type !== 'blob') continue
    if (out.has(e.path)) return null
    if (e.content !== undefined) {
      out.set(e.path, { sha: await calculateGitBlobSha(e.content), content: e.content })
    } else if (e.sha) {
      out.set(e.path, { sha: e.sha })
    } else {
      // 内容も SHA も無い項目は、何を書けばよいか決まらない
      out.set(e.path, { sha: '' })
    }
  }
  return out
}

/**
 * H0 の tree（`baseEntries`）と目標の tree（`targetEntries`）から、Commits API の actions を作る。
 * 送ってはいけない入力（危ないパス・内容の無い新しい SHA）は `error` にする（送らずに失敗させる）
 */
export async function buildGitLabActions(
  baseEntries: RemoteTreeEntry[],
  targetEntries: TreeItem[]
): Promise<BuildActionsResult> {
  const base = blobMap(baseEntries)
  const target = await targetMap(targetEntries)
  if (!target) return { kind: 'error', code: 'duplicate-path', reason: 'duplicate path' }
  const actions: GitLabAction[] = []

  for (const [path, t] of target) {
    const baseSha = base.get(path)
    if (baseSha === t.sha) continue // 同じ内容は送らない（GitHub の SHA 再利用と同じ）
    if (baseSha === undefined) {
      // 新しいパス。内容があれば作る。内容が無ければ、空ファイル（`.gitkeep`）のときだけ作れる
      if (t.content !== undefined) {
        actions.push(
          t.content === ''
            ? { action: 'create', file_path: path, encoding: 'base64' }
            : {
                action: 'create',
                file_path: path,
                encoding: 'base64',
                content: encodeContent(t.content),
              }
        )
      } else if (t.sha === EMPTY_BLOB_SHA) {
        actions.push({ action: 'create', file_path: path, encoding: 'base64' })
      } else {
        return { kind: 'error', code: 'self-check', reason: 'new path without content' }
      }
      continue
    }
    // 内容が違う。作り直しの対象の外は触らない（検算で目標と合わず、送らずに失敗になる）
    if (!inScope(path)) continue
    if (t.content !== undefined) {
      actions.push({
        action: 'update',
        file_path: path,
        encoding: 'base64',
        content: encodeContent(t.content),
      })
    } else if (t.sha === EMPTY_BLOB_SHA) {
      actions.push({ action: 'update', file_path: path, encoding: 'base64', content: '' })
    } else {
      return { kind: 'error', code: 'self-check', reason: 'changed path without content' }
    }
  }

  for (const path of base.keys()) {
    if (!target.has(path) && inScope(path)) actions.push({ action: 'delete', file_path: path })
  }

  for (const a of actions) {
    if (!isSafeActionPath(a.file_path))
      return { kind: 'error', code: 'unsafe-path', reason: 'unsafe path' }
  }

  actions.sort((a, b) =>
    ORDER[a.action] !== ORDER[b.action]
      ? ORDER[a.action] - ORDER[b.action]
      : a.file_path < b.file_path
        ? -1
        : a.file_path > b.file_path
          ? 1
          : 0
  )
  return { kind: 'ok', actions }
}

/** その時点のファイル集合で、`path` がディレクトリ（下にファイルがある）か */
function isDirectory(files: Map<string, string>, path: string): boolean {
  const prefix = `${path}/`
  for (const p of files.keys()) if (p.startsWith(prefix)) return true
  return false
}

/** その時点のファイル集合で、`path` の親のどれかがファイルか */
function hasFileAncestor(files: Map<string, string>, path: string): boolean {
  const segs = path.split('/')
  for (let i = 1; i < segs.length; i++) {
    if (files.has(segs.slice(0, i).join('/'))) return true
  }
  return false
}

/** 内容が base64 として読めない action（例外を投げずに、送らない検算の失敗にする） */
const NOT_BASE64: VerifyActionsResult = {
  kind: 'error',
  code: 'self-check',
  reason: 'content is not base64',
}

/** action の内容の blob SHA。内容が base64 として読めなければ null */
async function actionBlobSha(a: GitLabAction): Promise<string | null> {
  if (a.action === 'delete') return ''
  if (a.content === undefined || a.content === '') return EMPTY_BLOB_SHA
  let bytes: Uint8Array
  try {
    bytes = decodeBase64ToBytes(a.content)
  } catch {
    return null
  }
  return calculateGitBlobShaFromBytes(bytes)
}

/**
 * 送る前の自己検査（設計書 §1.2）。H0 の全 blob に actions を順に当てたものが、目標の全 blob
 * （作り直しの対象の外も含む）と、パスと SHA で完全に一致するかを確かめる。当て方は実測した GitLab の規則:
 * - 既にあるパスへの `create`、無いパスへの `update`・`delete` は失敗（400。C4）
 * - 親のどれかが今ファイルのパスへの `create` は、黙って落ちる（201 なのに作られない。C4）
 * - 今ディレクトリのパスへの `create` は失敗にする（GitLab は下のファイルを黙って消すので、送らない）
 *
 * `create`・`update` の内容が base64 として読めなければ、例外を投げずに `self-check` の失敗を返す
 */
export async function verifyGitLabActions(
  baseEntries: RemoteTreeEntry[],
  actions: GitLabAction[],
  targetEntries: TreeItem[]
): Promise<VerifyActionsResult> {
  const files = blobMap(baseEntries)
  for (const a of actions) {
    if (!isSafeActionPath(a.file_path))
      return { kind: 'error', code: 'unsafe-path', reason: 'unsafe path' }
    const exists = files.has(a.file_path)
    switch (a.action) {
      case 'delete':
        if (!exists) return { kind: 'error', code: 'self-check', reason: 'delete of missing path' }
        files.delete(a.file_path)
        break
      case 'update': {
        if (!exists) return { kind: 'error', code: 'self-check', reason: 'update of missing path' }
        const sha = await actionBlobSha(a)
        if (sha === null) return NOT_BASE64
        files.set(a.file_path, sha)
        break
      }
      case 'create': {
        if (exists) return { kind: 'error', code: 'self-check', reason: 'create of existing path' }
        if (isDirectory(files, a.file_path)) {
          return { kind: 'error', code: 'self-check', reason: 'create over a directory' }
        }
        // 黙って落ちる（このあと目標と合わずに失敗になる）
        if (hasFileAncestor(files, a.file_path)) break
        const sha = await actionBlobSha(a)
        if (sha === null) return NOT_BASE64
        files.set(a.file_path, sha)
        break
      }
    }
  }

  const target = await targetMap(targetEntries)
  if (!target) return { kind: 'error', code: 'duplicate-path', reason: 'duplicate path' }
  if (target.size !== files.size)
    return { kind: 'error', code: 'self-check', reason: 'result differs from target' }
  for (const [path, t] of target) {
    if (files.get(path) !== t.sha)
      return { kind: 'error', code: 'self-check', reason: 'result differs from target' }
  }
  return { kind: 'ok' }
}
