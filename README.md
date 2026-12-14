# agent-eval

Agent 运行追踪与评测平台 —— 给 LLM Agent 做 trace + eval 的基础设施。

## 当前进度：Stage 2 ✅ 已上线

**https://agent-eval-six.vercel.app** · 评测页 `/evals`

- **Stage 0**：单次 LLM 调用的记录本 —— token / 耗时 / 成本落库并在页面上可查
- **Stage 1**：多步 Agent + trace 树 —— 模型可以查库、算数，来回好几步；一次运行产生的所有 span 在页面上渲染成**可展开的树**，并且**边跑边长**（SSE 流式）
- **Stage 2**：评测与对比 —— 数据集批量跑 + LLM-as-judge 打分 + 两个 prompt 版本并排对比

> 线上有一个现成的演示：数据集「算术应用题 · 5 题」跑了两版提示词。
> **v1-直接作答** 均分 8.0（利润题算成了 1650，judge 给了 0 分），**v2-分步计算** 均分 10.0。
> 这不是编的分数 —— 是模型真的在「直接给答案」时心算错了。

## 快速开始

```bash
# 1. 装依赖
npm install

# 2. 配环境变量（.env 是 gitignore 的，不会提交）
cp .env.example .env
# 然后编辑 .env，填入 DEEPSEEK_API_KEY 和两个 Neon 连接串
# （两个连接串为什么是两个，见 .env.example 里的注释）

# 3. 建数据库表
npm run db:migrate

# 4. 起服务
npm run dev
```

打开 http://localhost:3000

> **改完 `.env` 一定要重启 dev server。** 环境变量是进程启动时读进内存的，
> 热更新不会重新读。改了密码却还在用旧的连库，报出来的是「连不上数据库」——
> 看起来像网络问题，其实是进程里揣着过期凭据。这个坑踩过一次。

## 常用命令

| 命令 | 作用 |
|---|---|
| `npm run dev` | 开发服务器 |
| `npm test` | 单元测试（Node 自带 test runner + `tsx`） |
| `npm run eval:gate -- --eval <id> --min 9` | 评测回归门槛：均分不达标退出码 1 |
| `npm run eval:gate -- --list` | 列出最近的评测及其 id |
| `npm run lint` | ESLint |
| `npm run db:migrate` | 应用 schema 变更，生成迁移文件 |
| `npm run db:studio` | 可视化查看数据库（`prisma studio`） |
| `npm run build` | 生产构建 |

## 测试

```bash
npm test
```

只跑**纯函数**的单测：不连数据库、不需要 API key，几百毫秒跑完。

| 文件 | 测什么 |
|---|---|
| `src/lib/eval/parse-judge.test.ts` | 16 种模型可能吐出的形状；解析失败必须抛异常（调用方据此记 `null`，不是 `0`） |
| `src/lib/agent/sse.test.ts` | 同一份数据按任意字节数切块，解码结果必须一样 |
| `src/lib/agent/tree.test.ts` | 父子关系、孤儿节点当根、同级排序 |
| `src/lib/runs.test.ts` | 按 runId 分组、token 不重复计数、失败判定 |
| `src/lib/eval/gate.test.ts` | 回归门槛判定：空数据集、等于阈值、低于阈值、有用例没分数 |

**为什么用 Node 自带的 test runner，不装 Vitest/Jest**：被测的都是纯函数，不需要 mock 框架、组件渲染和快照。`tsx` 本来就在依赖里，`tsx --test` 直接能跑 `.ts` 和 `@/` 别名 —— 少一套构建工具、少一份配置。等要测 React 组件或需要 mock 模块时再换也不迟。

会真调模型、真写库的**集成测试**在 `tests/integration/`，手动跑；说明和清理脚本见那里的 README。默认只允许本地地址，防止误打生产库。

### CI

`.github/workflows/ci.yml`：push 到 `main` 或提 PR 时，GitHub Actions 跑 `tsc --noEmit` → `npm run lint` → `npm test`。

