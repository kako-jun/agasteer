/**
 * シナリオの共通部品: 世界（偽リモート＋ワイヤ＋固定の時計）・初期状態・ゴールデンの組み立て（#374）
 *
 * ゴールデン（通信の記録）は、各手順（step）ごとに「その間に出た全リクエスト」と
 * 「トースト・ダイアログ」を並べ、最後に偽リモートと各端末の最終状態を添える。
 * 時計と乱数は固定する（`?t=<Date.now()>`・コミット日時・`updatedAt`・ID が、毎回同じ値になる）。
 */
import { vi } from 'vitest'
import type { Leaf, Metadata, Note } from '../../../types'
import { normalizeMetadata } from '../../github/metadata'
import { FakeRemote } from './fake-remote'
import { createGitHubWire } from './github-wire'
import { settle, type Device, type World } from './device'
import { uiRecorder } from './ui-recorder'

/** 固定の時計の起点（2026-01-01T00:00:00Z） */
export const T0 = Date.UTC(2026, 0, 1)

export const REPO = 'owner/repo'
export const TOKENS = { A: 'tok-A', B: 'tok-B', C: 'tok-C' } as const

/** `Date` だけを固定の時計にする（タイマーは本物のまま。IndexedDB のスケジューラを止めない） */
export function installClock(): World['clock'] {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(T0)
  return {
    now: () => Date.now(),
    set: (ms) => vi.setSystemTime(ms),
    advance: (ms) => vi.setSystemTime(Date.now() + ms),
  }
}

/**
 * `setTimeout` / `clearTimeout` も時計に含める（Push の 30 秒タイムアウトを、待たずに進めるため）。
 * 時刻は今の値のまま。ほかのタイマー（`setImmediate` など）は本物のまま
 */
export function fakeTimeoutTimers(): void {
  const now = Date.now()
  vi.useRealTimers()
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  vi.setSystemTime(now)
}

/**
 * `fakeTimeoutTimers` を戻す。時刻は今の値のまま、`setTimeout` / `clearTimeout` は本物にする
 * （fake-indexeddb は環境により `setTimeout(fn, 0)` で処理を進めるので、偽のままだと止まって、実行環境しだいで結果が揺れる）
 */
export function restoreTimeoutTimers(): void {
  const now = Date.now()
  vi.useRealTimers()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(now)
}

/**
 * `fakeTimeoutTimers` の間、`p` が終わるまで 0ms の偽タイマーを回し続ける（時刻は進めない）。
 * 偽の `setTimeout` に載った IndexedDB の処理が、環境によらず進むようにする
 */
export async function pump<T>(p: Promise<T>): Promise<T> {
  let done = false
  const guarded = p.finally(() => {
    done = true
  })
  for (let i = 0; i < 20000 && !done; i++) {
    await vi.advanceTimersByTimeAsync(0)
    await settle(1)
  }
  if (!done) throw new Error('pump: 処理が終わらない')
  return guarded
}

/** `crypto.randomUUID` を連番にする（`00000000-0000-4000-8000-000000000001` から） */
export function installFixedRandom(): void {
  let n = 0
  vi.spyOn(crypto, 'randomUUID').mockImplementation(
    () =>
      `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}` as `${string}-${string}-${string}-${string}-${string}`
  )
}

export function createWorld(
  clock: World['clock'],
  options: { treeEntryLimit?: number } = {}
): World {
  const remote = new FakeRemote({
    now: () => clock.now(),
    tokens: Object.values(TOKENS),
    treeEntryLimit: options.treeEntryLimit,
  })
  const wire = createGitHubWire({
    remote,
    repo: REPO,
    deviceByToken: { [TOKENS.A]: 'A', [TOKENS.B]: 'B', [TOKENS.C]: 'C' },
  })
  vi.stubGlobal('fetch', wire.fetch)
  uiRecorder.reset()
  return { remote, wire, repo: REPO, clock }
}

// ----------------------------------------------------------------------
// 初期状態（アプリが Push するのと同じファイル構成をそのまま置く）
// ----------------------------------------------------------------------

