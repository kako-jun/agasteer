import { describe, expect, it } from 'vitest'
import { summarizeLeafReadFailures } from './leaf-read-failure'

describe('summarizeLeafReadFailures', () => {
  it('権限不足の 403 が無ければ、従来の文言で HTTP ステータスを付けない', () => {
    expect(
      summarizeLeafReadFailures(
        [
          { kind: 'http', httpStatus: 500 },
          { kind: 'malformed' },
          { kind: 'http', httpStatus: 403 },
        ],
        'github.pullIncomplete'
      )
    ).toStrictEqual({ message: 'github.pullIncomplete' })
  })

  it('失敗が空でも従来の文言', () => {
    expect(summarizeLeafReadFailures([], 'github.pullIncomplete')).toStrictEqual({
      message: 'github.pullIncomplete',
    })
  })

  it('権限不足の 403 が 1 つでも混ざっていれば scopeMissing とその HTTP ステータス', () => {
    expect(
      summarizeLeafReadFailures(
        [
          { kind: 'http', httpStatus: 500 },
          { kind: 'http', httpStatus: 403, insufficientScope: true },
          { kind: 'http', httpStatus: 502 },
        ],
        'github.pullIncomplete'
      )
    ).toStrictEqual({ message: 'settings.gitlab.scopeMissing', httpStatus: 403 })
  })

  it('権限不足が複数あれば、最後に記録したものの HTTP ステータス', () => {
    expect(
      summarizeLeafReadFailures(
        [
          { kind: 'http', httpStatus: 403, insufficientScope: true },
          { kind: 'http', httpStatus: 401, insufficientScope: true },
        ],
        'github.pullIncomplete'
      )
    ).toStrictEqual({ message: 'settings.gitlab.scopeMissing', httpStatus: 401 })
  })
})