**为什么需要**：这条分支一推就自动发生产（Vercel Git 集成），而测试只有本地手动跑才会执行 —— 中间没有任何关卡。CI 就是那道关卡。

**不需要配 secret**：单测都是纯函数，`prisma generate` 只读 schema 生成类型、不连数据库。workflow 里那两个 `POSTGRES_*` 是假值，仅仅让 generate 不报「变量未找到」。

### 评测回归门槛（eval gate）

评测页是给人看的；CI 需要的是一个**退出码**。

```bash
npm run eval:gate -- --list                    # 找评测 id
npm run eval:gate -- --eval <id> --min 9       # 均分 >= 9 才通过
```

一次跑完整个数据集，逐条打印分数，最后和阈值比较：

```
有分数 5/5，均分 8.00（阈值 9）
❌ 未通过：均分低于阈值     # 退出码 1
```

- **已跑过的用例直接复用数据库结果**，不重复花钱；想强制重跑就新建一次评测（历史不可变）
- 退出码：`0` 通过 / `1` 均分低于阈值 / `2` 参数错误或无法判定
- **判分失败不进均分，也不会被当成 0 分**：它让 gate 进入「无法判定」（退出码 2）。没测出来的东西不能算通过 —— 这和 `parse-judge.ts` 里「解析失败必须抛异常」是同一条原则
- 逻辑抽在 `src/lib/eval/run-case.ts`，网页和 CLI 共用同一套；判定规则是纯函数 `src/lib/eval/gate.ts`，有单测

**为什么值得有**：人工看分数不可规模化，prompt 改坏了也没有东西会拦。挂进 CI 之后，评测才从「演示」变成「基础设施」。接 CI 时建议用**手动触发**（`workflow_dispatch`）并注入 `DEEPSEEK_API_KEY` —— 每次 push 都真跑模型会把钱烧在没必要的提交上。

### 在 GitHub Actions 里手动触发

`.github/workflows/eval-gate.yml` 是 `workflow_dispatch`：在 Actions 页面选它，填 `eval_id` 和阈值，点 Run。

它需要三个**仓库 secret**，值只通过 secret 注入，不写进任何提交：

| secret | 来源 |
|---|---|
| `POSTGRES_PRISMA_URL` | 本地 `.env` 里的同名变量（连接池） |
| `POSTGRES_URL_NON_POOLING` | 本地 `.env` 里的同名变量（直连） |
| `DEEPSEEK_API_KEY` | 本地 `.env` 里的同名变量 |

没配时 workflow 第一步会明确写出缺哪个，不会在 Prisma 连接处甩一句看不懂的错。

**注意它连的是生产库**：gate 是幂等的，已有结果的用例直接复用、不重复花钱；只有评测没跑完时才会写新结果。真要跑全新评测，先想清楚成本。

## 项目结构

