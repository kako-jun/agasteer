// @vitest-environment jsdom
/**
 * 通信ゴールデン（#374 / #360 PR 2）。偽リモート（`FakeRemote` ＋ `GitHubWire`）の上で、実物の
 * ストア・Push・Pull・競合解決を 2 端末で通し、全リクエストを `__golden__/` と 1 バイト単位で比べる。
 * シナリオは `scenarios.ts`。基盤は `device.ts`・`scenario-kit.ts`。
 *
 * ゴールデンを意図して変えるとき（GitHub の挙動を変える PR）だけ `npx vitest run -u <このファイル>` で
 * 書き直し、差分をレビューで見せる。それ以外で差が出たら、GitHub の挙動が変わっている。
 */
import 'fake-indexeddb/auto'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

vi.hoisted(() => {
  ;(window as unknown as { matchMedia: unknown }).matchMedia = (q: string) => ({
    matches: false,
    media: q,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
  })
})
// Svelte のマウント（main.ts）を避ける
vi.mock('../../../../main', () => ({ waitForSwCheck: Promise.resolve() }))
// トースト・ダイアログは記録する（ダイアログの答えは台本）
vi.mock('../../../ui', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  const { uiOverrides } = await import('./ui-recorder')
  return { ...actual, ...uiOverrides() }
})
// 文言は翻訳せず、キーをそのまま返す（文言の直しでゴールデンが動かないように）
vi.mock('../../../i18n', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  const { keyEchoI18n } = await import('./ui-recorder')
  return { ...actual, _: keyEchoI18n() }
})

import {
  REPO,
  TOKENS,
  createWorld,
  goldenText,
  installClock,
  installFixedRandom,
} from './scenario-kit'
import { SCENARIOS } from './scenarios'
import { uiRecorder } from './ui-recorder'
import { Device, type World } from './device'

/**
 * `settings.repoName` に入れる保存値の形。どの形でも、GitHub への通信は同じ（ゴールデンは 1 つ）。
 * 設計書 §4.2・§3.6。URL 形式は `parseSyncUrl`（PR 6a）が入るまで解釈されないので、まだ足さない。
 */
const REPO_FORMS: { label: string; value: string }[] = [{ label: 'owner/repo', value: REPO }]

let world: World

/**
 * 端末は作るたびに `vi.resetModules` でアプリ全体を読み込み直す。最初の 1 回は読み込みが冷えていて遅く、
 * 他のプロセスが走っていると既定の 5 秒を超えうる（時間切れ後も本体が走り続け、共有のグローバルが次のテストに混ざる）。
 * 先頭で 1 回前払いしておく
 */
const SCENARIO_TIMEOUT_MS = 60_000

beforeAll(async () => {
  installFixedRandom()
  const warm = createWorld(installClock())
  await Device.create(warm, 'warm-up', TOKENS.A)
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  uiRecorder.reset()
}, SCENARIO_TIMEOUT_MS)

beforeEach(() => {
  installFixedRandom()
  world = createWorld(installClock())
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe.each(REPO_FORMS)('通信ゴールデン（保存値: $label）', ({ value }) => {
  it.each(SCENARIOS.map((s) => [s.id, s] as const))(
    '%s',
    async (_id, scenario) => {
      const golden = await scenario.run({ world, repoName: value })
      await expect(goldenText(golden)).toMatchFileSnapshot(`./__golden__/${scenario.id}.json`)
      expect(uiRecorder.pending()).toEqual({ choices: 0, confirms: 0 })
    },
    SCENARIO_TIMEOUT_MS
  )
})

// 保存値が URL の形のときも同じゴールデンになること（1 バイトも違わない）を確かめる行。
// URL 形式は PR 6a（parseSyncUrl・getSyncTarget）で解釈されるようになる。それまでは
// settings.repoName に URL を入れると API の URL が壊れるので、ここでは走らせられない。
// PR 6a は REPO_FORMS に { label: 'URL', value: 'https://github.com/owner/repo' } を足すだけでよい。
describe('保存値が URL の形のとき', () => {
  it.todo('全シナリオが owner/repo のときと同じゴールデンになる（PR 6a で REPO_FORMS に足す）')
})
