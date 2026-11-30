<!-- GENERATED FILE - DO NOT EDIT.
     Source of truth: .dsh/design/avalon/design.xml
     Regenerate: python3 /home/oyx/.agents/skills/meta-doc-driven-dev/scripts/render.py .dsh/design/avalon/design.xml .dsh/design/avalon/build
     Verify:     python3 /home/oyx/.agents/skills/meta-doc-driven-dev/scripts/render.py --check .dsh/design/avalon/design.xml -->

# Agent 原生桌游平台与阿瓦隆设计方案

> 基于 DeepSeek Harness 隔离运行时构建单人多 Agent 对话桌游引擎，首期交付 5 人极简阿瓦隆并支持用户自定义模型

> 版本 1.0 · 状态 draft · 更新 2026-11-30 · 单一事实来源 `design.xml`

> 本文档是**演进与研发计划**视图，从 `.dsh/design/avalon/design.xml` 按 `view="plan"` 挑选生成；章节号与主文档一致，未包含的视图有：总体设计方案、验收与测试方案。



## 1. 概述

### 1.1 背景与目标

传统对话与剧本类桌游高度依赖经验丰富的 GM 和多名真人凑局。本项目旨在基于 DSH 构建长期可扩展的 Agent 原生桌游平台，让单名真人玩家即可与 1 名 GM 和多名 AI 玩家随时开局。

首期目标聚焦在经典隐藏身份推理桌游 阿瓦隆 的 5 人极简版，验证确定性规则引擎、严格 视野过滤、用户自定义模型与流畅的单人交互体验；随后通过 桌游内容包 机制逐步扩展至进阶阿瓦隆角色、叙事剧本推理及带道具资源的复杂桌游。

### 1.2 范围与非目标

**首期 MVP 范围口径**

首期（M1）仅交付本地单人可玩的 5 人极简阿瓦隆（1 真人 + 4 AI + 1 GM）与用户自定义模型设置；明确排除多人联机、账号系统、公网部署、复杂道具、剧本编辑器以及玩家界面上的 AI 私密思考展示（私密思考仅存服务端审计日志，M2 再做复盘视图）。

**DSH 隔离运行口径**

项目完全独立管理本地拉取的 `deepseek-harness` 源码与构建产物，显式使用 Node `v24.22.3`、项目目录内隔离的 `dshHome`、独立临时 `HOME` 与显式环境变量白名单（严禁透传宿主全量 `process.env`），全程零读取、零修改、零依赖用户本机 `~/.dsh` 与全局 `dsh` 环境（包括测试代码本身亦不得遍历真实宿主 `~/.dsh`）。

- **范围内**：独立隔离的 DSH 单进程运行封装、通用桌游引擎核心、用户自定义模型配置、5 人极简阿瓦隆内容包、本地轻量 Web 界面及全链路自动化测试与可观测日志。
- **非目标**：首期不做多人联机大厅、账号鉴权、公网部署、通用剧本可视化编辑器、玩家界面的 AI 私密思考展示，也不提前建设暂无游戏需求的复杂卡牌/地图系统。

## 3. 总体架构设计

### 3.1 四层解耦架构与核心决策

系统自底向上分为四层，每层边界清晰且独立演进：

1. **DSH 隔离运行层**（`packages/agent-runtime`）：采用 M0 实测胜出的方案 A，通过 `@deepseek-ai/dsh-sdk-client` 与 Node `v24.22.3` 启动单个隔离 DSH 子进程与项目内 `dshHome`，加载自定义 Cordis 插件在 `agent/created` 与 `agent/request` 为 GM 与每个 AI 座位注入独立提示词与自定义模型路由，复用流式输出、上下文压缩、JSONL 持久化与 Token 计量。
2. **通用桌游引擎层**（`packages/engine`）：掌握权威状态机、回合调度、合法性校验、视野过滤、封闭票仓、提交幂等锁、E1-E9 异常与降级中止及全链路审计日志，不耦合具体桌游规则。
3. **桌游内容包层**（`packages/games/*`）：以 桌游内容包 形式声明游戏规则、角色与视野矩阵、阶段定义、行动校验与胜负判定，首期实现 `avalon`（5 人极简阿瓦隆）。
4. **本地轻量 Web 表现层**（`apps/web`）：面向单人本地游玩的专属桌面 UI，提供模型设置、公屏对话、座位与任务进度、个人私密视野卡及全角色结构化行动控件（M1 不展示任何 AI `privateThought`）。

