import { describe, expect, it } from 'vitest'
import { classifyTree422 } from './create-tree'
import { buildEntry } from '../../diagnostics/schema'

describe('classifyTree422 (#326)', () => {
  it.each([
    [JSON.stringify({ message: 'Validation Failed' }), 'validation-failed'],
    [JSON.stringify({ message: 'GitRPC::Something' }), 'git-rpc'],
    [JSON.stringify({ message: 'anything else' }), 'other'],
    [JSON.stringify({ errors: [] }), 'unreadable'],
    ['null', 'unreadable'],
    ['<html></html>', 'unreadable'],
    ['', 'unreadable'],
  ])('%s -> %s', (body, expected) => {
    expect(classifyTree422(body)).toBe(expected)
  })
})

describe('tree-unprocessable の診断ログ許可リスト (#326)', () => {
  it('固定候補と整数だけが残り、自由文字列は捨てる', () => {
    const entry = buildEntry(
      'tree-unprocessable',
      {
        reason: 'tree.path contains a malformed path component: secret/title.md',
        retry: 'failed',
        retryStatus: 422,
        retryReason: 'other',
        body: 'secret',
      },
      0
    )
    expect(entry?.data).toEqual({ retry: 'failed', retryStatus: 422, retryReason: 'other' })
  })
})
