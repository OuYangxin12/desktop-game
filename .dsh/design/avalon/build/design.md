<!-- GENERATED FILE - DO NOT EDIT.
     Source of truth: .dsh/design/avalon/design.xml
     Regenerate: python3 /home/oyx/.agents/skills/meta-doc-driven-dev/scripts/render.py .dsh/design/avalon/design.xml .dsh/design/avalon/build
     Verify:     python3 /home/oyx/.agents/skills/meta-doc-driven-dev/scripts/render.py --check .dsh/design/avalon/design.xml -->

# Agent 原生桌游平台与阿瓦隆设计方案

> 基于 DeepSeek Harness 隔离运行时构建单人多 Agent 对话桌游引擎，首期交付 5 人极简阿瓦隆并支持用户自定义模型

> 版本 1.0 · 状态 draft · 更新 2026-11-30 · 单一事实来源 `design.xml`

> 本文档是**总体设计方案**视图，从 `.dsh/design/avalon/design.xml` 按 `view="design"` 挑选生成；章节号与主文档一致，未包含的视图有：演进与研发计划、验收与测试方案。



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

## 2. 场景、冻结规则书与验收

### 2.1 5 人极简阿瓦隆冻结规则书（wp.0-avalon-spec）

**5 人极简阿瓦隆冻结规则口径**

5 个座位编号为 `seat-1` 至 `seat-5`（顺时针顺序），开局按可复现种子 `seed` 随机分配真人座位（真人可能成为任意一种角色）与 5 个角色：3 蓝方（`merlin` 梅林 1 人 + `loyal_servant` 忠臣 2 人）对 2 红方（`assassin` 刺客 1 人 + `minion` 爪牙 1 人）。首轮初始队长固定为 `seat-1`（`leaderIndex = 0`），`seed` 仅负责真人座位、角色分配及 E1 规定的合法目标兜底选择。

队长轮换直接断言规则：`leaderIndex` 仅在两种情况下且每次仅递增 1（`(leaderIndex + 1) % 5`）：（1）`TEAM_VOTE` 否决且 `rejectStreak < 5` 时；（2）`MISSION_EXECUTION` 完成且未触发 `ASSASSINATION` 或 `GAME_OVER` 时。其余任何阶段切换均不得改变 `leaderIndex`。

5 轮任务所需出征人数固定为 `[2, 3, 2, 3, 3]`，任意一轮出现 1 票及以上任务失败即判该轮任务失败。每轮流程为：队长提议队伍（`TEAM_PROPOSAL`）→ 顺序公开发言（`DISCUSSION`，由当前队长先陈述理由，再顺时针由其余 4 人各发言 1 轮，单次发言软上限 180 字、硬截断 300 字）→ 同步暗选公开亮票的组队投票（`TEAM_VOTE`，同意票严格 `>= 3` 通过，否则否决且 `rejectStreak += 1`；同一轮连续 5 次否决红方直胜）→ 仅出征队员参与的同步暗投任务执行（`MISSION_EXECUTION`，蓝方强制只能投成功，红方可选成功或失败，引擎洗牌后仅公布成功与失败总数）。

胜负与终局边界：红方先赢 3 次任务直接进入 `GAME_OVER` 判红方胜（不进入刺杀）；蓝方先赢 3 次任务进入刺杀阶段（`ASSASSINATION`），爪牙先公开给出 1 次简短建议，再由刺客公开指认 1 名合法蓝方座位，指中梅林则红方反胜，否则蓝方胜。进入 `GAME_OVER` 后，引擎仅向 GM（用于终局播报）和本地前端终局页公开 5 人底牌与每轮任务汇总，不再向其他 AI Session 广播底牌，且 M1 严禁向玩家界面暴露任何 AI 的 `privateThought`。

**同步暗选封闭票仓口径**