| id | 决策 | 状态 | 备选 | 后果 |
| --- | --- | --- | --- | --- |
| d.dsh-integration | DSH 集成与环境隔离方式（锁定方案 A） | accepted | 3 角色已占用 485.1 MB RSS（5 角色约 810 MB），连接与进程回收复杂度高。；强耦合宿主 ~/.dsh 配置，且编程助手形态 UI 不适配桌游。；✓ 显式使用 Node v24.22.3 与项目内隔离 dshHome 启动单个 DSH 子进程，补丁关闭全部文件/终端/Shell 工具，通过自定义插件在 agent/created 与 agent/request 按 Session 独立注入提示词、模型路由与参数；实测 3 角色 RSS 仅 208.8 MB，内存较方案 B 减少 276.3 MB（约 57%）。 | 源码直跑前需在 deepseek-harness 执行 pnpm install --frozen-lockfile 与 pnpm run build:native-system；换取环境零污染、低内存开销、安全无 Shell 工具以及按角色动态换模型的统一控制面。 |
| d.engine-vs-gm | 硬规则裁决与软叙事分离（含 GM 盲态设计） | accepted | 规则出错率不可控且存在 GM 失言剧透底牌的隐患。；✓ 引擎直接向各玩家投递私密身份并收集暗投结果；在 GAME_OVER 前仅向 GM 发送公开状态摘要，使 GM 既无法篡改规则也无法剧透底牌。 | 规则正确性与防剧透均可 100% 自动化测试证明。 |
| d.visibility-isolation | 强制视野隔离与同步暗选封闭票仓 | accepted | 大模型极易串供或隐式利用已提交票型，破坏推理公平性。；✓ 每个参与者使用独立 DSH Session；投票与任务执行阶段无论底层 AI 并发还是串行调用，引擎只投递投票前的冻结快照，票仓封闭至全员收齐后按规则统一公开。 | 即使底层串行调用恶意模型也无法窥探同轮先投票者的选择，可用金丝雀测试严格验证零泄露。 |
| d.cartridge-decoupling | 通用引擎与桌游内容包解耦 | accepted | 后续扩展大概率推倒重来。；✓ 通用引擎只处理阶段流转、视野投影、回合调度、幂等锁和降级控制，具体规则全部收口在内容包内，并在阶段 2 用第 2 款不同玩法验证抽象。 | 仅抽象对话与投票类桌游必需的最小契约，避免阶段 1 过度设计。 |
| d.model-config | 用户自定义模型与按角色路由 | accepted | 无法满足用户自定义模型及成本/延迟自主权衡的需求。；✓ 通过方案 A 自定义插件结合 llm-deepseek-api-key 与 llm-pi-ai 网关，允许用户在本地设置页配置模型方案，并可给 GM 和各 AI 座位指定不同模型。 | 不同模型遵循 JSON 格式的能力存在差异，因此引擎必须配合 E1-E9 校验、有界重试与降级中止规则兜底。 |
| d.web-ui | 本地单人轻量 Web 桌面 | accepted | 同时查看 5 人座位、历史投票记录、私密视野卡和公屏发言体验割裂。；✓ 单屏呈现公屏对话、座位与任务进度条、个人私密视野卡与全角色行动控件，刷新不丢当前局，且 M1 严格不向界面暴露 AI 私密思考。 | 聚焦单人本地开局体验，不引入账号、登录、权限和公网部署。 |

### 3.2 核心契约与全局不变量

**（1）`GameModule`（桌游内容包契约）**

