/**
 * 评测回归门槛：跑完一次评测，均分低于阈值就让进程失败。
 *
 * 为什么需要它：网页上的评测是「人看分数」，CI 看不了。prompt 改坏之后，
 * 没有任何东西会拦住你。有了这个命令，评测就能挂进 CI，变成一道自动关卡。
 *
 * 用法：
 *   npm run eval:gate -- --eval <evalRunId> --min 9
 *   npm run eval:gate -- --list
 */

// dotenv 必须是第一个 import：PrismaClient 在模块加载时读连接串。
// dotenv 不会覆盖已经存在的环境变量，所以 CI/线上注入的值优先。
import 'dotenv/config'
import { prisma } from '@/lib/db'
import { describeError } from '@/lib/errors'
import { summarizeGate, type GateCaseResult } from '@/lib/eval/gate'
import { JUDGE_MAX_SCORE } from '@/lib/eval/judge'
import { EvalCaseError, runEvalCase } from '@/lib/eval/run-case'
import { estimateCostUsd, formatCostUsd, formatLatency } from '@/lib/pricing'

/** 默认阈值：满分 10 的 80%。低于这个数说明明显退化了 */
const DEFAULT_MIN_SCORE = JUDGE_MAX_SCORE * 0.8

interface CliArgs {
  evalId: string | null
  minScore: number
  list: boolean
  help: boolean
}

/** 参数错误。和「评测没过」分开：用法错了是 2，不是 1 */
class UsageError extends Error {}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = { evalId: null, minScore: DEFAULT_MIN_SCORE, list: false, help: false }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    switch (arg) {
      case '--eval': {
        const value = argv[++i]
        if (!value) throw new UsageError('--eval 后面要跟评测 id')
        args.evalId = value
        break
      }
      case '--min': {
        const raw = argv[++i]
        const value = Number(raw)
        if (!raw || !Number.isFinite(value) || value < 0 || value > JUDGE_MAX_SCORE) {
          throw new UsageError(
            `--min 需要 0–${JUDGE_MAX_SCORE} 之间的数字，收到：${raw ?? '（空）'}`,
          )
        }
        args.minScore = value
        break
      }
      case '--list':
        args.list = true
        break
      case '--help':
      case '-h':
        args.help = true
        break
      default:
        throw new UsageError(`未知参数：${arg}`)
    }
  }

  return args
}

function printUsage() {
  console.log(`评测回归门槛

用法：
  npm run eval:gate -- --eval <evalRunId> [--min 8]
  npm run eval:gate -- --list

选项：
  --eval <id>   要跑的评测 id（用 --list 查）
  --min <n>     均分阈值，0–${JUDGE_MAX_SCORE}，默认 ${DEFAULT_MIN_SCORE}
  --list        列出最近的评测
  --help        显示这段说明

退出码：
  0  通过
  1  均分低于阈值
  2  参数错误 / 无法判定（有用例没拿到分数）`)
}

async function listEvals() {
  const evals = await prisma.evalRun.findMany({
    orderBy: { createdAt: 'desc' },
    take: 20,
    include: {
      dataset: { select: { name: true } },
      promptVersion: { select: { name: true } },
      _count: { select: { results: true } },
    },
  })

  if (evals.length === 0) {
    console.log('还没有评测记录。先在 /evals 页面发起一次。')
    return
  }

  console.log('最近的评测（最多 20 条）：\n')
  for (const e of evals) {
    const date = e.createdAt.toISOString().slice(0, 16).replace('T', ' ')
    console.log(
      `${e.id}  ${e.status}  ${e._count.results}/${e.caseCount} 条  ` +
        `${e.dataset.name} × ${e.promptVersion.name}  ${date}`,
    )
  }
}