在 `TEAM_VOTE` 与 `MISSION_EXECUTION` 阶段，所有应投参与者提交完成前，票仓处于封闭状态：任何参与者（真人、AI、GM）均不得读取或被注入其他参与者当次的已提交选择、fallback 结果或 `privateThought`。无论底层 AI 并发还是串行执行，引擎必须向所有同轮参与者传入同一份投票前冻结快照，并拒绝重复提交与提前读仓请求。收齐后，`TEAM_VOTE` 一次性公开全部 5 人票型；`MISSION_EXECUTION` 洗牌后仅公开成功票数与失败票数，永不公开单个队员投票明细。

**自定义模型配置口径**

用户可自由配置至少 1 套模型档案（提供方、Base URL、模型名、API Key、可选最大输出长度与超时），并支持设置全局默认模型或按角色（GM 与各 AI 座位）覆盖；密钥仅保存在本地受保护配置或环境变量中，严禁写入对局事件日志、DSH 会话 JSONL 文件、复盘文件或前端报错。

下表冻结 5 人阿瓦隆的全部 9 个确定性状态（7 个正常阶段 + 1 个可恢复技术中断态 + 1 个不可逆技术中止终态）及转换规则：

| 阶段 | 合法执行方 | 输入行动与校验 | 下一阶段转换条件 |
| --- | --- | --- | --- |
| `SETUP` | 引擎自动 + GM 开场 | 按 `seed` 分配真人座位与 5 角色并下发私密视野卡；GM 仅获公开开场指令 | 进入 `TEAM_PROPOSAL`（`questRound=1, rejectStreak=0, leaderIndex=0` 即 `seat-1`） |
| `TEAM_PROPOSAL` | 当前队长 `seat[leaderIndex]`（真人或 AI） | 提交无重复合法座位 `proposedTeam`，长度等于 `[2,3,2,3,3][questRound-1]` | 合法进入 `DISCUSSION`；非法按 E1 区分真人/AI 处理 |
| `DISCUSSION` | 队长先发言，其余 4 人顺时针各 1 轮 | AI 提交 `{ privateThought, publicSpeech }`，真人提交公开发言；均硬截断 300 字 | 5 人发言完毕进入 `TEAM_VOTE`（不改 `leaderIndex`） |
| `TEAM_VOTE` | 全部 5 名玩家同步暗选 | 封闭票仓收齐 5 份 `approve \| reject` 后一次性公开 5 人票型 | `approve >= 3` 进入 `MISSION_EXECUTION`（不改 `leaderIndex`）；否则 `rejectStreak += 1`，达 5 判红方胜入 `GAME_OVER`，未满 5 则 `leaderIndex = (leaderIndex+1)%5` 回 `TEAM_PROPOSAL` |
| `MISSION_EXECUTION` | 仅 `proposedTeam` 出征队员 | 封闭票仓收齐暗投 `success \| fail`（蓝方禁投 `fail`，按 E2 区分真人/AI 处理）；洗牌后只公开成功与失败总数 | `failCount >= 1` 记红方胜 1 轮，否则记蓝方胜 1 轮；红方满 3 胜入 `GAME_OVER`；蓝方满 3 胜入 `ASSASSINATION`；否则 `questRound += 1`、`rejectStreak=0`、`leaderIndex = (leaderIndex+1)%5` 回 `TEAM_PROPOSAL` |
| `ASSASSINATION` | 爪牙公开建议 1 次 → 刺客公开指认（真人或 AI） | 爪牙简短表态后，刺客提交 1 名合法蓝方座位 `targetSeat`（非法按 E7 处理） | 命中梅林判红方反胜，否则判蓝方胜，进入 `GAME_OVER` |
| `GAME_OVER` | 引擎解锁底牌 + GM 终局播报 | 仅向 GM 与本地前端终局页公开 5 人底牌与每轮任务汇总，不向其他 AI 广播，M1 不向前端暴露 `privateThought` | 正常不可逆终态，保留服务端完整审计日志 |
| `PAUSED_TECH_ERROR` | 引擎触发（E9），等待真人抉择 | 记录触发前的权威快照 `lastCommittedSeq`、被中断阶段 `suspendedPhase` 与 `stepSeq`；保留历史计数 `auditFallbackTotal` | 真人选“重试失败回合”且 `techResumeCount < 3`：`techResumeCount += 1`、重置触发窗口计数 `windowFallbackCount = 0`，从 `lastCommittedSeq` 恢复至 `suspendedPhase` 重跑该失败步骤；若 `techResumeCount >= 3` 仍触发 E9 或真人选“结束并重开”，转入不可逆终态 `ABORTED_TECH_ERROR` |
| `ABORTED_TECH_ERROR` | 引擎终结（用户放弃或超 3 次手动恢复上限） | 写入 `outcome = 'aborted_technical'`，不计入蓝/红阵营胜负，亦不计入有效对局胜率 | 不可逆技术中止终态，释放本局会话，仅允许新建对局 |

