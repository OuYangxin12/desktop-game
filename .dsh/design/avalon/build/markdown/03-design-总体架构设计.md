### 3. 总体架构设计

#### 3.1 四层解耦架构与核心决策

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

#### 3.2 核心契约与全局不变量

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
