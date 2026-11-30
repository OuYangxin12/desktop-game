### A. 附录：模型信息

| 项 | 值 |
| --- | --- |
| doc-kind |  |
| tracker |  |
| owner | 架构师【桌游】 |
| reviewers | 项目经理（pm）、开发组长（tech-lead） |
| status | draft（created 2026-11-28 / updated 2026-11-30） |
| target |  |
| related | deepseek-harness/；spikes/dsh-spike/REPORT.md；tests/playtest/m1-avalon-rubric.md；.dsh/skills/meta-doc-driven-dev |

| 版本 | 日期 | 变更 |
| --- | --- | --- |
| 0.1 | 2026-11-28 | 初版建模：确认目标游戏为阿瓦隆、单人本地运行、用户自定义模型及基于 DSH 隔离运行时的四阶段演进计划。 |
| 0.2 | 2026-11-28 | 启动 M0 并完成 wp.0-avalon-spec 初版：冻结 5 人极简阿瓦隆状态机、视野矩阵、inv.gm-blind、AI 输出契约与 E1-E8 异常处理表。 |
| 0.3 | 2026-11-28 | 按项目经理评审修复 4 项阻断项与 5 项边界；合入开发组长 wp.0-dsh-spike 实测证据，锁定单进程 Cordis 插件方案 A 与 Node v24.22.3 + build:native-system 方案，关闭 is.dsh-per-session-prompt 与 is.node-runtime-choice，显式登记 is.real-model-baseline。 |
| 0.4 | 2026-11-28 | 按项目经理 M0 终审返工要求完成 3 项修正：恢复 r.dsh-isolation 零读取零修改与最小环境变量白名单红线；修复两张核心表 XML 为 thead + 直系 tr 以产出有效 Markdown 表头分隔线与 HTML thead/tbody；冻结初始队长固定为 seat-1，并拆分可恢复中断态 PAUSED_TECH_ERROR 与不可逆终态 ABORTED_TECH_ERROR 的明确恢复转换；明确 M0 性能数据为离线 Mock 基线，wp.0-dsh-spike 与 tt.spec-dsh-smoke 退回返工待零读取审计闭环。 |
| 0.5 | 2026-11-28 | 合入开发组长 wp.0-dsh-spike 返工证据：移除宿主 ~/.dsh 遍历、改为显式最小 env 白名单与临时隔离 HOME，在 strace -f -e trace=file 系统调用审计下（smoke 52776 行、spike 292662 行）证实对真实宿主 ~/.dsh 零读取零修改，tt.spec-dsh-smoke 恢复为 exists，提交项目经理 M0 终审关闸。 |
| 0.6 | 2026-11-28 | M0 经项目经理独立复核通过（strace 52,566 条调用零命中宿主 ~/.dsh，Markdown/HTML 表格校验全绿，render --check 全绿）并完成关闸；m.0 置为 done，m.1 置为 doing，启动阶段 2 工作包 wp.1-engine-core 与 wp.1-model-config。 |
| 0.7 | 2026-11-28 | 阶段 2 独立复核通过并关闸：wp.1-engine-core（engine-core + tt.spec-visibility-leak 5/5 全绿，零阿瓦隆硬编码）与 wp.1-model-config（tt.spec-model-routing 5/5 全绿，strace 209,755 行调用零命中宿主 ~/.dsh，日志与 JSONL 凭据零命中）置为 done，tt.spec-visibility-leak 与 tt.spec-model-routing 置为 exists；启动阶段 3（wp.1-avalon-5p 与 wp.1-web-ui）。 |
| 0.8 | 2026-11-28 | 阶段 3 独立复核通过并关闸：wp.1-avalon-5p 与 wp.1-web-ui 置为 done，tt.spec-avalon-rules 与 tt.spec-e2e-5games 置为 exists；全仓根与 apps/web 类型检查 0 报错，10 套件 36 项测试全绿（含 5 局真实 HTTP/SSE+DSH 端到端回归与 strace 317,853 行零命中宿主 ~/.dsh）；进入阶段 4（项目经理独立验收审计与试玩准备，is.real-model-baseline 继续阻断 wp.1-playtest 直到用户配置真实模型密钥）。 |
| 0.9 | 2026-11-28 | 阶段 4 技术验收由项目经理独立复核通过：根与 apps/web 类型检查零报错，全仓 10 套件 36 项测试全绿，render --check 与上游零改动检查通过，独立 strace 复跑 E2E 得 317,880 行调用且宿主 ~/.dsh 与 ~/.agents 零命中，源码抽检确认最小 env 白名单、安全 UI 投影与 0600 凭据存储；创建 tests/playtest/m1-avalon-rubric.md 并将 tt.spec-playtest-eval 置为 exists（仅表示规格存在，未执行、未通过）；明确有效完成率分母包含技术中止局，is.real-model-baseline 与 m.1 保持未关闭。 |
| 1.0 | 2026-11-30 | 归档并提交真实网关修复 wp.1-hotfix-real-gateway：代码提交 67f558d715764b1bbabf688ee3c42196475097ee；修复 OpenCode 会话请求头、暂停局配置热重建、双 API Key 输入框、Base URL 端点规范化及上游错误透传；项目经理复跑两套 tsc 与 43/43 测试通过。开发组长真实单轮采样 completed（3741.59 ms，136/178/314 Token），仅作单次连通性与格式证据；完整真实对局基线、盲测试玩与 M1 关闸仍未完成。 |

