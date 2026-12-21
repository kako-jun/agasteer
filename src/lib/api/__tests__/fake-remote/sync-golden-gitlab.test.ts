// @vitest-environment jsdom
/**
 * 2 端末の通しシナリオの GitLab 版（#384 / #360 PR 12）。
 *
 * 通信ゴールデン（`sync-golden.test.ts`）と同じ仕組み（`Device`・`GoldenRecorder`・同じシナリオの関数）で、
 * 偽リモートを GitLab 形式（`GitLabWire`）に載せ替え、保存値を gitlab.com の URL にして流す。通信の形は
 * GitHub と違うので、通信の記録（`calls`）とリモートの履歴・操作の回数は比べない。比べるのは、利用者に
 * 見える結果（各手順のトースト・ダイアログ）と、リモートの最終のファイル集合（パスと blob SHA）と、
 * 各端末の最終状態（手元のノート・リーフ・dirty・stale・pushCount）。どれも GitHub のゴールデンと同じになる。
 *
 * 流すのは、GitHub の通信の形に依存しない（GitHub の操作名・メソッドで故障を差し込まない、ref の更新で
 * 止めない）シナリオ（下の `GITLAB_SCENARIO_IDS`）。コミット SHA は、コミットの作り方が形式で違う（GitLab は
 * actions を当てたコミットを作る）ので、端末の基準コミット（`lastKnownCommitSha`）は「最終のリモートの先端と
 * 同じか」に置き換え、通知の文面（stale の診断の 7 桁）では伏せて比べる。
 */
import 'fake-indexeddb/auto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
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
vi.mock('../../../../main', () => ({ waitForSwCheck: Promise.resolve() }))
vi.mock('../../../ui', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  const { uiOverrides } = await import('./ui-recorder')
  return { ...actual, ...uiOverrides() }
})
vi.mock('../../../i18n', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  const { keyEchoI18n } = await import('./ui-recorder')
  return { ...actual, _: keyEchoI18n() }
})

import { FakeRemote } from './fake-remote'
import { createGitLabWire } from './gitlab-wire'
import { REPO, TOKENS, createWorld, installClock, installFixedRandom } from './scenario-kit'
import { SCENARIOS } from './scenarios'
import { uiRecorder } from './ui-recorder'
import { Device, type World } from './device'

const GITLAB_URL = `https://gitlab.com/${REPO}`
const SCENARIO_TIMEOUT_MS = 60_000

function createGitLabWorld(clock: World['clock']): World {
  const remote = new FakeRemote({ now: () => clock.now(), tokens: Object.values(TOKENS) })
  const wire = createGitLabWire({
    remote,
    project: REPO,
    deviceByToken: { [TOKENS.A]: 'A', [TOKENS.B]: 'B', [TOKENS.C]: 'C' },
  })
  vi.stubGlobal('fetch', wire.fetch)
  uiRecorder.reset()
  return { remote, wire, repo: REPO, clock }
}

type DeviceState = { lastKnownCommitSha: string | null } & Record<string, unknown>
type GoldenLike = {
  steps: { step: string; ui: unknown[] }[]
  final: { remote: { head: string | null; files: unknown }; devices: Record<string, DeviceState> }
}

/** 通知の文面に出るコミット SHA（診断の 7 桁など）は形式で違うので伏せる。blob SHA は文面に出ない */
const maskCommitShas = (text: string) => text.replace(/\b[0-9a-f]{7,40}\b/g, '<sha>')

/** 形式に依らない部分だけ。端末の基準コミットは「リモートの先端と同じか」に置き換える */
function comparable(g: GoldenLike) {
  return {
    steps: g.steps.map(({ step, ui }) => ({
      step,
      ui: JSON.parse(maskCommitShas(JSON.stringify(ui))),
    })),
    files: g.final.remote.files,
    devices: Object.fromEntries(
      Object.entries(g.final.devices).map(([name, { lastKnownCommitSha, ...rest }]) => [
        name,
        { ...rest, atRemoteHead: lastKnownCommitSha === g.final.remote.head },
      ])
    ),
  }
}

