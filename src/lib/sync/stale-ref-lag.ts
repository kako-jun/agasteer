/**
 * stale 判定における ref 追従遅れの再確認（#316、純粋ロジック）
 *
 * Push 成功直後、GitHub の ref 読み取りがしばらく更新前の HEAD を返し続けることが
 * 実機で確認された（2026-12-21。成功から約 26 秒後の stale 判定でも親コミットを
 * 返した）。そのまま stale と即断すると、自分の変更しかないのに衝突ダイアログが
 * 出る。かといって「古く見えたら無条件で通す」と、巻き戻しや実競合を見逃して
 * force 上書きにつながる。ここでは次の順で確認を取る:
 *
 * 1. 候補判定: リモート SHA が「自分の Push 成功 SHA の親」など既知列に一致する
 *    ときだけ遅れ候補にする。未知のコミットへ進んでいれば候補にせず、呼び出し側が
 *    従来の stale（3 方向マージ／競合処理）へ即座に流す。
 * 2. 別経路の確認: コミット取得（`SyncRemote.getCommitInfo`）で Push 成功 SHA が
 *    実在し、その親が「古く見えているリモート SHA」であることを確認する。
 *    これは実在と親関係の確認にすぎず、そのコミットが先端であることの証明では
 *    ない（先端性は、続行後の Push の ref 更新が fast-forward のみであることと、
 *    進んでいれば 422 になって既存の再取得・再実行に流れることで担保される）。
 *    そのため、リモートが巻き戻されていた場合もこの確認は通り、無言で続行し
 *    うる（巻き戻し先への Push は fast-forward でなければ 422 になるため、
 *    上書きにはならない）。ref 読みが遅れていても、コミット取得は ref を
 *    経由しないため追いついていることが期待できる。
 * 3. 上限付きポーリング: 2 で確認できなければ、総予算（`STALE_REF_LAG_BUDGET_MS`。
 *    実測 26 秒を上回る値）の範囲で ref を読み直す。Push 成功 SHA に追いつけば
 *    続行、別の未知コミットへ進んでいれば従来の stale へ、予算を超えても
 *    古い値・不明のままなら「確認できない」として呼び出し側が安全に中止する
 *    （競合ダイアログや上書きには進まない）。
 *
 * 総予算はこの関数に入った時点から起算し、コミット取得・ポーリングの sleep・
 * 各読み直しのすべてを含む。各 fetch には「呼び出し側の signal」と「残り時間で
 * 切れるタイムアウト」を合成した signal を渡すので、1 回の読みが応答しなくても
 * 予算を超えて待ち続けることはない。
 */

export interface RefLagCommitInfo {
  kind: 'ok' | 'failed'
  /** kind が ok のとき、そのコミットの親 SHA（親なしは null） */
  parentSha?: string | null
}

export interface RefLagDeps {
  /** ref を読み直す。読めなかった（失敗・空）ときは null。signal は残り時間で打ち切られる */
  fetchHeadSha: (signal?: AbortSignal) => Promise<string | null>
  /** コミット取得側でコミット情報を読む。読めなかったときは `{ kind: 'failed' }` */
  fetchCommitInfo: (sha: string, signal?: AbortSignal) => Promise<RefLagCommitInfo>
  /** 再確認の総予算（ミリ秒）。この関数に入った時点から起算する */
  budgetMs: number
  /** 読み直しの間隔（ミリ秒） */
  pollIntervalMs: number
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>
  now: () => number
  /** 打ち切り（任意）。中断されたら未解決として返す */
  signal?: AbortSignal
}

export type RefLagOutcome =
  /** 遅れ候補ではない（未知のコミット等）。呼び出し側は従来の stale 処理へ */
  | { kind: 'not-candidate' }
  /** 別経路で Push 成功 SHA の実在と親関係を確認できた（先端性の証明ではない） */
  | { kind: 'confirmed-commit' }
  /** ポーリング中に ref が Push 成功 SHA に追いついた */
  | { kind: 'caught-up' }
  /** ポーリング中に別の未知コミットへ進んでいた（従来の stale として扱う） */
  | { kind: 'advanced'; remoteSha: string }
  /** 予算を超えても確認できない。安全に中止する（再試行可能） */
  | { kind: 'unresolved' }

