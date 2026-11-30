### 5. 风险与演进计划

#### 5.1 风险与止损清单

| 优先级 | 风险 | 影响 / 失败模式 | 处理与落点 |
| --- | --- | --- | --- |
| P0 | 跨角色私密信息或未亮票仓泄露 | 任意角色（含终局前 GM 与 M1 玩家界面）在上下文、公屏或报错中看到未授权底牌、未亮票选择、暗投明细或私密思考，直接毁掉阿瓦隆推理核心。 | 通过 d.visibility-isolation、inv.gm-blind、inv.blind-ballot-box 与金丝雀测试 tt.spec-visibility-leak 强制拦截；一旦出现单次泄露立即暂停试玩与新功能开发，先修视野过滤器并补回归用例。 |
| P0 | 【已大幅缓释】DSH 多 Session 隔离与提示词定制代价 | 原担忧单进程无法按 Session 隔离提示词与模型路由。M0 实测已证明方案 A 可通过约 75 行自定义 Cordis 插件解决（f.spike-mode-a），残余风险为 5 角色长局稳定性与真实网关兼容性。 | M1 沿用方案 A 插件并保持引擎与 DSH 适配层接口隔离，在 tt.spec-e2e-5games 覆盖连续 5 局稳定性验证。 |
| P1 | 【已缓释】DSH 源码 Node 版本与原生文件锁依赖 | 源码要求 Node >= 24.22.3 且强依赖 build:native-system 生成的 system.node 原生模块。 | 已在 f.spike-native-system 验证通过：项目所有启动与测试脚本显式绑定 Node v24.22.3 与预检查 system.node，不改动宿主默认 Shell。 |
| P1 | AI 玩家发言同质化、互相附和或刷屏 | 多个 AI 缺乏立场差异或长篇大论会导致真人等待焦虑、失去博弈乐趣。 | 强制“先私密思考、再公开表态”并限制发言字数与轮次（vr.e6-length-leak）；通过 wp.1-playtest 盲测校准，优先优化人设提示与博弈上下文，不盲目换更贵模型。 |
| P1 | 真实外部模型整局延迟、费用或结构化输出不稳定 | OpenCode Go 仅完成 1 次真实单轮采样；完整 5 人对局中的响应过慢、推理输出截断、JSON 不稳定与连续重试风险尚未实测。 | 引擎按 E3/E5/E9 做有界重试与降级中止；真实网关请求头与配置热重建缺陷已由 wp.1-hotfix-real-gateway 修复，完整对局基线继续由 is.real-model-baseline 阻断试玩验收。 |
| P1 | 首期范围膨胀拖垮闭环交付 | 在 M1 尚未跑通前引入进阶角色、多人联机、道具系统或剧本编辑器，导致长期无法开玩。 | 严格执行 c.scope-mvp 边界；进阶阿瓦隆角色排入 m.2，复杂道具机制排入 m.3。 |

#### 5.2 工作包与四阶段里程碑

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
