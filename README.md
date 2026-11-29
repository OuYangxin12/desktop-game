# Agent 原生桌游平台 · 阿瓦隆 MVP（desktop-game）

基于隔离的 DeepSeek Harness 运行时构建的本地单人多 Agent 对话桌游平台，首期交付 5 人极简阿瓦隆 MVP（1 真人 + 4 AI + 1 盲态 GM），并沉淀可复用的通用桌游引擎与用户自定义模型按角色路由能力。

## 架构分层

- `packages/engine`：通用确定性桌游引擎（阶段状态机、视野过滤器 `VisibilityFilter`、封闭票仓、幂等锁、E1-E9 异常与技术中断恢复、JSONL 审计日志，零阿瓦隆硬编码）。
- `packages/agent-runtime`：DSH 单进程隔离运行层（Cordis 插件按 Session 注入提示词与模型路由、禁用全部文件/Shell 工具、最小环境变量白名单与 `0600` 凭据库）。
- `packages/games/avalon`：5 人极简阿瓦隆规则包（梅林 + 2 忠臣 vs 刺客 + 1 爪牙，5 轮出征 `[2, 3, 2, 3, 3]`，差异化 AI 人设与盲态 GM 提示词）。
- `apps/web`：本地轻量单人 Web 桌面与模型设置页（Node 原生 HTTP/SSE 服务 + 无构建浏览器前端，M1 严禁暴露 AI `privateThought`）。
- `spikes/dsh-spike`：M0 隔离集成验证与单进程/多进程内存对比记录。

## 环境准备

本项目将 `deepseek-harness` 作为只读 Git 子模块管理，完全脱离本机 `~/.dsh` 环境运行，需要 **Node.js `v24.22.3`**（或 `>= 26.13.1`）与 `pnpm`：

```bash
# 1. 拉取仓库与 deepseek-harness 子模块
git clone --recursive https://github.com/OuYangxin12/desktop-game.git
cd desktop-game

# 若已克隆主仓，可单独初始化子模块
git submodule update --init --recursive

# 2. 在 Node v24.22.3 下安装上游依赖并编译原生文件锁 system.node
cd deepseek-harness
corepack pnpm install --frozen-lockfile
corepack pnpm run build:native-system
cd ..
```

> 说明：`package.json` 中的脚本默认指向 `/home/oyx/.nvm/versions/node/v24.22.3/bin/node`；在其他机器运行如路径不同，请将对应脚本或 `PATH` 指向本机的 Node `v24.22.3` 可执行文件。

## 启动本地试玩

```bash
npm run start:web
```

默认监听 `http://127.0.0.1:8787`（可通过环境变量 `AVALON_WEB_PORT`、`AVALON_WEB_HOST` 与 `AVALON_WEB_DATA_DIR` 覆盖）。打开页面后点击右上角「模型设置」，配置自定义模型档案与 API Key（支持 1 套 `deepseek-official` 与多套 `openai-compatible` 网关及按角色覆盖，密钥仅本地 `0600` 存储）即可开局。

## 类型检查与自动化测试

```bash
# 全仓与 Web 前端类型检查
npm run typecheck
./deepseek-harness/node_modules/.bin/tsc --noEmit -p apps/web/tsconfig.json

# 分项与全量回归测试
npm run test:engine
npm run test:visibility
npm run test:model-routing
npm run test:avalon-rules
npm run test:web
npm run test:e2e
npm run test:all
```

## 设计元与文档驱动

本项目采用结构化 XML 设计元驱动设计、开发、测试与验收：

- 唯一手写设计元：[`.dsh/design/avalon/design.xml`](.dsh/design/avalon/design.xml)
- 生成视图：[总体设计方案](.dsh/design/avalon/generated/design.md)、[演进与研发计划](.dsh/design/avalon/generated/plan.md)、[验收与测试方案](.dsh/design/avalon/generated/test.md)
- M1 试玩验收记录表：[`tests/playtest/m1-avalon-rubric.md`](tests/playtest/m1-avalon-rubric.md)