- 接口原型：`GameModule { id, setup, getVisibility, getLegalActions, applyAction, checkVictory, buildPrompts }`
- 输入参数：

| 参数名称 | 输入/输出 | 类型 | 描述 |
| --- | --- | --- | --- |
| setup | 输入 | MatchConfig | 玩家座位、人类随机/指定位置与随机种子，输出初始权威状态与角色分配。 |
| getVisibility | 输入 | (State, SeatId \| 'gm') | 按角色视野矩阵生成该接收方可见的状态切片与私密信息（GM 终局前仅得公开摘要；投票期不包含未公开票仓）。 |
| applyAction | 输入 | (State, Action, IdempotencyKey) | 校验幂等性与行动合法性并返回确定性的下一状态与带可见性标签的事件列表。 |

- 返回参数：纯函数风格的状态演进结果，便于回放与确定性回归测试。
- 异常处理：遇到非法行动或重复提交必须拒绝并返回结构化错误码（如 ERR_GOOD_CANNOT_FAIL、ERR_DUPLICATE_SUBMISSION、ERR_BALLOT_SEALED），由引擎区分真人/AI 执行 E1-E9 处理。
- 约束说明：禁止内容包直接持有大模型连接或读写外部文件系统。

**（2）`VisibilityFilter`（视野过滤器与封闭票仓契约）**

- 接口原型：`projectEvents(globalEvents, recipientId, roleMatrix, phase) -> ScopedFeed`
- 输入参数：

| 参数名称 | 输入/输出 | 类型 | 描述 |
| --- | --- | --- | --- |
| globalEvents | 输入 | GameEvent[] | 引擎记录的完整权威事件流（含公开发言、私密身份、封闭票仓记录与 AI 思考）。 |
| recipientId | 输入 | SeatId \| 'gm' \| 'ui_human' | 目标接收者标识。 |

- 返回参数：仅包含该接收者当前阶段有权看到的事件序列。
- 异常处理：事件缺少可见性标签时默认按“仅引擎内部可见”拒绝透传（默认关闭原则）；未亮票前请求读取他人票仓返回 ERR_BALLOT_SEALED。
- 约束说明：任何私密思考在 M1 永不透传给 ui_human 或他人上下文；任务暗投明细永不透传给任何参与者。

**（3）`AgentTurnEnvelope`（AI 结构化回合输出契约）**

- 接口原型：`AgentTurnEnvelope { privateThought: string, publicSpeech?: string, action: ProposalAction | VoteAction | MissionAction | AssassinateAction | SpeakOnlyAction }`
- 输入参数：

| 参数名称 | 输入/输出 | 类型 | 描述 |
| --- | --- | --- | --- |
| privateThought | 输出 | string | AI 内部推理草稿，仅存入引擎审计日志供测试与 M2 复盘，严禁转发给其他玩家、GM 或 M1 玩家界面。 |
| action | 输出 | StructuredAction | 当前阶段要求的结构化决策载荷，交由引擎严格校验合法性。 |

- 返回参数：经 Schema 校验后的标准行动对象；校验失败按 vr.e3-schema 重试，超限计入 fallback 并受 vr.e9-degraded-abort 约束。
- 异常处理：缺失必填字段、类型不符或枚举越界均视为校验失败。
- 约束说明：所有公开文本经引擎按 300 字上限截断后再写入公屏事件。

**（4）`ModelRoutingConfig`（用户自定义模型配置契约）**

- 接口原型：`ModelRoutingConfig { profiles: ModelProfile[], defaultProfileId, roleOverrides?: Record<SeatOrGm, ProfileId> }`
- 输入参数：

| 参数名称 | 输入/输出 | 类型 | 描述 |
| --- | --- | --- | --- |
| profiles | 输入 | ModelProfile[] | 用户自定义的模型档案列表（provider、baseUrl、model、apiKeyRef、maxTokens、timeoutMs 等）。 |
| roleOverrides | 输入 | Record | 可选的按角色覆盖映射，允许 GM 与不同 AI 座位使用不同模型。 |

