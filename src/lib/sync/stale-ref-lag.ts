/**
 * stale 判定における ref 追従遅れの再確認（#316、純粋ロジック）
 *
 * Push 成功直後、GitHub の ref 読み取りがしばらく更新前の HEAD を返し続けることが
 * 実機で確認された（2026-12-21。成功から約 26 秒後の stale 判定でも親コミットを
 * 返した）。そのまま stale と即断すると、自分の変更しかないのに衝突ダイアログが
 * 出る。かといって「古く見えたら無条件で通す」と、巻き戻しや実競合を見逃して
 * force 上書きにつながる。ここでは次の順で正の確認を取る:
 *
 * 1. 候補判定: リモート SHA が「自分の Push 成功 SHA の親」など既知列に一致する
 *    ときだけ遅れ候補にする。未知のコミットへ進んでいれば候補にせず、呼び出し側が
 *    従来の stale（3 方向マージ／競合処理）へ即座に流す。
 * 2. 別経路の確認: コミット取得（`SyncRemote.getCommitInfo`）で Push 成功 SHA が
 *    実在し、その親が「古く見えているリモート SHA」であることを確認できたら、
 *    そのコミットは古い HEAD の子＝先端候補と正に言えるので続行してよい。
 *    ref 読みが遅れていても、コミット取得は ref を経由しないため追いついている
 *    ことが期待できる。なお続行後に本当に先端がさらに進んでいれば、Push の
 *    ref 更新は fast-forward のみなので 422 になり、既存の再取得・再実行に流れる。
 * 3. 上限付きポーリング: 2 で確認できなければ、総予算（`STALE_REF_LAG_BUDGET_MS`。
 *    実測 26 秒を上回る値）の範囲で ref を読み直す。Push 成功 SHA に追いつけば
 *    続行、別の未知コミットへ進んでいれば従来の stale へ、予算を超えても
 *    古い値・不明のままなら「確認できない」として呼び出し側が安全に中止する
 *    （競合ダイアログや上書きには進まない）。
 */

export interface RefLagCommitInfo {
  kind: 'ok' | 'failed'
  /** kind が ok のとき、そのコミットの親 SHA（親なしは null） */
  parentSha?: string | null
}

export interface RefLagDeps {
  /** ref を読み直す。読めなかった（失敗・空）ときは null */
  fetchHeadSha: () => Promise<string | null>
  /** コミット取得側でコミット情報を読む。読めなかったときは `{ kind: 'failed' }` */
  fetchCommitInfo: (sha: string) => Promise<RefLagCommitInfo>
  /** 再確認の総予算（ミリ秒） */
  budgetMs: number
  /** 読み直しの間隔（ミリ秒） */
  pollIntervalMs: number
  sleep: (ms: number) => Promise<void>
  now: () => number
  /** 打ち切り（任意）。中断されたら未解決として返す */
  signal?: AbortSignal
}

export type RefLagOutcome =
  /** 遅れ候補ではない（未知のコミット等）。呼び出し側は従来の stale 処理へ */
  | { kind: 'not-candidate' }
  /** 別経路で Push 成功 SHA の実在と先端候補であることを確認できた */
  | { kind: 'confirmed-commit' }
  /** ポーリング中に ref が Push 成功 SHA に追いついた */
  | { kind: 'caught-up' }
  /** ポーリング中に別の未知コミットへ進んでいた（従来の stale として扱う） */
  | { kind: 'advanced'; remoteSha: string }
  /** 予算を超えても確認できない。安全に中止する（再試行可能） */
  | { kind: 'unresolved' }

export async function resolveStaleRefLag(args: {
  /** stale 判定で見えたリモート SHA（古い値の候補） */
  remoteSha: string
  /** 自分の Push 成功 SHA */
  pushSha: string
  /** Push 開始時に読んだ親 SHA（既知列のもう 1 つ。無ければ null） */
  pushParentSha: string | null
  deps: RefLagDeps
}): Promise<RefLagOutcome> {
  const { remoteSha, pushSha, pushParentSha, deps } = args

  // 候補判定: 既知列は Push 成功 SHA 本体とその親だけ。
  // リモートが Push 成功 SHA 本体なら既に追いついている（通常は up_to_date 側で処理される）
  if (remoteSha === pushSha) return { kind: 'caught-up' }
  if (pushParentSha === null || remoteSha !== pushParentSha) return { kind: 'not-candidate' }

  // 別経路の確認: Push 成功 SHA のコミットが実在し、その親が古く見えている
  // リモート SHA であれば、そのコミットは古い HEAD の子＝先端候補と確認できる
  try {
    const info = await deps.fetchCommitInfo(pushSha)
    if (info.kind === 'ok' && info.parentSha === remoteSha) {
      return { kind: 'confirmed-commit' }
    }
  } catch {
    // 確認できなかっただけ。ポーリングへ進む
  }

  // 上限付きポーリング: 総予算の範囲で ref を読み直す
  const deadline = deps.now() + deps.budgetMs
  for (;;) {
    if (deps.signal?.aborted) return { kind: 'unresolved' }
    const remaining = deadline - deps.now()
    if (remaining <= 0) return { kind: 'unresolved' }
    await deps.sleep(Math.min(deps.pollIntervalMs, remaining))
    if (deps.signal?.aborted) return { kind: 'unresolved' }
    let head: string | null = null
    try {
      head = await deps.fetchHeadSha()
    } catch {
      head = null
    }
    if (head === pushSha) return { kind: 'caught-up' }
    if (head !== null && head !== remoteSha) {
      // 既知列（pushSha / その親）以外の値へ動いた = 別のコミットへ進んでいる
      return { kind: 'advanced', remoteSha: head }
    }
    // head が古い値のまま、または読めなかった → 予算の範囲で続ける
  }
}
