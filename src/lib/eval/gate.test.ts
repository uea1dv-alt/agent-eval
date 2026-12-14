import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { summarizeGate, type GateCaseResult } from './gate'

function cases(...scores: (number | null)[]): GateCaseResult[] {
  return scores.map((score, i) => ({ caseId: `c${i}`, score, error: score === null ? '判分失败' : null }))
}

describe('summarizeGate', () => {
  it('数据集为空时判 empty，不假装通过', () => {
    const summary = summarizeGate([], 8)
    assert.equal(summary.verdict, 'empty')
    assert.equal(summary.average, null)
  })

  it('均分达到阈值就通过', () => {
    const summary = summarizeGate(cases(8, 10, 9), 8)
    assert.equal(summary.verdict, 'passed')
    assert.equal(summary.average, 9)
    assert.equal(summary.scored, 3)
  })

  it('均分正好等于阈值算通过（>= 而不是 >）', () => {
    const summary = summarizeGate(cases(7, 9), 8)
    assert.equal(summary.average, 8)
    assert.equal(summary.verdict, 'passed')
  })

  it('均分低于阈值判 below-threshold', () => {
    const summary = summarizeGate(cases(6, 9), 8)
    assert.equal(summary.verdict, 'below-threshold')
  })

  it('有一条没有分数就判 incomplete —— 不能把「没测出来」当成 0 分', () => {
    const summary = summarizeGate(cases(10, null, 10), 8)
    assert.equal(summary.verdict, 'incomplete')
    // 均分只按有分数的两条算，不是 20/3
    assert.equal(summary.average, 10)
    assert.deepEqual(summary.unscoredCaseIds, ['c1'])
  })

  it('没分数的一条即使均分很高，也不能判通过', () => {
    const summary = summarizeGate(cases(10, null), 0)
    assert.equal(summary.verdict, 'incomplete')
  })

  it('每一条都判分失败时判 incomplete，不是 0 分', () => {
    const summary = summarizeGate(cases(null, null), 8)
    assert.equal(summary.verdict, 'incomplete')
    assert.equal(summary.average, null)
    assert.equal(summary.scored, 0)
  })
})
