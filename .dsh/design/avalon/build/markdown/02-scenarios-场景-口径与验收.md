### 2. 场景、口径与验收

#### 2.1 阿瓦隆首期规则与运行约束

**5 人极简阿瓦隆核心规则口径**

5 人局配置为 3 蓝方（梅林 + 2 忠臣）对 2 红方（刺客 + 1 爪牙）。视野规则：梅林开局可见所有红方身份，红方成员互相可见，忠臣无额外视野。5 轮任务所需出征人数固定为 `[2, 3, 2, 3, 3]`，任意一轮出现 1 票及以上任务失败即判定该轮失败。每轮由当前队长提议出征名单，全员顺序发言后公开投票；若同一轮连续 5 次组队被否决，红方直接获胜。任务阶段仅出征队员私密提交结果（蓝方强制只能投成功，红方可选成功或失败），引擎洗牌后仅公布成功与失败票数。率先赢得 3 次任务的阵营领先：红方先赢 3 次直接获胜；蓝方先赢 3 次进入刺杀阶段，刺客公开指认 1 名玩家，指中梅林则红方反胜，否则蓝方获胜。

**自定义模型配置口径**

用户可自由配置至少 1 套模型档案（提供方、Base URL、模型名、API Key、可选最大输出长度），并支持设置全局默认模型或按角色（GM 与各 AI 座位）覆盖；密钥仅保存在本地受保护配置或环境变量中，严禁写入对局事件日志、复盘文件或前端报错。

基于已拉取的 DSH 源码，项目已确认其 SDK 支持独立目录隔离（`README.zh.md:41-85`）、极简配置树裁剪（`cordis.patch.yml:5-179`）以及多提供方模型路由（`README.zh.md:27-38`），同时识别出源码 Node 版本要求与本机默认版本的差异（`package.json:7-10`）。

| 场景 | 原因 |
| --- | --- |
| 多人在线联机 | 首期只验证单人对抗/协作多 AI 的体验闭环，暂不引入联机同步与房间鉴权。 |
| AI 直接调用宿主机 Shell 或读写本地代码 | 桌游场景必须裁剪 sdk-minimal 中的终端和文件工具，消除安全与提示词干扰风险。 |
| 使用宿主 ~/.dsh 配置运行游戏 | 严格遵守隔离口径 c.dsh-isolation，避免污染或受限于用户个人 dsh 环境。 |

| id | 假设（若不成立需回看设计） |
| --- | --- |
| a.dsh-multi-session | 同一 DSH 隔离进程或轻量进程池可稳定承载 1 GM + 4 AI 共 5 个并发/串行独立 Session，且能为每个 Session 注入独立的角色系统提示词。若不成立，需在 wp.0-dsh-spike 调整 d.dsh-integration 为多进程隔离或薄调用层。 |
| a.dsh-node-runtime | 开发与运行环境能够提供 DSH 源码要求的 Node 版本（^24.22.3 或 >=26.13.1）或改用 DSH Python SDK 独立运行时。若不成立，将阻塞 wp.0-dsh-spike，需在 is.node-runtime-choice 中切换运行载体。 |
| a.dsh-custom-model | DSH 内置的 llm-deepseek-api-key 与 llm-pi-ai 适配器足以覆盖用户常见的自定义模型与 OpenAI 兼容网关配置。若部分用户网关协议不兼容，需补自定义适配器插件。 |

#### 2.2 验收要求与追溯覆盖

| id | 类别 | 指标 | 口径 / 目标 | 验证 |
| --- | --- | --- | --- | --- |
| r.dsh-isolation | IR 契约 | 在清空或隔离宿主 ~/.dsh 环境下可正常启动并完成对局，零读写宿主 ~/.dsh 文件 | 项目独立管理 DSH 运行时与隔离 dshHome，不依赖用户本机已安装的 dsh 环境。 | tests/spec/dsh-isolation-smoke.test.ts |
| r.avalon-rules | 正确性 | 自动化连续模拟 20 局 5 人阿瓦隆，阶段流转、出征人数、计票、连续 5 次否决、刺杀梅林与胜负判定错误数为 0 | 确定性引擎完整且准确地执行 5 人极简阿瓦隆规则及平票、超时、非法输出等异常处理。 | tests/spec/avalon-5p-rules.test.ts、tests/e2e/avalon-local-5games.test.ts |
| r.visibility-isolation | 正确性 | 跨角色视野审计测试 100% 通过，任何私密身份、暗投明细与 AI 私密思考在非授权上下文、公屏和错误日志中泄露次数为 0 | 每个参与者仅能接收其角色视野允许看到的信息，严禁通过共享上下文或日志发生信息泄露。 | tests/spec/visibility-isolation.test.ts |
| r.model-config | IR 契约 | 用户可在配置中切换至少 2 种不同模型档案（含按角色指定不同模型）并成功跑完一局，日志中凭据扫描命中数为 0 | 用户可自定义所使用的模型提供方、模型名与凭据，并可为 GM 与不同 AI 玩家指定不同模型。 | tests/spec/model-routing.test.ts |
| r.local-web-play | 收益 | 真人玩家可在本地浏览器独立完成整局 5 人阿瓦隆，中途刷新页面后当前局状态 100% 恢复不丢失 | 提供本地单人轻量 Web 桌游界面，清晰展示公屏对话、座位状态、个人私密视野与当前操作。 | tests/e2e/avalon-local-5games.test.ts |
| r.observability | IR 契约 | 每局对局均生成结构化审计记录，100% 包含状态变迁、各 Agent 实际输入视野、公开输出、单步耗时与 Token 用量 | 对局全过程可观测、可追溯，不只保存公屏聊天文本，用于规则回归、防泄露审计和成本分析。 | tests/spec/avalon-5p-rules.test.ts、tests/spec/visibility-isolation.test.ts |
| r.playability | 收益 | 至少 5 名非开发试玩者各玩 2 局，完整对局率 >= 80%，多数玩家可指出至少 2 名 AI 行为差异且无明显集体跟风投票 | 单人带 4 名 AI 玩家游玩 5 人阿瓦隆具备真实推理互动感、差异化发言风格与可接受的等待节奏。 | tests/playtest/m1-avalon-rubric.md |
| r.cartridge-extensibility | IR 契约 | 阶段 2 接入第 2 款非投票主导的叙事推理桌游时，通用引擎核心状态机零破坏性重写 | 通用桌游引擎与具体游戏规则解耦，支持通过新增桌游内容包扩展到更多复杂桌游。 | tests/spec/second-game-decoupling.test.ts |

| 要求 | 优先级 | 类别 | 验证用例 | 用例状态 |
| --- | --- | --- | --- | --- |
| r.dsh-isolation | P0 | contract | tt.spec-dsh-smoke | planned |
| r.avalon-rules | P0 | correctness | tt.spec-avalon-rules, tt.spec-e2e-5games | planned |
| r.visibility-isolation | P0 | correctness | tt.spec-visibility-leak | planned |
| r.model-config | P0 | contract | tt.spec-model-routing | planned |
| r.local-web-play | P1 | benefit | tt.spec-e2e-5games | planned |
| r.observability | P1 | contract | tt.spec-avalon-rules, tt.spec-visibility-leak | planned |
| r.playability | P1 | benefit | tt.spec-playtest-eval | planned |
| r.cartridge-extensibility | P2 | contract | tt.spec-second-game-audit | planned |