```
scripts/
└── eval-gate.ts                   ★ 评测回归门槛 CLI（npm run eval:gate）
src/
├── app/
│   ├── page.tsx                    主页：读数条 + 表单 + 历史运行列表
│   ├── evals/
│   │   ├── page.tsx                评测首页：发起评测 + 评测记录 + 两个录入表单
│   │   └── [id]/page.tsx           ★ 单次评测：逐条结果 + 对比（?compare=<id>）
│   └── api/
│       ├── runs/
│       │   ├── route.ts            POST 跑一次调用并落库；GET 列历史
│       │   └── stream/route.ts     ★ 多步 agent：SSE 流式 + 边跑边落库
│       ├── datasets/route.ts       POST 建数据集（用例一次提交）；GET 列表
│       ├── datasets/[id]/route.ts  GET 数据集详情（带用例 id）
│       ├── prompts/route.ts        POST 建 prompt 版本（录入时校验模型名）
│       └── evals/
│           ├── route.ts            建评测记录（不跑模型）
│           └── [id]/cases/[caseId]/route.ts  ★ 跑一条用例：作答 → 判分 → 落库
├── components/
│   ├── SiteHeader.tsx              品牌 + 导航（服务端组件，当前页由页面传入）
│   ├── form-styles.ts              表单控件的公共类名
│   ├── RunForm.tsx                 表单（客户端）：单次 / Agent 两种模式
│   ├── AgentRun.tsx                正在跑的这次运行：状态 + 流式正文 + 实时树
│   ├── TraceTree.tsx               ★ 递归渲染 trace 树，可展开
│   ├── RunList.tsx                 历史运行列表，展开看那次的树
│   ├── DetailBlock.tsx             展开后的详情块（列表和树共用）
│   ├── DatasetForm.tsx             录数据集：一行一条，`||` 分隔参考答案
│   ├── PromptVersionForm.tsx       建 prompt 版本（模型 + 采样参数绑在版本上）
│   ├── StartEvalForm.tsx           选数据集 × 版本，发起评测
│   ├── EvalRunner.tsx              ★ 客户端串行循环，逐条跑完剩下的用例
│   ├── EvalResults.tsx             逐条结果表，展开看回答和判分理由
│   └── CompareSelect.tsx           选另一个评测来对比
└── lib/
    ├── db.ts                       Prisma 单例
    ├── errors.ts                   把 unknown 异常转成一句人话
    ├── pricing.ts                  价格表 → 成本估算
    ├── runs.ts                     平铺 span → 按 runId 分组的「运行」
    ├── run-queries.ts              ★ 按「运行」分页读历史（先取 runId，再取整棵树）
    ├── spans.ts                    span 的序列化与 JSON 字段解析
    ├── use-agent-stream.ts         客户端：消费 SSE，边收边更新界面
    ├── agent/
    │   ├── events.ts               SSE 线路上传的事件类型
    │   ├── prompt.ts               agent 的系统提示词
    │   ├── sse.ts                  SSE 编解码
    │   └── tree.ts                 平铺数组 → 树
    ├── eval/
    │   ├── judge.ts                LLM-as-judge：选判分模型 + 调模型 + 兜底
    │   ├── parse-judge.ts          ★ judge 输出的容错解析（可脱离服务单测）
    │   ├── run-case.ts             跑一条用例（作答 → 判分 → 落库），网页和 CLI 共用
    │   └── gate.ts                 ★ 回归门槛判定（纯函数，有单测）
    ├── tools/
    │   ├── index.ts                工具注册表
    │   ├── query-spans.ts          查平台自己的历史记录
    │   └── calculate.ts            精确计算（不用 eval）
    └── providers/                  ★ provider adapter 层
        ├── types.ts                LLMProvider 接口（契约）
        ├── deepseek.ts             DeepSeek 实现（chat + runAgent）
        └── index.ts                注册表
```

### provider adapter 层

这一层解决的问题：把「用哪个模型厂商」从业务代码里赶出去。

页面和 API 路由只认 `LLMProvider` 接口，不认 DeepSeek。**加新 provider 只需要两步**：新建一个实现文件 + 在 `index.ts` 注册。别处一行都不用改。

模型能力（是否支持思考模式、是否支持图片）由 provider 自己声明，前端据此渲染表单 —— 加新模型时 UI 自动跟上，不用改前端。

**AI SDK 的类型不外泄。** `deepseek.ts` 把 SDK 的流翻译成我们自己的 `AgentEvent`，上层只认这套事件。这样换厂商时上层不用动，也意味着 SDK 升级踩坑的范围被限制在一个文件里。

### agent 是怎么跑起来的

```
用户提问
  │
  ├─ 第 1 步  llm_call ──→ tool_call (query_spans)   模型决定：先查数据
  ├─ 第 2 步  llm_call ──→ tool_call (calculate)     拿到数据后：交给工具算
  └─ 第 3 步  llm_call                               看到结果：给最终答案
```

**工具集只有两个：一个取数、一个算数。**

- `query_spans` —— 查平台自己记录的历史调用。所以这个评测平台能被 agent 用来查自己的 trace，数据不是造的
- `calculate` —— 精确计算。**为什么需要它**：LLM 是在「猜下一个 token」，不是在做算术，三位数加减都可能错，而且错得很自信。正确做法不是让它算准点，而是**别让它算**。这个工具刻意不用 `eval` —— 那等于把服务器交给模型生成的字符串