function githubGolden(id: string): GoldenLike {
  return JSON.parse(readFileSync(join(__dirname, '__golden__', `${id}.json`), 'utf8'))
}

let world: World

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
  world = createGitLabWorld(installClock())
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

/**
 * GitLab 形式で流すシナリオ。外したものと理由（どれも、シナリオの中身が GitHub の通信の形に依存している）:
 * - ref の更新（`updateRef`・`PATCH`）で止める・落とす・数える: T29・T30・T31 系・T34 系・T35
 * - GitHub の操作名で故障・429 を差し込む（`createTree` など）、GitHub の数え方を確かめる: T13（`POST` の数）・
 *   T20・T22-ok（ref の確認の回数）・T41-push
 * - レート制限の応答の形が違う（GitHub は 403 と reset、GitLab は 429 と Retry-After）ので、トーストの
 *   「何分後」と HTTP ステータスが GitHub のゴールデンと一致しない: T41-stale
 * - GitHub の tree の `truncated`（GitLab はページで最後まで読む）: T40-pull・T40-push
 *
 * 外したもののうち、同時 Push・応答の消失・orphan・レート制限は、GitLab の期待値で `sync-gitlab-only.test.ts` に書いた。
 * T13・T20・T22-ok には GitLab の代わりのテストを足していない（単体で足りる）。並び順のマージ（T13）と、比較の
 * やり直しとその回数（T20・T22-ok）は同期先に依存しない処理で、`three-way-merge.test`・`conflict-merge.test`
 * （並べ替えだけの違いと isStructureDirty・比較後にリモートが進んだら changed）・`conflict-resolve.test`
 * （やり直して反映・やり直しも回数に数える）が守る。GitLab で反映前の確認がリモートの進みを見つける経路は、
 * GitLab でも流す T22-limit が通る。
 */
const GITLAB_SCENARIO_IDS = [
  'T01',
  'T02',
  'T03',
  'T23',
  'T24',
  'T27',
  'T37',
  'T38',
  'T38-empty',
  'T04-pull',
  'T04-push',
  'T05-pull',
  'T05-push',
  'T06',
  'T07',
  'T08',
  'T09',
  'T10',
  'T11',
  'T12',
  'T12-sanitized',
  'T14-conflict',
  'T14-oneside',
  'T15',
  'T16',
  'T17',
  'T18',
  'T19-merge',
  'T19-pull-broken',
  'T19-pull-unreadable',
  'T21-5xx',
  'T21-timeout',
  'T22-limit',
  'T25-stale',
  'T25-pull-dirty',
  'T26',
  'T28-merge',
  'T28-cancel',
  'T32',
  'T32-conflict',
  'T32-poll-catchup',
  'T32-poll-advanced',
  'T32-poll-unresolved',
  'T33',
  'T36',
  'T41-compare',
  'T42',
  'T43',
]

describe('2 端末の通しシナリオ（GitLab 形式）', () => {
  it('流すシナリオはすべて存在する', () => {
    const known = new Set(SCENARIOS.map((s) => s.id))
    expect(GITLAB_SCENARIO_IDS.filter((id) => !known.has(id))).toEqual([])
  })

  it.each(
    SCENARIOS.filter((s) => GITLAB_SCENARIO_IDS.includes(s.id)).map((s) => [s.id, s] as const)
  )(
    '%s',
    async (id, scenario) => {
      const golden = (await scenario.run({ world, repoName: GITLAB_URL })) as unknown as GoldenLike
      expect(comparable(golden)).toEqual(comparable(githubGolden(id)))
      expect(uiRecorder.pending()).toEqual({ choices: 0, confirms: 0 })
      // 通信はすべて gitlab.com の API へ。GitHub の認証ヘッダ（Authorization）は送らない（トークンの取り違えがない）
      expect(world.wire.calls.length).toBeGreaterThan(0)
      expect(
        world.wire.calls.filter((c) => !c.url.startsWith('https://gitlab.com/api/v4/'))
      ).toEqual([])
      expect(world.wire.calls.filter((c) => 'authorization' in c.headers)).toEqual([])
    },
    SCENARIO_TIMEOUT_MS
  )
})