角色开局视野、权限与真人全角色交互矩阵冻结如下：

| 角色/实体 | 阵营 | 开局私密视野 | 任务阶段可选牌 | 真人扮演时的专属交互 | 终局前可见他人私密思考 |
| --- | --- | --- | --- | --- | --- |
| `merlin`（梅林） | 蓝方 | 红方全部座位列表（不区分刺客与爪牙） | 仅 `success`（前端禁选失败） | 当队长选出征名单、公开发言、组队投票、出征仅可点任务成功 | 否 |
| `loyal_servant`（忠臣 ×2） | 蓝方 | 仅自身身份 | 仅 `success`（前端禁选失败） | 当队长选出征名单、公开发言、组队投票、出征仅可点任务成功 | 否 |
| `assassin`（刺客） | 红方 | 红方队友座位（`minion`） | `success` 或 `fail` | 常规行动外，进入 `ASSASSINATION` 后阅读爪牙建议并从合法蓝方列表中点选刺杀目标 | 否 |
| `minion`（爪牙） | 红方 | 红方队友座位（`assassin`） | `success` 或 `fail` | 常规行动外，进入 `ASSASSINATION` 后可提交 1 次公开刺杀建议供刺客参考 | 否 |
| `gm`（主持人） | 中立 | 无（盲态，仅看公开事件与阶段摘要） | 不参与 | 由 AI 担任，不分配给真人 | 否 |

异常处理与降级规则（E1 至 E9）严格区分“真人拒收重输”与“AI 有界重试 + 降级中止”：