**为什么整个过程要流式（SSE）**：agent 跑三步可能要十几秒。普通响应要等全部跑完才返回，用户盯着白屏，也看不出卡在哪一步。SSE 让每一步、每个字立刻推出去，**树是边跑边长的**。

## 数据模型

Stage 0 只有一张 `Span` 表。Stage 0 建表时就把 `parentId` 自关联留好了，所以 Stage 1 **没有改表结构** —— 这正是「Stage 0 重点是数据模型建对」的回报。Stage 2 新增了 5 张评测相关的表，`Span` 仍然**一行未改**。

```
id | runId | parentId | type | name | input | output
   | model | inputTokens | outputTokens | latencyMs | createdAt
```

- `type`：`agent_run` | `llm_call` | `tool_call`
- `parentId`：自关联成 trace 树，`null` 表示这次运行的根节点
- `input` / `output`：JSON 字符串，**形状按 type 分三种**（见 `src/lib/spans.ts` 的注释）

树形状：

```
agent_run            一次运行一个根节点，parentId = null
├─ llm_call          第 1 步：模型决定调工具
│  └─ tool_call      工具执行，挂在发起它的那次调用下
└─ llm_call          第 2 步：看到工具结果后作答
```

**为什么 `tool_call` 要挂在 `llm_call` 下面而不是平铺**：这样一眼能看出「哪个工具是被哪一步决策调起来的」。平铺的话，因果就丢了。

### 落库时机：树为什么能「边跑边长」

| agent 事件 | 数据库动作 |
|---|---|
| 运行开始 | INSERT `agent_run` |
| `step_start` | INSERT `llm_call`（先建空壳） |
| `tool_call` | INSERT `tool_call` |
| `tool_result` | UPDATE 那条 `tool_call`（补结果和耗时） |
| `step_end` | UPDATE 那条 `llm_call`（补正文、token、耗时） |
| 运行结束 | UPDATE `agent_run`（补最终答案、汇总 token、总耗时） |

每次写库都往 SSE 推一条 `{ type: 'span', span }`，客户端 upsert 进 Map 再重建树。

**span id 由我们自己用 `crypto.randomUUID()` 生成**，不等数据库返回 —— 这样父 span 的行还没写，子 span 就能引用它的 id。

### 历史列表按「运行」分页

首页一页 20 次运行，分两步读：

1. `groupBy({ by: ['runId'], _max: { createdAt } })` 在数据库里按运行分组 —— **分页发生在这里**；
2. 拿这一页的 runId 去 `findMany`，把这些运行的全部 span 取回来。

**为什么不直接 `take: 300` 条 span 再分组**：一次 agent 运行有 6–9 个 span，300 条的窗口很容易落在某次运行中间。子 span 的父节点没查进来，树就少一截，而且页面上看不出少了谁 —— 这是会**静默出错**的那类 bug。按运行分页，每一页里的每棵树都是完整的。

> 顺带一提：`skip/take` 分页在「两页之间刚好有新运行写入」时可能重复或跳过一条。这个页面不是实时流，接受这个代价；要严格的话得换成 `(createdAt, runId)` 复合游标。

## 评测（Stage 2）

一次评测 = **一个数据集 × 一个 prompt 版本**。想看「哪个版本更好」，就拿同一个数据集跑两次，然后在详情页选这两次做对比。

| 表 | 装什么 |
|---|---|
| `Dataset` / `DatasetCase` | 一批固定的输入，参考答案可选 |
| `PromptVersion` | 一段 system 提示词 + 模型 + 采样参数（**绑在一起**，否则版本差异分不清是谁的功劳） |
| `EvalRun` | 一次评测：数据集 × 版本 × judge 模型 × 进度快照 |
| `EvalResult` | 一条用例的回答、分数、理由、两边的 token |

### 评测的调用为什么不写 Span 表