- 返回参数：由方案 A 自定义插件解析为每 Session 的模型选择与请求参数。
- 异常处理：未配置有效档案或连通性校验失败时在开局前阻断并给出明确修复提示。
- 约束说明：凭据仅通过引用或安全本地存储注入运行时，严禁序列化到对局日志、DSH JSONL 文件或前端回放数据中。

1. 引擎绝不把任何未授权事件（他人底牌、他人私密思考、任务暗投明细、未亮票选择）注入非授权接收方的上下文、公屏、M1 玩家界面或报错日志；断言采用唯一 金丝雀标记 与精确输入快照比对。（验证：`tt.spec-visibility-leak`）
2. 在 GAME_OVER 阶段之前，GM 的上下文绝不接收任何角色底牌、任务暗投明细或玩家私密思考，从输入侧杜绝 GM 剧透。（验证：`tt.spec-visibility-leak`）
3. 在 TEAM_VOTE 与 MISSION_EXECUTION 收齐全部合法提交前，任何参与者（含顺序调用中的后置 AI）看到的均为投票前冻结快照，严禁窥探他人当次选择或 fallback 结果。（验证：`tt.spec-visibility-leak`）
4. 队长索引 leaderIndex 仅在“TEAM_VOTE 否决且 rejectStreak < 5”与“MISSION_EXECUTION 完成且未终局/未进刺杀”两种时刻各递增 1（mod 5），其余阶段严禁修改。（验证：`tt.spec-avalon-rules`）
5. 阿瓦隆阶段推进、出征人数校验、蓝方禁投失败、连续 5 次组队否决、降级中止阈值与胜负判定 100% 由确定性引擎裁决，不受大模型输出篡改，且严禁替真人玩家自动做出游戏决定。（验证：`tt.spec-avalon-rules`）
6. 项目构建、测试与运行全程零读取、零修改用户宿主 ~/.dsh 目录与全局 dsh 安装，且子进程仅接收显式环境变量白名单，严禁透传宿主全量 process.env。（验证：`tt.spec-dsh-smoke`）
7. 用户配置的 API Key 等凭据绝不出现在对局日志、DSH 会话 JSONL 文件、审计文件或界面报错堆栈中。（验证：`tt.spec-model-routing`）

## 5. 风险与演进计划

### 5.1 风险与止损清单

| 优先级 | 风险 | 影响 / 失败模式 | 处理与落点 |
| --- | --- | --- | --- |
| P0 | 跨角色私密信息或未亮票仓泄露 | 任意角色（含终局前 GM 与 M1 玩家界面）在上下文、公屏或报错中看到未授权底牌、未亮票选择、暗投明细或私密思考，直接毁掉阿瓦隆推理核心。 | 通过 d.visibility-isolation、inv.gm-blind、inv.blind-ballot-box 与金丝雀测试 tt.spec-visibility-leak 强制拦截；一旦出现单次泄露立即暂停试玩与新功能开发，先修视野过滤器并补回归用例。 |
| P0 | 【已大幅缓释】DSH 多 Session 隔离与提示词定制代价 | 原担忧单进程无法按 Session 隔离提示词与模型路由。M0 实测已证明方案 A 可通过约 75 行自定义 Cordis 插件解决（f.spike-mode-a），残余风险为 5 角色长局稳定性与真实网关兼容性。 | M1 沿用方案 A 插件并保持引擎与 DSH 适配层接口隔离，在 tt.spec-e2e-5games 覆盖连续 5 局稳定性验证。 |
| P1 | 【已缓释】DSH 源码 Node 版本与原生文件锁依赖 | 源码要求 Node >= 24.22.3 且强依赖 build:native-system 生成的 system.node 原生模块。 | 已在 f.spike-native-system 验证通过：项目所有启动与测试脚本显式绑定 Node v24.22.3 与预检查 system.node，不改动宿主默认 Shell。 |
| P1 | AI 玩家发言同质化、互相附和或刷屏 | 多个 AI 缺乏立场差异或长篇大论会导致真人等待焦虑、失去博弈乐趣。 | 强制“先私密思考、再公开表态”并限制发言字数与轮次（vr.e6-length-leak）；通过 wp.1-playtest 盲测校准，优先优化人设提示与博弈上下文，不盲目换更贵模型。 |
| P1 | 真实外部模型整局延迟、费用或结构化输出不稳定 | OpenCode Go 仅完成 1 次真实单轮采样；完整 5 人对局中的响应过慢、推理输出截断、JSON 不稳定与连续重试风险尚未实测。 | 引擎按 E3/E5/E9 做有界重试与降级中止；真实网关请求头与配置热重建缺陷已由 wp.1-hotfix-real-gateway 修复，完整对局基线继续由 is.real-model-baseline 阻断试玩验收。 |
| P1 | 首期范围膨胀拖垮闭环交付 | 在 M1 尚未跑通前引入进阶角色、多人联机、道具系统或剧本编辑器，导致长期无法开玩。 | 严格执行 c.scope-mvp 边界；进阶阿瓦隆角色排入 m.2，复杂道具机制排入 m.3。 |

