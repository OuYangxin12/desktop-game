### 6. 未决问题

| # | 问题 | 现状 | 下一步 |
| --- | --- | --- | --- |
| 1 | 【已关闭】DSH 单进程内多 Session 差异化系统提示词注入方式 | 已在 wp.0-dsh-spike 实测验证并关闭：采用方案 A（单 DSH 子进程 + 自定义 Cordis 插件 avalon-session-isolation 监听 agent/created 与 agent/request），单进程内存 208.8 MB 对比多进程 485.1 MB 节省约 57%，并跑通 tt.spec-dsh-smoke（见 f.spike-mode-a）。 | 已关闭，M1 的 packages/agent-runtime 直接复用该插件架构。 |
| 2 | 【已关闭】独立运行时的 Node 版本与包管理选型 | 已在 wp.0-dsh-spike 实测验证并关闭：项目脚本显式绑定 /home/oyx/.nvm/versions/node/v24.22.3/bin 与 corepack pnpm 11.28.5，且在 deepseek-harness 内完成 pnpm install --frozen-lockfile 与 pnpm run build:native-system，零改动宿主默认环境（见 f.spike-native-system）。 | 已关闭，所有 M1 构建与测试脚本沿用该显式环境入口。 |
| 3 | 【已关闭】5 人极简阿瓦隆首期角色配置 | 已按用户确认关闭：M1 冻结为 5 人极简配置（梅林 + 2 忠臣 vs 刺客 + 1 爪牙），详见 c.avalon-5p-rules；派西维尔与莫甘娜留至 M2（wp.2-avalon-ext）。 | 已关闭，随 wp.0-avalon-spec 接受项目经理 M0 终审。 |
| 4 | 真实外部模型完整对局基线与盲测试玩未完成 | OpenCode Go + deepseek-v4.1-flash 已由开发组长完成 1 次真实单轮采样并返回合法 JSON；完整对局延迟、Token 成本、JSON 首次合规率、技术恢复与真人体验仍未验证，单次采样不得外推为整局结论。 | 沿用本地已保存的受保护配置，按 tests/playtest/m1-avalon-rubric.md 第 4 节完成全部试玩路由的完整对局基线，再执行 5 名非开发试玩者 × 2 局；两项完成前 wp.1-playtest 与 m.1 不得关闭。 |