/**
 * 呼び出し側の signal と「あと ms で打ち切り」を合成した signal を作る。
 * どちらかが切れたら合成側も切れる。`dispose` でタイマーと購読を片付ける。
 */
function withTimeout(
  parent: AbortSignal | undefined,
  ms: number
): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController()
  const onAbort = () => controller.abort()
  if (parent?.aborted) {
    controller.abort()
  } else if (parent) {
    parent.addEventListener('abort', onAbort, { once: true })
  }
  const timer = setTimeout(() => controller.abort(), Math.max(0, ms))
  return {
    signal: controller.signal,
    dispose: () => {
      clearTimeout(timer)
      parent?.removeEventListener('abort', onAbort)
    },
  }
}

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

  // 総予算は処理全体の開始（ここ）から起算する。コミット取得に使った時間も
  // 予算に含まれる（取得の後に起算し直すと総時間が「取得＋予算」になってしまう）
  const deadline = deps.now() + deps.budgetMs
  const remainingMs = () => deadline - deps.now()

  // 候補判定: 既知列は Push 成功 SHA 本体とその親だけ。
  // リモートが Push 成功 SHA 本体なら既に追いついている（通常は up_to_date 側で処理される）
  if (remoteSha === pushSha) return { kind: 'caught-up' }
  if (pushParentSha === null || remoteSha !== pushParentSha) return { kind: 'not-candidate' }

  // 呼び出し側が既に打ち切っているなら、確認には進まない
  if (deps.signal?.aborted) return { kind: 'unresolved' }

  // 別経路の確認: Push 成功 SHA のコミットが実在し、その親が古く見えている
  // リモート SHA であれば、実在と親関係は確認できる（先端性は後段の FF チェックが担保）
  {
    const remaining = remainingMs()
    if (remaining <= 0) return { kind: 'unresolved' }
    const timeout = withTimeout(deps.signal, remaining)
    try {
      const info = await deps.fetchCommitInfo(pushSha, timeout.signal)
      // 予算を超えてから返ってきた確認は使わない（上限超過時は必ず未解決で戻る）
      if (remainingMs() > 0 && info.kind === 'ok' && info.parentSha === remoteSha) {
        return { kind: 'confirmed-commit' }
      }
    } catch {
      // 確認できなかっただけ。ポーリングへ進む
    } finally {
      timeout.dispose()
    }
  }

  // 上限付きポーリング: 総予算の範囲で ref を読み直す
  for (;;) {
    if (deps.signal?.aborted) return { kind: 'unresolved' }
    const remaining = remainingMs()
    if (remaining <= 0) return { kind: 'unresolved' }
    await deps.sleep(Math.min(deps.pollIntervalMs, remaining), deps.signal)
    if (deps.signal?.aborted) return { kind: 'unresolved' }
    const fetchRemaining = remainingMs()
    if (fetchRemaining <= 0) return { kind: 'unresolved' }
    let head: string | null = null
    const timeout = withTimeout(deps.signal, fetchRemaining)
    try {
      head = await deps.fetchHeadSha(timeout.signal)
    } catch {
      head = null
    } finally {
      timeout.dispose()
    }
    // 予算を超えてから返ってきた読みは使わない（同上）
    if (remainingMs() <= 0) return { kind: 'unresolved' }
    if (head === pushSha) return { kind: 'caught-up' }
    if (head !== null && head !== remoteSha) {
      // 既知列（pushSha / その親）以外の値へ動いた = 別のコミットへ進んでいる
      return { kind: 'advanced', remoteSha: head }
    }
    // head が古い値のまま、または読めなかった → 予算の範囲で続ける
  }
}