| 检查 | 规则 |
| --- | --- |
| E1 队长提议队伍人数错误、含重复座位或越界座位 ID | 真人队长：前端控件限制合法人数与唯一性，服务端二次校验拒绝并返回提示，允许真人修改重交，严禁代做决定。AI 队长：带错误码重试最多 2 次；仍失败按 hash(seed, stepSeq) 确定性选取合法出征组合，计入 fallback 计数并检查 E9。 |
| E2 蓝方玩家（梅林或忠臣）尝试提交任务失败牌 | 真人蓝方：前端禁用失败按钮，服务端收到非法 fail 直接拒绝（ERR_GOOD_CANNOT_FAIL）要求重新提交，严禁静默代改。AI 蓝方：拒绝并重试最多 1 次；仍违规强制落盘 success、记录违规告警、计入 fallback 计数并检查 E9。 |
| E3 AI 输出非合法 JSON、缺少必填字段或枚举越界（仅 AI） | 返回结构校验错误并重试最多 2 次；仍失败执行阶段安全兜底（发言兜底“本轮我先保留意见，继续观察”，组队投票兜底 reject，任务投票安全兜底 success），计入 fallback 计数并检查 E9。 |
| E4 组队投票边界与弃权处理 | 真人玩家界面必须显式选择同意或反对，不提供弃权也不自动代投；5 人局严格按 approve >= 3 通过、<= 2 否决，天然无平票。仅 AI 超时或格式兜底时计为 reject 并计入 fallback 计数。 |
| E5 单次 AI 模型调用超时（默认 45s，可配）或网络/限流报错 | 退避重试最多 2 次；仍失败按当前阶段走 E3 兜底（若在 ASSASSINATION 阶段则直接触发 E9），记录 agent_timeout_fallback 事件并计入 fallback 计数。 |
| E6 发言超长与 GM 剧透风险 | 真人与 AI 公开发言统一由引擎按 300 字硬截断（前端给真人展示字数提示）；GM 在 GAME_OVER 前严格保持盲态（inv.gm-blind）。 |
| E7 刺客指认红方自己、队友或不存在座位 | 真人刺客：前端仅列出合法蓝方目标，服务端拒绝非法目标并允许真人重新选择，严禁代为刺杀。AI 刺客：拒绝并重试最多 2 次；仍失败严禁系统替刺客选固定座位决定胜负，直接触发 E9 降级中止。 |
| E8 真人等待期或 AI 运行期刷新页面、断线重连与重复提交 | 每次权威事件追加即落盘本地存储；服务端按 (matchId, phase, stepSeq, seatId) 维护提交幂等锁与在途回合锁。无论刷新发生在真人等待操作期还是 AI 思考期，重连均精确还原实时状态，重复提交返回幂等拒绝码（ERR_DUPLICATE_SUBMISSION），绝不重复投票或重复推进阶段。 |
| E9 降级对局中断与恢复规则（防止技术故障替玩家决定胜负） | 满足以下任一条件立即暂停推进并进入可恢复态 PAUSED_TECH_ERROR（不提交本次失败步骤，保留触发前最后已提交权威快照 lastCommittedSeq、suspendedPhase 与 stepSeq）：（1）单 AI 座位在当前恢复窗口内 fallback >= 2；（2）全桌 AI 在当前恢复窗口内累计 fallback >= 3；（3）ASSASSINATION 决胜阶段 AI 重试耗尽。历史总计数 auditFallbackTotal 始终保留用于审计；若真人选择“重试失败回合”且本局手动恢复次数 techResumeCount < 3，则 techResumeCount += 1、重置当前窗口计数 windowFallbackCount = 0，从 lastCommittedSeq 回到 suspendedPhase 重跑失败步骤；若已达 3 次恢复上限仍触发 E9 或真人选择“结束并重开”，转入不可逆终态 ABORTED_TECH_ERROR（outcome='aborted_technical'，不计蓝/红胜负）。 |

M0 源码与隔离验证已证实：SDK 支持目录与进程隔离（`README.zh.md:41-85`）、`sdk-minimal` 可裁剪全部编程工具（`cordis.patch.yml:5-179`、`REPORT.md:24-34`）、单进程 Cordis 插件方案 A 在内存与多协议模型路由上全面优于多进程方案 B（`avalon-session-plugin.ts:34-75`），且需使用 Node v24.22.3 并编译原生文件锁 `system.node`（`package.json:7-10`、`REPORT.md:8-41`）。

| 场景 | 原因 |
| --- | --- |
| 多人在线联机 | 首期只验证单人对抗/协作多 AI 的体验闭环，暂不引入联机同步与房间鉴权。 |
| AI 直接调用宿主机 Shell 或读写本地代码 | 已通过裁剪补丁（f.spike-tool-strip）禁用全部文件与终端工具，消除安全与提示词干扰风险。 |
| 使用宿主 ~/.dsh 配置运行游戏 | 严格遵守隔离口径 c.dsh-isolation，已由 tt.spec-dsh-smoke 实测验证宿主零改动。 |
| 过滤角色在公屏上的自报身份或撒谎声称 | 梅林与红方合法掌握部分秘密，主动表水、暗示或撒谎属于阿瓦隆核心玩法；引擎只保证不越权注入未授权事件。 |

