import type { EvalResult } from '@prisma/client'
import { NextResponse } from 'next/server'
import { describeError } from '@/lib/errors'
import { EvalCaseError, runEvalCase } from '@/lib/eval/run-case'

/**
 * 跑一条用例需要两次模型调用 + 一次 judge，通常是 3～10 秒。
 * 不写 maxDuration 的话默认 10 秒就可能被掐断。
 */
export const maxDuration = 60

/** 评测结果没有 schema 里的 JSON 列，直接原样返回即可，这里只是统一日期格式 */
function serializeResult(r: EvalResult) {
  return { ...r, createdAt: r.createdAt.toISOString() }
}

/**
 * 跑一条用例：被测模型回答 → judge 打分 → 落库。
 *
 * 具体逻辑在 `@/lib/eval/run-case` —— 抽出去是为了让 `scripts/eval-gate.ts`
 * 能在命令行/CI 里跑同一套逻辑。这个路由只负责解析参数、把错误翻成状态码。
 *
 * **为什么一条用例一个请求**：
 *   1. Vercel 函数上限 60 秒。30 条用例 × 2 次调用，塞进一个请求必定超时，
 *      超时后既不知道跑到哪，也拿不到已经花了钱的那些结果
 *   2. 逐条跑，中途关页面/断网最多损失当前这一条，重试时已完成的会直接复用
 */
export async function POST(
  _req: Request,
  { params }: { params: Promise<{ id: string; caseId: string }> },
) {
  // Next 16 的 route params 是 Promise，必须 await
  const { id, caseId } = await params

  try {
    const outcome = await runEvalCase(id, caseId)
    return NextResponse.json({
      result: serializeResult(outcome.result),
      doneCount: outcome.doneCount,
      caseCount: outcome.caseCount,
      // 只在命中缓存时才带这个字段，和原来的响应形状保持一致
      ...(outcome.cached ? { cached: true } : {}),
    })
  } catch (err) {
    if (err instanceof EvalCaseError) {
      return NextResponse.json({ error: err.message }, { status: err.status })
    }
    console.error(`[POST /api/evals/${id}/cases/${caseId}] 失败：`, err)
    return NextResponse.json({ error: describeError(err) }, { status: 500 })
  }
}