两个原因，都会**静默地把结果做错**：

1. `groupByRun` 会把同一个 `runId` 下所有 `llm_call` 的 token 和步数加起来。judge 的调用如果落成同一次运行的 `llm_call`，**judge 烧的 token 会被算进被测模型的成绩里** —— 对比结果直接失真，而且不报错。
2. 首页的历史列表按「运行」分页（一页 20 次）。一次 20 条用例的评测如果每条都记成一次运行，会占满整整一页，把真正要看的 agent 运行挤走 —— 而那本来也不是一次「运行」，是评测里的一条抽样。

不带工具的评测，一条用例就是一次普通调用，本来也没有树可看，所以这些数字记在 `EvalResult` 里就够了。**评测是组织层，Span 是执行层，两层分开。**

### 为什么一条用例一个请求

`/api/evals/[id]/cases/[caseId]` 每次只跑一条。Vercel 函数上限 60 秒，30 条用例 × 2 次调用塞进一个请求必定超时；而且超时之后既不知道跑到哪，也拿不到已经花了钱的结果。

逐条跑还带来两个好处：

- **断了能接着跑**：每条跑完就落库，下次进来剩几条跑几条
- **幂等**：`@@unique([evalRunId, caseId])` 保证同一个 (评测, 用例) 只有一条结果。重复请求直接返回已有的，**不会重复花钱**；并发点击时靠数据库约束兜底

### judge 的三条硬约束

1. **judge 必须是被评模型之外的另一个模型**（`pickJudgeModel` 强制）。让模型给自己的输出打分有系统性的偏好偏差
2. **输出容错解析**。即使提示词写了「只输出 JSON」，模型仍会给 ```json 包裹、前面加一句解释、或把分数写成字符串 `"8"`。解析器（`parse-judge.ts`）扛得住这些，并且有 16 个用例单独测
3. **解析失败记 `null` 不是 0**。0 分会把「没测出来」和「答得差」混为一谈 —— 两个版本的分数差就可能是解析失败造出来的假差距

判分温度固定为 0：同一条回答两次打出 7 分和 9 分的话，版本差异就淹没在采样噪声里了。

## 三级台阶

| 阶段 | 交付物 | 状态 |
|---|---|---|
| **Stage 0** | 单次 LLM 调用的记录本 | ✅ 已上线 |
| **Stage 1** | 多步 Agent + trace 树 | ✅ 已上线 |
| **Stage 2** | 评测与对比（数据集 + LLM-as-judge + prompt 版本对比） | ✅ 已上线 |

## 技术栈

Next.js 16 (App Router) · React 19 · TypeScript · Prisma 6 + Postgres (Neon) · Vercel AI SDK 7 + `@ai-sdk/deepseek`

## 已知事项

- **数据库是 Neon Postgres**（US East / `iad1`，跟 Vercel 函数同区）。连接串由 Vercel 的 Neon 集成自动注入。
  两个连接串用途不同：应用侧走 `POSTGRES_PRISMA_URL`（**连接池**），迁移走 `POSTGRES_URL_NON_POOLING`（**直连**）。
  原因是 Vercel 是 serverless —— 每个请求可能落在新进程里，直连会把连接数用光；而连接池（pgbouncer）不支持迁移要用的部分 SQL 语句。
  本地开发也连同一个库（没有本地 Postgres），所以「本地好的线上坏」这类问题不会出现。
- **成本为上限估算**：按高峰价、输入未命中缓存计算，实际账单通常更低。
- **`/api/runs/stream` 和 `/api/evals/[id]/cases/[caseId]` 都设了 `maxDuration = 60`**：Vercel 函数默认 10 秒就掐。多步 agent 和「作答 + 判分」都容易超过，而且被掐断时**不报错**，流就那么停了，看起来像「模型没反应」。
- **评测不会自己停**：跑到一半关页面，`EvalRun.status` 会一直停在 `running`。再进详情页点一次「跑剩下 N 条」就接着跑，已完成的用例不会重复调用。
- 踩坑记录见 `notes/`。