| id | 假设（若不成立需回看设计） |
| --- | --- |
| a.dsh-multi-session | 【已在离线 Mock 验证】单 DSH 子进程通过自定义 Cordis 插件在 agent/created 钩子内按 Session 注入系统提示词与模型选择，可稳定隔离多角色上下文并较 3 进程方案节省 57% 内存（见 f.spike-mode-a）。若 5 角色并发压测出现异常，再评估按需拆池。 |
| a.dsh-node-runtime | 【已验证】项目显式调用 /home/oyx/.nvm/versions/node/v24.22.3/bin 与 corepack pnpm 11.28.5 并执行 build:native-system 后，可完全脱离宿主默认 Shell 与 ~/.dsh 独立运行（见 f.spike-native-system）。 |
| a.dsh-custom-model | 【离线双协议与 OpenCode 单次真实调用已验证】DSH 的 llm-deepseek-api-key 与 llm-pi-ai 已完成同进程多网关路由验证；OpenCode Go + deepseek-v4.1-flash 已完成 1 次真实单轮调用。其他真实网关兼容性、完整对局稳定率与延迟仍由 is.real-model-baseline 跟踪，不能由单次采样外推。 |

### 2.2 验收要求与追溯覆盖

| id | 类别 | 指标 | 口径 / 目标 | 验证 |
| --- | --- | --- | --- | --- |
| r.dsh-isolation | IR 契约 | 通过系统级文件访问审计或隔离沙箱验证（且测试代码自身不读取真实宿主 ~/.dsh），DSH 子进程与测试对真实宿主 ~/.dsh 零读取、零修改，子进程环境变量严格使用显式白名单不透传宿主全量 process.env，上游源码仓库零污染 | 项目独立管理 DSH 运行时与隔离 dshHome，全程零读取、零修改、零依赖用户本机已安装的 dsh 环境与宿主凭据环境变量。 | tests/spec/dsh-isolation-smoke.test.ts |
| r.avalon-rules | 正确性 | 定向用例矩阵 100% 通过且随机模拟至少 20 局 5 人阿瓦隆，阶段流转、队长轮换、出征人数、计票、第 4/5 次否决边界、刺杀梅林与 E1-E9 异常处理错误数为 0 | 确定性引擎完整且准确地执行 5 人极简阿瓦隆规则、真人全角色交互及 E1-E9 异常与降级中止规则。 | tests/spec/avalon-5p-rules.test.ts、tests/e2e/avalon-local-5games.test.ts |
| r.visibility-isolation | 正确性 | 基于唯一金丝雀标记与精确输入快照的跨角色视野审计测试 100% 通过，任何未授权底牌、私密思考、未亮票选择与暗投明细在非授权上下文、终局前 GM 上下文、公屏、M1 玩家界面和错误日志中透传次数为 0 | 引擎强制隔离角色视野与封闭票仓，绝不把未授权事件注入任何接收方上下文或界面（角色基于合法信息的自报或撒谎属于玩法本身，不承诺内容审查过滤）。 | tests/spec/visibility-isolation.test.ts |
| r.model-config | IR 契约 | 用户可在配置中切换至少 2 种不同模型档案（含按角色指定不同模型与不同协议网关）并成功跑完一局，对局与 JSONL 日志中凭据扫描命中数为 0 | 用户可自定义所使用的模型提供方、模型名与凭据，并可为 GM 与不同 AI 玩家指定不同模型。 | tests/spec/model-routing.test.ts |
| r.local-web-play | 收益 | 真人玩家在 5 种角色下均可在本地浏览器独立完成整局 5 人阿瓦隆，等待人工操作或 AI 运行中刷新页面均 100% 恢复且不重复投票或重复推进阶段 | 提供本地单人轻量 Web 桌游界面，清晰展示公屏对话、座位状态、个人私密视野与全角色操作控件。 | tests/e2e/avalon-local-5games.test.ts |
| r.observability | IR 契约 | 每局对局均生成结构化审计记录，100% 包含状态变迁、各 Agent 实际输入视野、公开输出、fallback 计数、单步耗时与 Token 用量 | 对局全过程可观测、可追溯，不只保存公屏聊天文本，用于规则回归、防泄露审计和成本分析。 | tests/spec/avalon-5p-rules.test.ts、tests/spec/visibility-isolation.test.ts |
| r.playability | 收益 | 至少 5 名非开发试玩者各玩 2 局共 10 局，正常进入 GAME_OVER 并产生阵营胜负的有效完成局至少 8 局（>= 80%）；ABORTED_TECH_ERROR 不计有效完成但保留在全部已开局分母，至少 3 名试玩者可举例指出至少 2 名 AI 行为差异且无局存在明显集体跟风投票 | 单人带 4 名 AI 玩家游玩 5 人阿瓦隆具备真实推理互动感、差异化发言风格与可接受的等待节奏。 | tests/playtest/m1-avalon-rubric.md |
| r.cartridge-extensibility | IR 契约 | 阶段 2 接入第 2 款非投票主导的叙事推理桌游时，通用引擎核心状态机零破坏性重写 | 通用桌游引擎与具体游戏规则解耦，支持通过新增桌游内容包扩展到更多复杂桌游。 | tests/spec/second-game-decoupling.test.ts |

