import type { EvalResult } from '@prisma/client'
import { prisma } from '@/lib/db'
import { describeError } from '@/lib/errors'
import { DEFAULT_PROVIDER_ID, getProvider } from '@/lib/providers'
import { judgeAnswer } from './judge'

/**
 * 跑一条评测用例：被测模型回答 → judge 打分 → 落库。
 *
 * 这段逻辑原来整段写在 API 路由里。抽出来的原因是：
 *   1. `scripts/eval-gate.ts` 要在 CI/命令行里跑同一套逻辑，不能只活在 HTTP 后面
 *   2. 路由从此只负责「解析请求、把错误翻成状态码」，业务逻辑可以单独演进
 *
 * **幂等**：同一个 (评测, 用例) 只会有一条结果。重复调用直接返回已有的那条，
 * **不会重复花钱**。靠 `@@unique([evalRunId, caseId])` 兜底 ——
 * 并发调用时两个请求可能同时通过检查，唯一的兜底是数据库约束。
 */

/** 调用方传错了 id / 数据集对不上。路由据此翻成 400/404，而不是一律 500 */
export class EvalCaseError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
    this.name = 'EvalCaseError'
  }
}

export interface RunEvalCaseOutcome {
  result: EvalResult
  /** true = 这一条以前跑过，直接复用了数据库里的结果，没有调模型 */
  cached: boolean
  /** 当前这次评测已完成的用例数 */
  doneCount: number
  /** 评测建立时快照的用例总数 */
  caseCount: number
}

export async function runEvalCase(
  evalRunId: string,
  caseId: string,
): Promise<RunEvalCaseOutcome> {
  const evalRun = await prisma.evalRun.findUnique({
    where: { id: evalRunId },
    include: { promptVersion: true },
  })
  if (!evalRun) throw new EvalCaseError('评测不存在', 404)

  const testCase = await prisma.datasetCase.findUnique({ where: { id: caseId } })
  if (!testCase) throw new EvalCaseError('用例不存在', 404)

  // 用例必须属于这次评测用的那个数据集。
  // 不查这一条的话，随便换个 caseId 就能把别的数据集的题混进这次评测里
  if (testCase.datasetId !== evalRun.datasetId) {
    throw new EvalCaseError('这条用例不属于本次评测的数据集', 400)
  }

  // 幂等：已经有结果就直接返回，不再调模型
  const existing = await prisma.evalResult.findUnique({
    where: { evalRunId_caseId: { evalRunId, caseId } },
  })
  if (existing) {
    const doneCount = await prisma.evalResult.count({ where: { evalRunId } })
    return { result: existing, cached: true, doneCount, caseCount: evalRun.caseCount }
  }

  const provider = getProvider(DEFAULT_PROVIDER_ID)
  const pv = evalRun.promptVersion

  // ---- 1. 被测模型作答 ----
  let output: string | null = null
  let inputTokens: number | null = null
  let outputTokens: number | null = null
  let latencyMs: number | null = null
  let error: string | null = null

  try {
    const answer = await provider.chat({
      model: pv.model,
      // 这里比的**只有 system 提示词**，所以业务提示词一律来自版本，不用用户手填
      system: pv.system,
      prompt: testCase.input,
      temperature: pv.thinking ? undefined : (pv.temperature ?? undefined),
      maxOutputTokens: pv.maxOutputTokens ?? undefined,
      thinking: pv.thinking,
      reasoningEffort: pv.reasoningEffort as 'low' | 'high' | 'max' | undefined,
    })

    output = answer.text
    inputTokens = answer.usage.inputTokens
    outputTokens = answer.usage.outputTokens
    latencyMs = answer.latencyMs
  } catch (err) {
    // 被测调用失败就不打分了：没东西可评。失败照样记一条，这是项目一贯的原则
    error = `被测调用失败：${describeError(err)}`
  }

  // ---- 2. judge 打分（只有被测调用成功才走） ----
  let score: number | null = null
  let scoreReason: string | null = null
  let judgeInputTokens: number | null = null
  let judgeOutputTokens: number | null = null

  if (output !== null) {
    const verdict = await judgeAnswer({
      judgeModel: evalRun.judgeModel,
      question: testCase.input,
      reference: testCase.reference,
      answer: output,
    })

    score = verdict.score
    scoreReason = verdict.reason
    judgeInputTokens = verdict.usage.inputTokens
    judgeOutputTokens = verdict.usage.outputTokens
    // judge 失败不影响「被测回答已经拿到」这个事实，所以两个错误分开记
    if (verdict.error) error = verdict.error
  }

  // ---- 3. 落库 ----
  let result: EvalResult
  try {
    result = await prisma.evalResult.create({
      data: {
        evalRunId,
        caseId,
        output,
        score,
        scoreReason,
        inputTokens,
        outputTokens,
        latencyMs,
        judgeInputTokens,
        judgeOutputTokens,
        error,
      },
    })
  } catch (err) {
    // 并发请求抢同一格：另一个请求已经写进去了。读回来返回，不算失败
    if (err && typeof err === 'object' && 'code' in err && err.code === 'P2002') {
      const raced = await prisma.evalResult.findUnique({
        where: { evalRunId_caseId: { evalRunId, caseId } },
      })
      if (raced) {
        const doneCount = await prisma.evalResult.count({ where: { evalRunId } })
        return { result: raced, cached: true, doneCount, caseCount: evalRun.caseCount }
      }
    }
    throw err
  }

  // ---- 4. 全部跑完了就把这次评测标记为完成 ----
  const doneCount = await prisma.evalResult.count({ where: { evalRunId } })
  if (doneCount >= evalRun.caseCount) {
    await prisma.evalRun.update({
      where: { id: evalRunId },
      data: { status: 'done', finishedAt: new Date() },
    })
  }

  return { result, cached: false, doneCount, caseCount: evalRun.caseCount }
}