export interface SeedNote {
  id: string
  name: string
  order?: number
}
export interface SeedLeaf {
  id: string
  note: string
  title: string
  content: string
  order?: number
  updatedAt?: number
}

/** アプリの Push が作るファイル集合（`.gitkeep`・リーフ・`metadata.json`）を作る */
export function appFiles(
  notes: SeedNote[],
  leaves: SeedLeaf[],
  pushCount: number
): Record<string, string> {
  const files: Record<string, string> = { '.agasteer/notes/.gitkeep': '' }
  const meta: Metadata = { version: 1, notes: {}, leaves: {}, pushCount }
  for (const n of notes) {
    files[`.agasteer/notes/${n.name}/.gitkeep`] = ''
    meta.notes[n.name] = { id: n.id, order: n.order ?? 0 }
  }
  for (const l of leaves) {
    files[`.agasteer/notes/${l.note}/${l.title}.md`] = l.content
    meta.leaves[`${l.note}/${l.title}.md`] = {
      id: l.id,
      updatedAt: l.updatedAt ?? T0 - 86_400_000,
      order: l.order ?? 0,
    }
  }
  files['.agasteer/notes/metadata.json'] = JSON.stringify(
    normalizeMetadata(meta, pushCount),
    null,
    2
  )
  return files
}

/** 標準の初期状態: ノート 2 つ・リーフ 3 つ、pushCount 1 のコミットが 1 つ */
export const BASE_NOTES: SeedNote[] = [
  { id: 'note-work', name: 'Work', order: 0 },
  { id: 'note-home', name: 'Home', order: 1 },
]
export const BASE_LEAVES: SeedLeaf[] = [
  { id: 'leaf-a', note: 'Work', title: 'a', content: 'a1\na2\na3\n', order: 0 },
  { id: 'leaf-b', note: 'Work', title: 'b', content: 'b1\nb2\nb3\n', order: 1 },
  { id: 'leaf-c', note: 'Home', title: 'c', content: 'c1\nc2\nc3\n', order: 0 },
]

export const seedWorld = appFiles

export function seedBase(world: World): string {
  const [sha] = world.remote.seed([appFiles(BASE_NOTES, BASE_LEAVES, 1)], 'seed: base')
  return sha
}

// ----------------------------------------------------------------------
// ゴールデンの記録
// ----------------------------------------------------------------------

export interface Golden {
  scenario: string
  /** パリティ表（gitlab-parity.md）の行・test-matrix の観点 */
  covers: string
  steps: { step: string; calls: unknown[]; ui: unknown[] }[]
  final: unknown
}

export class GoldenRecorder {
  private readonly steps: Golden['steps'] = []
  private cursor = 0

  constructor(
    private readonly world: World,
    readonly scenario: string,
    readonly covers: string
  ) {}

  /** ここまでに出た通信と通知を、1 つの手順としてしまう */
  async mark(label: string): Promise<void> {
    await settle()
    const calls = this.world.wire.calls.slice(this.cursor).map(({ n, ...rest }) => ({ n, ...rest }))
    this.cursor = this.world.wire.calls.length
    this.steps.push({ step: label, calls, ui: uiRecorder.drain() })
  }

  finish(devices: Device[]): Golden {
    const { remote } = this.world
    const head = remote.headOf()
    const files = head
      ? Object.fromEntries([...remote.files(head)].map(([p, f]) => [p, f.sha]))
      : {}
    return {
      scenario: this.scenario,
      covers: this.covers,
      steps: this.steps,
      final: {
        remote: {
          head,
          history: remote.history(),
          files,
          opCounts: Object.fromEntries([...remote.opCounts].sort()),
        },
        devices: Object.fromEntries(devices.map((d) => [d.name, d.state()])),
      },
    }
  }
}

/** ゴールデンのファイル本文（キー順は挿入順のまま・インデント 2・末尾改行） */
export function goldenText(g: Golden): string {
  return JSON.stringify(g, null, 2) + '\n'
}

export type { Leaf, Note }