### 5.2 工作包与四阶段里程碑

| 工作包 | 内容 | 估算（人日） | 依赖 | 状态 |
| --- | --- | --- | --- | --- |
| wp.0-dsh-spike | DSH 隔离集成与多 Session 最小链路验证 | — | — | done |
| wp.0-avalon-spec | 冻结 5 人极简阿瓦隆规则书与异常处理表 | — | — | done |
| wp.1-engine-core | 实现通用桌游引擎与视野过滤器 | — | wp.0-dsh-spike,wp.0-avalon-spec | done |
| wp.1-model-config | 实现用户自定义模型与按角色路由配置 | — | wp.0-dsh-spike | done |
| wp.1-avalon-5p | 实现 5 人极简阿瓦隆游戏包与 AI 策略提示 | — | wp.1-engine-core,wp.1-model-config | done |
| wp.1-web-ui | 实现本地轻量 Web 桌游桌面与模型设置界面 | — | wp.1-avalon-5p | done |
| wp.1-playtest | 组织 MVP 盲测试玩与体验达标验收 | — | wp.1-web-ui | doing |
| wp.1-hotfix-real-gateway | 修复真实 OpenCode Go 网关、配置热重建与凭据输入缺陷 | — | wp.1-web-ui | done |
| wp.2-avalon-ext | 阿瓦隆进阶角色扩展与赛后复盘视图 | — | wp.1-playtest | planned |
| wp.2-second-game | 接入第 2 款不同玩法桌游验证引擎解耦 | — | wp.1-playtest | planned |
| wp.3-complex-kit | 单款进阶复杂桌游驱动的通用机制组件库 | — | wp.2-second-game | planned |

| id | 阶段 | 状态 | 交付物 | 退出条件 |
| --- | --- | --- | --- | --- |
| m.0 | M0 源码验证与规则冻结 | done | DSH 隔离运行与多 Session 最小链路验证报告（spikes/dsh-spike/REPORT.md）及通过的 tt.spec-dsh-smoke、Node v24.22.3 运行时结论、冻结版 5 人阿瓦隆规则书与 E1-E9 异常处理表。 | wp.0-dsh-spike 与 wp.0-avalon-spec 全部完成并经项目经理复核通过，tt.spec-dsh-smoke 通过，is.dsh-per-session-prompt 与 is.node-runtime-choice 关闭，未测的真实模型基线已显式转入 is.real-model-baseline。 |
| m.1 | M1 5 人极简阿瓦隆本地 MVP | doing | 通用桌游引擎、用户自定义模型配置、5 人极简阿瓦隆游戏包、本地轻量 Web 桌面、自动化规则与金丝雀防泄露测试套件、真实模型基线与盲测试玩报告。 | tt.spec-avalon-rules（定向矩阵 + 20 局回归）、tt.spec-visibility-leak（零泄露）、tt.spec-model-routing、tt.spec-e2e-5games（5 局无死锁含刷新恢复）及 tt.spec-playtest-eval 全部通过。 |
| m.2 | M2 阿瓦隆进阶扩展与引擎解耦验证 | planned | 阿瓦隆进阶角色（派西维尔/莫甘娜/莫德雷德/奥伯伦）与 6-10 人局、通用存档管理、赛后掀底牌复盘视图（开放 AI 私密思考回看）、标准内容包规范及第 2 款叙事推理桌游包。 | wp.2-avalon-ext 与 wp.2-second-game 完成，tt.spec-second-game-audit 通过。 |
| m.3 | M3 复杂机制组件库与长期平台化 | planned | 由 1 款选定进阶桌游驱动沉淀的通用组件库（数值资源、卡牌道具、分组私聊、桌面面板）、该进阶桌游可玩包及新游戏包脚手架。 | wp.3-complex-kit 验收通过，至少 1 款含道具与数值机制的进阶桌游跑通闭环。 |