| 单元 | 文件 | 符号 | 相关事实 |
| --- | --- | --- | --- |
| u.dsh-sdk-client | deepseek-harness/packages/sdk/client/README.zh.md | DeepSeekHarness | f.dsh-sdk-isolation |
| u.dsh-sdk-minimal | deepseek-harness/packages/bundle/sdk-minimal/cordis.patch.yml | sdk-minimal | f.dsh-sdk-minimal |
| u.dsh-llm-group | deepseek-harness/packages/llm/README.zh.md | llm-pi-ai | f.dsh-llm-adapters |
| u.dsh-root-pkg | deepseek-harness/package.json | engines.node | f.dsh-node-engine |
| u.spike-report | spikes/dsh-spike/REPORT.md | wp.0-dsh-spike | f.spike-native-system, f.spike-strace-zero-read |
| u.spike-plugin | spikes/dsh-spike/avalon-session-plugin.ts | avalon-session-isolation | f.spike-mode-a |
| u.spike-patch | spikes/dsh-spike/avalon-patch.cordis.yml | avalon-patch | f.spike-tool-strip |
| u.engine-core | packages/engine/src/index.ts | GameEngine | f.engine-core-verified |
| u.dsh-adapter | packages/agent-runtime/src/index.ts | DshAgentRuntime | f.model-routing-verified, f.opencode-real-single-turn |
| u.session-plugin | packages/agent-runtime/src/session-plugin.ts | llm-pi-ai/request-headers | f.real-gateway-hotfix-verified |
| u.web-settings | apps/web/public/app.js | collectSettingsPayload | — |
| u.game-avalon | packages/games/avalon/src/index.ts | AvalonGameModule | f.avalon-rules-verified |
| u.web-client | apps/web/src/engine-controller.ts | EngineAvalonController | f.e2e-5games-verified, f.m1-technical-acceptance |
| u.playtest-rubric | tests/playtest/m1-avalon-rubric.md | tt.spec-playtest-eval | f.playtest-rubric-ready |

