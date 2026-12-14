/**
 * 评测回归门槛的判定逻辑。
 *
 * 为什么单独抽成纯函数：CLI 里要读库、调模型、打日志，那些都没法在单测里跑；
 * 但「这批判定到底算不算过」是纯计算，值得固定成测试。
 *
 * 关键取舍：**判分失败不等于 0 分**。一条用例没拿到分数，
 * 说明这次评测无法证明质量，而不是质量差。所以它会让 gate 进入
 * `incomplete`（退出码 2），而不是被当成 0 拉低均分。
 */

export type GateVerdict = 'passed' | 'below-threshold' | 'incomplete' | 'empty'

export interface GateCaseResult {
  caseId: string
  /** 0–10；判分失败为 null */
  score: number | null
  /** 被测调用或判分失败的原因 */
  error: string | null
}

export interface GateSummary {
  total: number
  /** 真正拿到分数的条数 */
  scored: number
  /** 有分数的用例均分；一条都没有时为 null */
  average: number | null
  minScore: number
  verdict: GateVerdict
  /** 没有分数的用例 id，按传入顺序 */
  unscoredCaseIds: string[]
}

export function summarizeGate(results: GateCaseResult[], minScore: number): GateSummary {
  const total = results.length
  const scoredResults = results.filter((r) => r.score !== null)
  const unscoredCaseIds = results.filter((r) => r.score === null).map((r) => r.caseId)

  const average =
    scoredResults.length === 0
      ? null
      : scoredResults.reduce((sum, r) => sum + (r.score as number), 0) / scoredResults.length

  let verdict: GateVerdict
  if (total === 0) {
    verdict = 'empty'
  } else if (unscoredCaseIds.length > 0) {
    // 有缺口就不算过：均分再高，也不能代表没被测到的那几条
    verdict = 'incomplete'
  } else if (average === null || average < minScore) {
    verdict = 'below-threshold'
  } else {
    verdict = 'passed'
  }

  return {
    total,
    scored: scoredResults.length,
    average,
    minScore,
    verdict,
    unscoredCaseIds,
  }
}
