# wp.0-dsh-spike 验证报告

执行时间：2026-11-28（含 M0 终审返工闭环）
执行环境：Node `v24.22.3`（`/home/oyx/.nvm/versions/node/v24.22.3/bin/node`）+ `corepack pnpm 11.28.5`

## 1. 结论摘要

1. 独立运行时方案（建议关闭 `is.node-runtime-choice`）：显式使用 `/home/oyx/.nvm/versions/node/v24.22.3/bin` 运行本地 `deepseek-harness` 源码与 `@deepseek-ai/dsh-sdk-client`，无需改动宿主默认 Node `v22.19.0` 与 `~/.dsh`；需补充一条前置构建步骤：`pnpm run build:native-system` 编译 `native/system/packages/linux-x64/bin/glibc/system.node`（JSONL 会话文件锁 `flock` 强依赖该原生插件）。
2. 多 Session 隔离架构结论（建议关闭 `is.dsh-per-session-prompt`）：推荐**方案 A（单 DSH 子进程 + 自定义桌游 Cordis 插件 `--patch`）**。单进程即可在 `agent/created` 钩子内通过 `agent.ctx.systemPrompt.section(...)` 物理隔离每个 Session 的提示词，并通过 `agent.model.select(...)` 为每个角色路由不同模型；相比方案 B（3 个独立 DSH 子进程），未加 `strace` 跟踪的对比运行中常驻内存从 `485.1 MB`（5 人局约 `810 MB`）降至 `208.8 MB`，且避免了重复进程启动与多套连接管理。
3. 零读取与最小环境变量白名单隔离：`run-spike.ts` 与 `dsh-isolation-smoke.test.ts` 均彻底移除对真实宿主 `~/.dsh` 的任何遍历或 `stat`，且子进程仅传入显式最小 `env` 白名单（`PATH`、指向临时目录的隔离 `HOME`、`TMPDIR`、`AVALON_SESSION_CONFIG_PATH` / `DSH_SYSTEM_PROMPT` 与测试用 Mock 路由/密钥，严禁 `...process.env` 透传宿主环境）。经 `strace -f -e trace=file` 系统级审计，冒烟测试 `52,776` 条系统调用与对比脚本 `292,662` 条系统调用中，对 `/home/oyx/.dsh` 与 `/home/oyx/.agents` 命中次数均为 `0`。
4. 自定义模型路由验证：已验证 `llm-deepseek-api-key`（Messages 协议 + 自定义 `baseURL` / `apiKeyEnv`）与 `llm-pi-ai`（OpenAI 兼容网关 `openai-completions` + 手工声明多路由）可在同一 DSH 进程内按角色分别生效，会话 JSONL 日志零凭据明文。
5. 真实模型基线说明（`is.real-model-baseline`）：当前隔离测试环境未配置独立游戏测试用真实模型 API Key（未读取宿主环境无关凭据），本次耗时与 Token 数据全部为**离线双协议 SSE Mock 基线**，不作为真实外部模型成本与响应体验结论；真实模型基线将在 M1 完成自定义模型配置并由用户配置测试模型后、`wp.1-playtest` 盲测试玩前补充实测。

## 2. 产物清单

- 隔离插件（按 Session 注入系统提示词与模型选择）：[avalon-session-plugin.ts](file:///home/oyx/proj/desktop-game/spikes/dsh-spike/avalon-session-plugin.ts)
- 裁剪与多模型网关补丁（禁用 `tool-fs`、`terminal-bash`、`terminal-pwsh`、`persistent-bash`、`persistent-pwsh`、`pty`、`subprocess`、`jobs`、`mcp-resources`）：[avalon-patch.cordis.yml](file:///home/oyx/proj/desktop-game/spikes/dsh-spike/avalon-patch.cordis.yml)
- 单进程模式补丁：[avalon-mode-a.cordis.yml](file:///home/oyx/proj/desktop-game/spikes/dsh-spike/avalon-mode-a.cordis.yml)
- 双协议本地 SSE Mock 服务器：[mock-llm.ts](file:///home/oyx/proj/desktop-game/spikes/dsh-spike/mock-llm.ts)
- 方案 A vs 方案 B 对比实测脚本：[run-spike.ts](file:///home/oyx/proj/desktop-game/spikes/dsh-spike/run-spike.ts)
- M0 规格冒烟测试（`tt.spec-dsh-smoke`）：[dsh-isolation-smoke.test.ts](file:///home/oyx/proj/desktop-game/tests/spec/dsh-isolation-smoke.test.ts)

## 3. 单进程插件 vs 多实例隔离对比数据（离线 Mock 基线）

| 指标 | 方案 A（单 DSH 子进程 + Cordis 插件） | 方案 B（3 个独立 DSH 子进程） |
| --- | --- | --- |
| 启动耗时（无 strace / strace 下） | 488.3 ms / 1761.7 ms | 484.6 ms / 1183.7 ms（并发启动 3 进程） |
| 子进程 RSS 内存（无 strace / strace 下） | 208.8 MB / 249.8 MB（1 进程承载 3 角色） | 485.1 MB / 479.1 MB（3 进程合计） |
| 单轮离线延迟（GM / Seat1 / Seat2，无 strace） | 55.7 ms / 71.3 ms / 15.3 ms | 52.8 ms / 97.9 ms / 101.6 ms |
| 工具裁剪 | `tools` 为空（零文件/Shell 工具） | `tools` 为空（零文件/Shell 工具） |
| 每 Session 独立人设 | 通过 `agent.ctx.systemPrompt.section` 覆盖 | 通过各进程 `DSH_SYSTEM_PROMPT` 覆盖 |
| 按角色模型路由 | 通过 `agent.model.select` 动态路由 | 通过各进程 `initialize` 参数路由 |
| `strace` 宿主 `~/.dsh` 访问命中 | 0 次（292,662 条文件审计日志） | 0 次（292,662 条文件审计日志） |
| 隔离 `HOME/.dsh` 创建检查 | 未创建（仅写入 `DSH_HOME`） | 未创建（仅写入 `DSH_HOME`） |
| 会话 JSONL 凭据扫描 | 0 命中（6 份 JSONL 均无密钥） | 0 命中 |

说明：方案 A 中 `seat1` 延迟高于 `seat2` 是因为同一进程首次使用 `llm-pi-ai` 时触发 `openAICompletionsApi` 懒加载，后续会话复用已加载模块。

## 4. 源码边界与 M1 接入注意点

1. `HarnessSdkJsonRpcServer.initialize()` 默认设置进程级 `provider`/`model`，`createSession()` 不接受每会话系统提示词与模型参数；M1 的 `packages/agent-runtime` 应沿用方案 A 的自定义 Cordis 插件模式（监听 `agent/created` 与 `agent/request`），在保留 `DeepSeekHarness` 子进程隔离与 JSONL 持久化的同时支持动态按角色配置。
2. 严禁向 DSH 子进程透传 `...process.env`，必须由 `packages/agent-runtime` 显式构造最小环境变量白名单并将 `HOME` 指向局内隔离目录。
3. 源码直跑前必须在 `deepseek-harness/` 执行一次 `pnpm install --frozen-lockfile` 与 `pnpm run build:native-system`，且项目内所有启动脚本须显式绑定 `/home/oyx/.nvm/versions/node/v24.22.3/bin` 并设置隔离 `DSH_HOME`。