async function runGate(evalRunId: string, minScore: number) {
  const evalRun = await prisma.evalRun.findUnique({
    where: { id: evalRunId },
    include: {
      promptVersion: true,
      dataset: { include: { cases: { orderBy: { position: 'asc' } } } },
    },
  })

  if (!evalRun) {
    console.error(`找不到评测：${evalRunId}`)
    console.error('用 --list 看有哪些。')
    process.exitCode = 2
    return
  }

  const cases = evalRun.dataset.cases
  console.log(`评测 ${evalRun.id}`)
  console.log(`  数据集：${evalRun.dataset.name}（${cases.length} 条）`)
  console.log(`  版本：  ${evalRun.promptVersion.name}（${evalRun.promptVersion.model}）`)
  console.log(`  judge： ${evalRun.judgeModel}`)
  console.log(`  阈值：  均分 >= ${minScore}`)
  console.log('')

  const results: GateCaseResult[] = []
  let inputTokens = 0
  let outputTokens = 0
  let judgeInputTokens = 0
  let judgeOutputTokens = 0
  let latencyMs = 0
  let costUsd: number | null = 0

  for (const [index, testCase] of cases.entries()) {
    const label = `[${index + 1}/${cases.length}]`
    try {
      // 已经跑过的用例会直接复用数据库里的结果，不重复花钱
      const outcome = await runEvalCase(evalRun.id, testCase.id)
      const r = outcome.result

      const scoreText = r.score === null ? '无分  ' : `${String(r.score).padStart(2)}/10`
      const cachedText = outcome.cached ? '（复用）' : ''
      const errorText = r.error ? `  ${r.error}` : ''
      console.log(`${label} ${scoreText}${cachedText}${errorText}`)

      results.push({ caseId: testCase.id, score: r.score, error: r.error })

      inputTokens += r.inputTokens ?? 0
      outputTokens += r.outputTokens ?? 0
      judgeInputTokens += r.judgeInputTokens ?? 0
      judgeOutputTokens += r.judgeOutputTokens ?? 0
      latencyMs += r.latencyMs ?? 0

      const testedCost = estimateCostUsd(evalRun.promptVersion.model, r)
      const judgeCost = estimateCostUsd(evalRun.judgeModel, {
        inputTokens: r.judgeInputTokens,
        outputTokens: r.judgeOutputTokens,
      })
      const caseCost =
        testedCost === null || judgeCost === null ? null : testedCost + judgeCost
      costUsd = costUsd === null || caseCost === null ? null : costUsd + caseCost
    } catch (err) {
      const message = err instanceof EvalCaseError ? err.message : describeError(err)
      console.error(`${label} 跑用例失败：${message}`)
      results.push({ caseId: testCase.id, score: null, error: message })
    }
  }

  const summary = summarizeGate(results, minScore)

  console.log('')
  console.log(
    `有分数 ${summary.scored}/${summary.total}，` +
      `均分 ${summary.average === null ? '—' : summary.average.toFixed(2)}（阈值 ${minScore}）`,
  )
  console.log(
    `token：被测 ${inputTokens + outputTokens}，judge ${judgeInputTokens + judgeOutputTokens}；` +
      `被测调用总耗时 ${formatLatency(latencyMs)}；成本上限约 ${formatCostUsd(costUsd)}`,
  )

  switch (summary.verdict) {
    case 'passed':
      console.log('\n✅ 通过')
      break
    case 'below-threshold':
      console.error('\n❌ 未通过：均分低于阈值')
      process.exitCode = 1
      break
    case 'incomplete':
      console.error(
        `\n⚠️ 无法判定：${summary.unscoredCaseIds.length} 条没拿到分数。` +
          '判分失败不等于 0 分，所以不能让这次评测「通过」。',
      )
      process.exitCode = 2
      break
    case 'empty':
      console.error('\n⚠️ 数据集里没有用例')
      process.exitCode = 2
      break
  }
}

async function main() {
  let args: CliArgs
  try {
    args = parseArgs(process.argv.slice(2))
  } catch (err) {
    console.error(err instanceof UsageError ? err.message : describeError(err))
    printUsage()
    process.exitCode = 2
    return
  }

  if (args.help) {
    printUsage()
    return
  }

  if (args.list) {
    await listEvals()
    return
  }

  if (!args.evalId) {
    console.error('缺少 --eval <id>（或用 --list 查看已有评测）')
    printUsage()
    process.exitCode = 2
    return
  }

  await runGate(args.evalId, args.minScore)
}

main()
  .catch((err) => {
    console.error(describeError(err))
    process.exitCode = 2
  })
  .finally(async () => {
    await prisma.$disconnect()
  })
