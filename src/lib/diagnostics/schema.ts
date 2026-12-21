/**
 * バグレポート用診断ログ（#317）: 許可リスト（純粋層）
 *
 * 記録してよいのは、この表に載っている種別とキーだけ。値も型で縛る
 * （自由文字列は enum 以外受け付けない）ため、ノート本文・タイトル・パス・
 * 認証トークン・リポ名・ユーザー名は、呼び出し側が間違えても保存できない。
 *   - sha:  16進（7〜64桁）または null。SHA は全桁で記録してよい
 *   - int:  有限の整数
 *   - bool: 真偽値
 *   - iso:  ISO 8601 風の日時文字列
 *   - errcode: アプリのエラーコード（`E-` + 数字4桁。厳格な形式のみ。メッセージ全文は不可）
 *   - 文字列配列: その中のどれかと完全一致する値だけ
 */

export type FieldType = 'sha' | 'int' | 'bool' | 'iso' | 'errcode' | readonly string[]

type FieldValue<T extends FieldType> = T extends 'sha'
  ? string | null
  : T extends 'int'
    ? number
    : T extends 'bool'
      ? boolean
      : T extends 'iso' | 'errcode'
        ? string
        : T extends readonly (infer U)[]
          ? U
          : never

export const DIAG_SCHEMA = {
  /** Push 成功（commitSha=新コミット、parentSha=Push 開始時に読んだ親） */
  'push-success': {
    commitSha: 'sha',
    parentSha: 'sha',
    stamp: 'int',
    noChanges: 'bool',
  },
  /** preflight の stale 判定が取れず（check_failed）Push を中止した（#360 T37）。auto=無人の自動 Push */
  'push-aborted-check-failed': { auto: 'bool' },
  /** #316: 手動 Push の ref 追従遅れ再確認をユーザーがキャンセルし、Push を中止した */
  'push-aborted-recheck-cancelled': { auto: 'bool' },
  /** preflight の stale 検出（判定そのものの値） */
  'stale-detected': { remoteSha: 'sha', localSha: 'sha' },
  /** stale 直後の HEAD 再取得（記録のみ。判定には使わない） */
  'stale-recheck': {
    status: ['success', 'failed'],
    headSha: 'sha',
    sameAsRemote: 'bool',
  },
  /** stale 時のリモート HEAD コミットの親と日時 */
  'stale-remote-commit': { headSha: 'sha', parentSha: 'sha', commitDate: 'iso' },
  /** #316: ref 追従遅れ候補への再確認の結果（confirmed-commit / caught-up / advanced / unresolved） */
  'stale-ref-lag': {
    outcome: ['confirmed-commit', 'caught-up', 'advanced', 'unresolved'],
    remoteSha: 'sha',
    localSha: 'sha',
  },
  /** ref を PATCH した直後に読み直した値との一致確認 */
  'ref-verify': {
    pushedSha: 'sha',
    refSha: 'sha',
    match: 'bool',
    httpStatus: 'int',
  },
  /** pushInFlightAt の設定 */
  'inflight-set': { stamp: 'int' },
  /** pushInFlightAt の解除 */
  'inflight-clear': {
    stamp: 'int',
    reason: ['response', 'http-error', 'orphan-settled', 'aborted'],
  },
  /**
   * Push 応答タイムアウト（UI をあきらめた）。stage = その時点の段階（残りステージ数 5〜1。未通知は -1。#433）、
   * aborted = 着地の手順の前だったので通信を打ち切った（true）／着地の手順に入っていたので orphan として観測する（false）
   */
  'push-timeout': { stamp: 'int', timeoutMs: 'int', stage: 'int', aborted: 'bool' },
  /**
   * #433: 同時 Push で負けた再実行の前の、先端の読み直し。delayMs = 動いたと見えたときの待ち（-1 は上限まで動かなかった）、
   * moved = 先端が負けた親から動いた（false は読めなかったか上限）
   */
  'race-head-wait': { delayMs: 'int', moved: 'bool' },
  /** タイムアウト後の orphan Push が settle した */
  'orphan-settled': {
    stamp: 'int',
    outcome: ['follow', 'verify-align', 'verify-skip', 'failure', 'rejected', 'repo-switched'],
    commitSha: 'sha',
    elapsedMs: 'int',
  },
  /** Push の開始（ロック取得直後。件数は整数のみ。auto = 無人発火の自動 Push） */
  'push-start': {
    dirty: 'bool',
    auto: 'bool',
    noteCount: 'int',
    leafCount: 'int',
  },
  /** #387: ref の更新が非 fast-forward で拒否された（同時 Push で負けた）。retried = これまでの再試行回数 */
  'push-raced': { stamp: 'int', retried: 'int' },
  /**
   * Push の失敗。stage: result-error = 応答は返ったが失敗（errorCode / httpStatus / rateLimited を併記）、
   * rejected = executePush が reject した（原因の文字列は記録しない）
   */
  'push-failure': {
    stamp: 'int',
    stage: ['result-error', 'rejected'],
    errorCode: 'errcode',
    httpStatus: 'int',
    rateLimited: 'bool',
  },
  /**
   * Push の POST /git/trees が 422 を返した（#326）。reason は応答の固定分類（本文は記録しない）。
   * retry は同じ内容の再送の結果: success = tree を作成できた（Push の成否は push-success / push-failure）、
   * failed = 再送も失敗、rejected = 再送が通信例外、skipped = Push のタイムアウトを過ぎたので再送しない、
   * expired = 再送は成功したが応答がタイムアウト後だったので commit に進まない。
   * retryBody = full は、`base_tree` ＋差分の本文が 422 だったので、再送を全エントリの本文に切り替えた（#426）。
   * 同じ内容の再送では付かない
   */
  'tree-unprocessable': {
    reason: ['validation-failed', 'git-rpc', 'other', 'unreadable'],
    retry: ['success', 'failed', 'rejected', 'skipped', 'expired'],
    retryStatus: 'int',
    retryReason: ['validation-failed', 'git-rpc', 'other', 'unreadable'],
    retryBody: ['full'],
  },
  /**
   * GitLab の Push の `POST /repository/commits` が成功しなかった、または同時 Push に負けた（#381）。
   * reason は応答の固定分類（本文・パスは記録しない）: file-changed = `last_commit_id` の照合で拒否、
   * already-exists = 既にあるパスへの create、missing = 無いパスへの update・delete、
   * ref-moved = ブランチの更新の比較で拒否（真に同時）、
   * head-moved = 送る直前の読み直しで先端が動いていた（送っていない）、
   * parent-moved = 成功したが親が Push の開始時の先端と違う（他端末のコミットの上に積まれた）、
   * protected = 保護ブランチで拒否、other = それ以外（metadata.json の照合値の取得の失敗・201 で id が読めない応答を含む）。
   * 送る前に止めた（何も送っていない）もの: self-check = 差分の不整合・検算の不一致、
   * unsafe-path = `.`・`..`・空の段を含むパス、duplicate-path = 目標に同じパスが 2 回ある。
   * httpStatus は応答があったときだけ
   */
  'commit-failed': {
    httpStatus: 'int',
    reason: [
      'file-changed',
      'already-exists',
      'missing',
      'ref-moved',
      'head-moved',
      'parent-moved',
      'protected',
      'other',
      'self-check',
      'unsafe-path',
      'duplicate-path',
    ],
  },
  /**
   * GitLab のまとめ取り（archive.zip）の結果（#423）。result: ok = 展開して SHA 照合まで終えた、
   * http-failed = 応答が失敗（httpStatus・rateLimited を併記）、unreadable = zip が読めない・形が想定外・伸長の失敗、
   * exception = 通信の例外。scope = 範囲、wanted = 取る本文の数（SHA の重複を除く）、
   * extracted = zip から取り出せた件数、matched = tree の SHA と一致した件数（wanted に満たない分は 1 件ずつ読む）
   */
  'archive-fetch': {
    result: ['ok', 'http-failed', 'unreadable', 'exception'],
    scope: ['notes', 'archive'],
    httpStatus: 'int',
    rateLimited: 'bool',
    wanted: 'int',
    extracted: 'int',
    matched: 'int',
  },
  /** Pull の開始（実際に取得を始める直前。staleStatus は事前の stale 判定の状態） */
  'pull-start': {
    initialStartup: 'bool',
    dirty: 'bool',
    repoSwitch: 'bool',
    staleStatus: ['up_to_date', 'stale', 'check_failed'],
  },
  /** Pull の結果（成功／失敗、エラーコード、HTTP ステータス、取得件数） */
  'pull-result': {
    success: 'bool',
    incomplete: 'bool',
    errorCode: 'errcode',
    httpStatus: 'int',
    rateLimited: 'bool',
    noteCount: 'int',
    leafCount: 'int',
    staleStatus: ['up_to_date', 'stale', 'check_failed'],
    /** リモートの metadata.json が壊れていて、手元の構造を引き継いだ（#394。起きたときだけ付く） */
    metadataRepaired: 'bool',
  },
  /** 衝突ダイアログでの選択（null＝モーダル外クリック等は cancel 扱い） */
  'conflict-choice': {
    dialogKind: ['stale-push', 'pull-dirty', 'startup-dirty', 'push-hang'],
    choice: ['pull', 'push', 'cancel'],
  },
  /** 欠けうる内容のため無人の自動 Push を止めたことを最初に知らせた（#321） */
  'auto-push-paused': {},
  /** 安全にマージできる場合の反映の結果（#321） */
  'auto-merge': {
    dialogKind: ['stale-push', 'pull-dirty', 'startup-dirty', 'push-hang'],
    result: ['applied', 'changed', 'failed'],
  },
  /** rehydrate での lastKnownCommitSha 差し替え */
  'rehydrate-sha': { oldSha: 'sha', newSha: 'sha' },
  /** 衝突ダイアログの表示 */
  'conflict-dialog': {
    dialogKind: ['stale-push', 'pull-dirty', 'startup-dirty', 'push-hang'],
    localSha: 'sha',
    remoteSha: 'sha',
  },
} as const satisfies Record<string, Record<string, FieldType>>