**工作包 7/11 done（64%）** · 里程碑 1/4 done（doing 1 / planned 2 / blocked 0）

| 里程碑 | 状态 | 工作包 | done | doing | planned | blocked |
| --- | --- | --- | --- | --- | --- | --- |
| m.0 M0 源码验证与规则冻结 | done | 2 | 2 | 0 | 0 | 0 |
| m.1 M1 5 人极简阿瓦隆本地 MVP | doing | 6 | 5 | 1 | 0 | 0 |
| m.2 M2 阿瓦隆进阶扩展与引擎解耦验证 | planned | 2 | 0 | 0 | 2 | 0 |
| m.3 M3 复杂机制组件库与长期平台化 | planned | 1 | 0 | 0 | 1 | 0 |
| 合计 | — | 11 | 7 | 1 | 3 | 0 |

## 6. 未决问题

| # | 问题 | 现状 | 下一步 |
| --- | --- | --- | --- |
| 1 | 【已关闭】DSH 单进程内多 Session 差异化系统提示词注入方式 | 已在 wp.0-dsh-spike 实测验证并关闭：采用方案 A（单 DSH 子进程 + 自定义 Cordis 插件 avalon-session-isolation 监听 agent/created 与 agent/request），单进程内存 208.8 MB 对比多进程 485.1 MB 节省约 57%，并跑通 tt.spec-dsh-smoke（见 f.spike-mode-a）。 | 已关闭，M1 的 packages/agent-runtime 直接复用该插件架构。 |
| 2 | 【已关闭】独立运行时的 Node 版本与包管理选型 | 已在 wp.0-dsh-spike 实测验证并关闭：项目脚本显式绑定 /home/oyx/.nvm/versions/node/v24.22.3/bin 与 corepack pnpm 11.28.5，且在 deepseek-harness 内完成 pnpm install --frozen-lockfile 与 pnpm run build:native-system，零改动宿主默认环境（见 f.spike-native-system）。 | 已关闭，所有 M1 构建与测试脚本沿用该显式环境入口。 |
| 3 | 【已关闭】5 人极简阿瓦隆首期角色配置 | 已按用户确认关闭：M1 冻结为 5 人极简配置（梅林 + 2 忠臣 vs 刺客 + 1 爪牙），详见 c.avalon-5p-rules；派西维尔与莫甘娜留至 M2（wp.2-avalon-ext）。 | 已关闭，随 wp.0-avalon-spec 接受项目经理 M0 终审。 |
| 4 | 真实外部模型完整对局基线与盲测试玩未完成 | OpenCode Go + deepseek-v4.1-flash 已由开发组长完成 1 次真实单轮采样并返回合法 JSON；完整对局延迟、Token 成本、JSON 首次合规率、技术恢复与真人体验仍未验证，单次采样不得外推为整局结论。 | 沿用本地已保存的受保护配置，按 tests/playtest/m1-avalon-rubric.md 第 4 节完成全部试玩路由的完整对局基线，再执行 5 名非开发试玩者 × 2 局；两项完成前 wp.1-playtest 与 m.1 不得关闭。 |

## A. 附录：模型信息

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
