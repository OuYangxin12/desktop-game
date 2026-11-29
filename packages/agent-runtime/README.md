# @avalon/agent-runtime

阿瓦隆 MVP 的 DSH 隔离运行层（`wp.1-model-config`）：用户自定义模型档案、按角色路由、凭据隔离、结构化回合与计量。

## 职责边界

| 由本包负责 | 由 `packages/engine` 负责 |
| --- | --- |
| 模型档案校验、按角色路由、协议选择 | 规则裁决、阶段流转、胜负 |
| 凭据存储/解析/脱敏、子进程最小 env | E1/E2/E7 行动合法性 |
| 单进程 DSH 子进程 + per-Session 提示词与模型 | E3/E5/E9 重试与降级计数 |
| `AgentTurnEnvelope` 形状校验（可关闭） | 用 `AgentTurnDriver` 适配器接入，校验也归它 |

`createAgentTurnDriver()` 默认 `maxAttempts: 1`、`validateEnvelope: false`，把重试和 schema 判定都留给引擎，避免两层重试叠乘。

## 模块

- `config.ts`：`ModelRoutingConfig` 校验与解析（开局前阻断缺配/非法配置）。
- `credentials.ts`：受保护本地凭据库（JSON，`0600`，放宽权限直接拒绝）+ 显式环境变量白名单。
- `env.ts`：子进程环境白名单（`PATH`/`HOME`/`TMPDIR`/`LANG`/会话配置 + 凭据引用），禁止透传 `process.env`。
- `patch.ts`：生成项目内 Cordis 补丁，关闭全部文件/终端/Shell 工具，按档案声明 `llm-deepseek-api-key` 与 `llm-pi-ai` 路由，并关闭适配器内置重试。
- `session-plugin.ts`：子进程内按 Session 注入系统提示词、模型与 `maxTokens`。
- `envelope.ts`：`AgentTurnEnvelope` 解析/校验、300 字码点截断。
- `runtime.ts`：`DshAgentRuntime`，负责 preflight、启停、回合超时/中止/重试、Token 与耗时计量、审计 JSONL、凭据清洗。
- `driver.ts`：`AgentTurnDriver` 适配器（引擎入参 `actorId/sessionId/systemPrompt/userPrompt/timeoutMs` + `AbortSignal`）。
- `audit.ts` / `redact.ts` / `metrics.ts` / `util.ts`：审计、脱敏、计量与版本判定。

## 用法

```ts
import { DshAgentRuntime, createAgentTurnDriver } from '@avalon/agent-runtime'

const runtime = new DshAgentRuntime({
  matchId: 'm1',
  dshHome: '<repo>/state/dsh-home',       // 禁止指向宿主 ~/.dsh，preflight 会拒绝
  stateDir: '<repo>/state',
  routing: {
    profiles: [
      { id: 'ds', kind: 'deepseek-official', baseUrl: 'https://api.deepseek.com/anthropic',
        model: 'deepseek-v4-pro', apiKeyRef: 'GAME_DEEPSEEK_KEY', maxTokens: 2048 },
      { id: 'local', kind: 'openai-compatible', baseUrl: 'http://127.0.0.1:8000/v1',
        model: 'qwen3-32b', apiKeyRef: 'GAME_LOCAL_KEY' },
    ],
    defaultProfileId: 'ds',
    roleOverrides: { gm: 'ds', 'seat-1': 'local', 'seat-2': 'local' },
  },
  roles: [
    { role: 'gm', systemPrompt: '...盲态主持人...' },
    { role: 'seat-1', systemPrompt: '...' },
  ],
  credentials: { storePath: '<repo>/state/credentials.json', envAllowlist: ['GAME_DEEPSEEK_KEY'] },
})

await runtime.preflight()   // 校验 node/native/配置/凭据/目录
await runtime.start()
const turn = await runtime.runTurn('seat-1', '【私密视野】...请输出 JSON')
const driver = createAgentTurnDriver(runtime)  // 交给 GameEngine
await runtime.close()
```

凭据只以引用名出现在配置、生成的补丁、会话配置与审计日志里；值只在受保护凭据库或显式白名单环境变量中，运行时注入子进程 env。DIAG：`runtime.inspectChildEnvironment()` 返回子进程 env 快照与违规项，供隔离审计使用，调用方不得记录该结果。

## 运行规格用例

源码检出未构建 `deepseek-harness` 时必须让 tsx 读到 harness 的 `paths`，否则 SDK 会去找不存在的 `lib/`：

```bash
cd packages/agent-runtime
npm run spec
# 等价的显式命令（在仓库根执行）：
TSX_TSCONFIG_PATH=deepseek-harness/tsconfig.base.json \
  /home/oyx/.nvm/versions/node/v24.22.3/bin/node \
  --import ./deepseek-harness/node_modules/tsx/dist/esm/index.mjs \
  --test tests/spec/model-routing.test.ts
```

`tt.spec-model-routing` 覆盖：三档案跨双协议按角色路由、开局的配置/凭据/连通性阻断、子进程 env 白名单与隔离 `HOME`、日志/JSONL/错误对象凭据零命中、E3 重试与 E5 超时、引擎 `AgentTurnDriver` 适配。

## 约束

- 只支持一个 `deepseek-official` 档案/进程：该适配器的 provider 路由名固定；多个 Messages 协议网关请拆进程或改走 openai-compatible。
- 适配器内置重试被关闭，重试由运行时（`maxAttempts`）或引擎（E3/E5）单点负责。
- `scrubCredentialLeaks()` 会重写 DSH 会话 JSONL 以清除凭据明文，只在回合之间调用。
