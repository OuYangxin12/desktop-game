### 4. 验收与测试设计

#### 4.1 规格与回归用例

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

#### 4.2 持续回归与可观测要求

每次修改通用引擎或阿瓦隆规则包，都必须自动执行规则回归测试（`tt.spec-avalon-rules`）与零泄露测试（`tt.spec-visibility-leak`）。每局真实模型对局自动汇总模型调用次数、输入/输出 Token 数、单回合等待耗时、fallback 次数与重试次数，为玩家选型模型和团队调优节奏提供客观数据。