export type DiagKind = keyof typeof DIAG_SCHEMA

export type DiagData<K extends DiagKind> = {
  [F in keyof (typeof DIAG_SCHEMA)[K]]?: (typeof DIAG_SCHEMA)[K][F] extends FieldType
    ? FieldValue<(typeof DIAG_SCHEMA)[K][F]>
    : never
}

/** 保存される1件分 */
export interface DiagEntry {
  /** IndexedDB の自動採番キー（追加前は無い） */
  id?: number
  /** 記録時刻（epoch ms） */
  at: number
  kind: DiagKind
  /** 許可リストを通過した値だけ */
  data: Record<string, string | number | boolean | null>
}

const SHA_RE = /^[0-9a-f]{7,64}$/i
const ERRCODE_RE = /^E-\d{4}$/
const ISO_RE = /^\d{4}-\d{2}-\d{2}T[\d:.]+(Z|[+-]\d{2}:?\d{2})?$/

function sanitizeValue(
  type: FieldType,
  v: unknown
): { ok: true; value: string | number | boolean | null } | { ok: false } {
  if (type === 'sha') {
    if (v === null) return { ok: true, value: null }
    return typeof v === 'string' && SHA_RE.test(v) ? { ok: true, value: v } : { ok: false }
  }
  if (type === 'int') {
    return typeof v === 'number' && Number.isFinite(v)
      ? { ok: true, value: Math.trunc(v) }
      : { ok: false }
  }
  if (type === 'bool') return typeof v === 'boolean' ? { ok: true, value: v } : { ok: false }
  if (type === 'iso') {
    return typeof v === 'string' && ISO_RE.test(v) ? { ok: true, value: v } : { ok: false }
  }
  if (type === 'errcode') {
    return typeof v === 'string' && ERRCODE_RE.test(v) ? { ok: true, value: v } : { ok: false }
  }
  return typeof v === 'string' && type.includes(v) ? { ok: true, value: v } : { ok: false }
}

/**
 * 許可リストを通した記録を作る。未知の種別は null（保存しない）。
 * 定義外のキー・型や値が合わないキーは黙って捨てる。
 */
export function buildEntry(
  kind: string,
  data: Record<string, unknown>,
  at: number
): DiagEntry | null {
  if (!Object.prototype.hasOwnProperty.call(DIAG_SCHEMA, kind)) return null
  const spec = DIAG_SCHEMA[kind as DiagKind] as Record<string, FieldType>
  const out: DiagEntry['data'] = {}
  for (const key of Object.keys(spec)) {
    if (!Object.prototype.hasOwnProperty.call(data, key)) continue
    const r = sanitizeValue(spec[key], data[key])
    if (r.ok) out[key] = r.value
  }
  return { at, kind: kind as DiagKind, data: out }
}