| id | 主张 | 位置 | 状态 |
| --- | --- | --- | --- |
| f.dsh-sdk-isolation | DSH TypeScript SDK 客户端支持显式传入 dshHome、dshBin、profile、patches、env，并支持 session(id) 与 resumeSession(savedId) 持久化恢复 | `README.zh.md:41-85` | verified |
| f.dsh-sdk-minimal | sdk-minimal 组合包不依赖 dsh-base 或 Web 层，显式组装了模型调用、重试、基础压缩、Token 计量与 JSONL 会话持久化，但默认包含 bash/pwsh/fs 工具与全局 personaPrefix | `cordis.patch.yml:5-179` | verified |
| f.dsh-llm-adapters | DSH LLM 包组提供 llm-deepseek-api-key 与 llm-pi-ai 适配器，支持官方接口及手工声明的自定义模型网关 | `README.zh.md:27-38` | verified |
| f.dsh-node-engine | 拉取的 deepseek-harness 源码声明要求 Node ^24.22.3 或 >=26.13.1 及 pnpm@11.28.5（当前本机默认 Shell 为 Node v22.19.0，nvm 目录已安装 v24.22.3） | `package.json:7-10` | verified |
| f.spike-native-system | 源码直跑 deepseek-harness 需执行 pnpm install --frozen-lockfile 与 pnpm run build:native-system 生成 linux-x64/bin/glibc/system.node 原生文件锁，已在 Node v24.22.3 下验证通过（注：M0 延迟与 Token 数据均为离线双协议 Mock 基线，不代表真实外部模型表现） | `REPORT.md:8-41` | verified |
| f.spike-mode-a | 单进程方案 A 通过自定义 Cordis 插件在 agent/created 覆盖 deployment:persona-prefix 与 agent.model.select，并在 agent/request 挂载参数；离线 Mock 对比中 3 角色 RSS 仅 208.8 MB，比 3 进程方案 B（485.1 MB）节省 276.3 MB（约 57%），同进程内同时跑通 llm-deepseek-api-key 与两套 llm-pi-ai OpenAI 兼容网关 | `avalon-session-plugin.ts:34-75` | verified |
| f.spike-tool-strip | 裁剪补丁禁用 tool-fs、terminal-bash、terminal-pwsh、persistent-bash、persistent-pwsh、pty、subprocess、jobs 与 mcp-resources 后，发往 LLM 的请求 tools 为空且 JSONL 日志凭据扫描 0 命中 | `REPORT.md:24-34` | verified |
| f.spike-strace-zero-read | 经显式最小 env 白名单与临时隔离 HOME 改造后，strace -f -e trace=file 对 tt.spec-dsh-smoke（52776 行）与 run-spike.ts（292662 行）系统调用审计均录得对真实宿主 ~/.dsh 与 ~/.agents 零命中，证明零读取零修改 | `REPORT.md:1-41` | verified |
| f.engine-core-verified | packages/engine 完成通用状态机宿主、默认拒绝的视野过滤器、封闭票仓、提交幂等锁与 PAUSED_TECH_ERROR/ABORTED_TECH_ERROR 降级控制；tsc --noEmit 零报错，engine-core 与 tt.spec-visibility-leak 5/5 全绿且零阿瓦隆硬编码 | `index.ts:1-10` | verified |
| f.model-routing-verified | packages/agent-runtime 完成自定义模型档案与按角色路由、0600 凭据库、最小 env 白名单与 AgentTurnDriver 适配工厂；tt.spec-model-routing 5/5 全绿，strace 209,755 行审计对宿主 ~/.dsh 零命中、JSONL 凭据零命中（单进程支持 1 个 deepseek-official 档案 + 多套 openai-compatible 网关） | `index.ts:1-40` | verified |
| f.avalon-rules-verified | packages/games/avalon 实现 5 人极简阿瓦隆 GameModule、5 套差异化 AI 人设、盲态 GM 提示与 M1 零 privateThought UI 投影；tt.spec-avalon-rules 5/5 全绿，覆盖 5 种真人角色定向矩阵、E1-E9 异常分支、20 局随机回归与真实规则包零泄露断言 | `index.ts:1-40` | verified |
| f.e2e-5games-verified | apps/web 默认接入真实 EngineAvalonController（GameEngine + AvalonGameModule + DshAgentRuntime），生产模式移除 /dev/pause；全仓 10 套件 36 项测试全绿（含 apps/web 19 项与 tt.spec-e2e-5games 5 局连续真实 HTTP/SSE+DSH 端到端回归含 AI 在途刷新与服务重启恢复），strace 317,853 行系统调用对宿主 ~/.dsh 与 ~/.agents 均零命中 | `engine-controller.ts:1-45` | verified |
| f.m1-technical-acceptance | 项目经理在阶段 4 独立复跑根与 apps/web tsc --noEmit、全仓 10 套件 36 项测试（36/36 pass）及 render --check 全部通过；独立 strace 复跑 tt.spec-e2e-5games 得 317,880 行文件调用，对宿主 ~/.dsh 与 ~/.agents 均零命中；源码抽检确认生产 UI 经 getAvalonUiView 投影、DSH 子进程使用最小 env 白名单与隔离 HOME、凭据库为 0600 且接口仅回传脱敏状态。该结论仅为 M1 技术交付通过，不代表真实模型或盲测试玩已通过 | `package.json:9-20` | verified |
| f.playtest-rubric-ready | 已创建真实模型基线与盲测试玩记录表，包含路由快照、逐局延迟/Token/重试/fallback、10 局定量记录、5 人行为差异反馈和调优闭环；当前 0/10 正式样本，未执行、未通过 | `m1-avalon-rubric.md:1-60` | verified |
| f.real-gateway-hotfix-verified | wp.1-hotfix-real-gateway 已在代码提交 67f558d715764b1bbabf688ee3c42196475097ee 修复 OpenCode 会话请求头、自定义 headers、暂停局运行时热重建、双密钥输入合并、凭据清洗、Base URL 端点规范化及上游错误透传；项目经理独立复跑两套 tsc 零报错、全仓 10 套件 43/43 全绿，deepseek-harness 工作树无修改 | `session-plugin.ts:90-125` | verified |
| f.opencode-real-single-turn | 开发组长使用本地受保护的 OpenCode Go 配置完成真实 DshAgentRuntime 单轮采样：finishReason=completed，返回合法 AgentTurnEnvelope；单次延迟 3741.59 ms，输入 136、输出 178、总计 314 Token，未打印密钥。该记录只证明单次连通性与格式，不关闭完整对局基线或试玩验收 | `runtime.ts:409-460` | verified |

| from | 源 | 关系 | to | 目标 |
| --- | --- | --- | --- | --- |
| ri.dsh-adapter-cost | 【已大幅缓释】DSH 多 Session 隔离与提示词定制代价 | 由…跟踪 | is.dsh-per-session-prompt | 【已关闭】DSH 单进程内多 Session 差异化系统提示词注入方式 |
| ri.node-version | 【已缓释】DSH 源码 Node 版本与原生文件锁依赖 | 由…跟踪 | is.node-runtime-choice | 【已关闭】独立运行时的 Node 版本与包管理选型 |
| ri.latency-cost | 真实外部模型整局延迟、费用或结构化输出不稳定 | 由…跟踪 | is.real-model-baseline | 真实外部模型完整对局基线与盲测试玩未完成 |
| ri.info-leak | 跨角色私密信息或未亮票仓泄露 | 在…验证 | tt.spec-visibility-leak | tt.spec-visibility-leak |
| is.real-model-baseline | 真实外部模型完整对局基线与盲测试玩未完成 | 阻塞 | wp.1-playtest | 组织 MVP 盲测试玩与体验达标验收 |