| 要求 | 优先级 | 类别 | 验证用例 | 用例状态 |
| --- | --- | --- | --- | --- |
| r.dsh-isolation | P0 | contract | tt.spec-dsh-smoke | exists |
| r.avalon-rules | P0 | correctness | tt.spec-avalon-rules, tt.spec-e2e-5games | exists |
| r.visibility-isolation | P0 | correctness | tt.spec-visibility-leak | exists |
| r.model-config | P0 | contract | tt.spec-model-routing | exists |
| r.local-web-play | P1 | benefit | tt.spec-e2e-5games | exists |
| r.observability | P1 | contract | tt.spec-avalon-rules, tt.spec-visibility-leak | exists |
| r.playability | P1 | benefit | tt.spec-playtest-eval | exists |
| r.cartridge-extensibility | P2 | contract | tt.spec-second-game-audit | planned |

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

## 4. 验收与测试设计

### 4.1 规格与回归用例

| id | 用例 | 阶段 | 覆盖点 |
| --- | --- | --- | --- |
| tt.spec-dsh-smoke | `tests/spec/dsh-isolation-smoke.test.ts` | M0 | 
            已通过（1/1 pass，strace -f -e trace=file 审计 52776 行文件调用对真实宿主 ~/.dsh 零命中、子进程显式最小 env 白名单零透传 process.env、JSONL 凭据零命中、上游源码零修改）：验证 r.dsh-isolation 与 inv.no-host-dsh，在独立 dshHome、临时隔离 HOME 与 Node v24.22.3 下启动裁剪版 DSH 单进程插件，驱动 1 盲态 GM + 2 AI 收到不同视野并通过多协议模型网关发言。
           |
| tt.spec-avalon-rules | `tests/spec/avalon-5p-rules.test.ts` | M1 | 
            已通过（5/5 pass，含 5 种真人角色全流程、5 轮人数 [2,3,2,3,3]、第 4/5 次否决边界、蓝/红 3 胜刺杀分支、inv.leader-rotation 逐帧断言、E1-E9 全分支、PAUSED_TECH_ERROR 3 次恢复转 ABORTED_TECH_ERROR、20 局随机种子零错误回归及真实规则包零泄露与可观测审计）：验证 r.avalon-rules、r.observability、inv.leader-rotation 与 inv.deterministic-adjudication。
           |
| tt.spec-visibility-leak | `tests/spec/visibility-isolation.test.ts` | M1 | 
            已通过（1/1 pass，已补充 GAME_OVER 前 getUiHumanView 他席角色零泄露断言，并在 tt.spec-avalon-rules 与 tt.spec-e2e-5games 对真实 5 人阿瓦隆包完成端到端回归）：验证 r.visibility-isolation、inv.zero-leak、inv.gm-blind 与 inv.blind-ballot-box（阻断性用例）。
           |
| tt.spec-model-routing | `tests/spec/model-routing.test.ts` | M1 | 
            已通过（8/8 pass，并随全仓 43/43 回归通过；历史 strace 209,755 行审计对宿主 ~/.dsh 与 ~/.agents 零命中，日志与 DSH JSONL 凭据扫描 0 命中）：验证 r.model-config 与 inv.no-secret-log，覆盖 3 档案双协议路由、按角色覆盖、非法配置阻断、AgentTurnDriver 衔接、Base URL 规范化、上游错误透传、OpenCode 会话请求头与自定义 headers。
           |
| tt.spec-e2e-5games | `tests/e2e/avalon-local-5games.test.ts` | M1 | 
            已通过（1/1 pass，12.3s；strace 317,853 行对宿主 ~/.dsh 与 ~/.agents 零命中）：通过真实 HTTP/SSE、EngineAvalonController 与单进程 DshAgentRuntime（双协议 Mock 网关）连续跑通 5 局（覆盖全部 5 种真人角色、等待期与 AI 运行期刷新、服务重启持久化恢复、重复提交幂等），断言无死锁、无角色错乱、零 privateThought 泄露、零终局前底牌泄露、零密钥泄露。
           |
| tt.spec-playtest-eval | `tests/playtest/m1-avalon-rubric.md` | M1 | 
            规格已创建但尚未执行、未通过：真实模型基线覆盖全部试玩路由后，至少 5 名非开发试玩者各完成 2 局共 10 局；有效完成局至少 8/10（ABORTED_TECH_ERROR 保留分母），分别统计真人与 AI 有效投票率、真实单步等待、Token、重试与 fallback；至少 3/5 试玩者能举例辨识至少 2 名 AI，且无局存在明显集体跟风，私密信息与凭据泄露均为 0。
           |
| tt.spec-second-game-audit | `tests/spec/second-game-decoupling.test.ts` | M2 | 
            验证 r.cartridge-extensibility：接入第 2 款轻量叙事推理桌游并审计 packages/engine 改动，验证核心状态机无需结构性重写。
           |

| 用例 | 文件 | 阶段 | 类别 | 状态 | 里程碑 |
| --- | --- | --- | --- | --- | --- |
| tt.spec-dsh-smoke | tests/spec/dsh-isolation-smoke.test.ts | M0 | spec | exists | m.0 |
| tt.spec-avalon-rules | tests/spec/avalon-5p-rules.test.ts | M1 | spec | exists | m.1 |
| tt.spec-visibility-leak | tests/spec/visibility-isolation.test.ts | M1 | spec | exists | m.1 |
| tt.spec-model-routing | tests/spec/model-routing.test.ts | M1 | spec | exists | m.1 |
| tt.spec-e2e-5games | tests/e2e/avalon-local-5games.test.ts | M1 | e2e | exists | m.1 |
| tt.spec-playtest-eval | tests/playtest/m1-avalon-rubric.md | M1 | manual | exists | m.1 |
| tt.spec-second-game-audit | tests/spec/second-game-decoupling.test.ts | M2 | spec | planned | m.2 |

### 4.2 持续回归与可观测要求

每次修改通用引擎或阿瓦隆规则包，都必须自动执行规则回归测试（`tt.spec-avalon-rules`）与零泄露测试（`tt.spec-visibility-leak`）。每局真实模型对局自动汇总模型调用次数、输入/输出 Token 数、单回合等待耗时、fallback 次数与重试次数，为玩家选型模型和团队调优节奏提供客观数据。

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
