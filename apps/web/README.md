# 阿瓦隆本地单人 Web 桌面

阶段 3A 的本地单人桌游桌面：无构建依赖（Node 原生 `http` + 原生 ES module 前端），无账号系统、无公网部署。真人玩家在本机浏览器里与 4 个 AI 座位和 1 个 GM 完成一局 5 人极简阿瓦隆。

## 运行

```bash
cd apps/web
PATH=/home/oyx/.nvm/versions/node/v24.22.3/bin:$PATH \
  node --import ../../deepseek-harness/node_modules/tsx/dist/esm/index.mjs src/main.ts
# [avalon-web] http://127.0.0.1:8787
```

环境变量：

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `AVALON_WEB_HOST` | `127.0.0.1` | 监听地址，默认只让本机访问 |
| `AVALON_WEB_PORT` | `8787` | 监听端口 |
| `AVALON_WEB_DATA_DIR` | `apps/web/data` | 设置、凭据、对局快照目录（目录 0700、文件 0600） |

首次使用：页面右上角“模型设置”→ 添加模型档案 → 填 Base URL、模型名、凭据引用名 → 在“API 密钥”里输入密钥 → 保存。密钥只写入 `<数据目录>/credentials.json`（0600），`GET /api/model-config` 只回传 `{configured, hint}`，例如 `••••5678`。

## API

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `/api/health` | 服务与当前控制器（阶段 3A 为 `demo`） |
| GET | `/api/model-config` | 脱敏后的模型设置（绝不含密钥明文） |
| PUT | `/api/model-config` | 保存档案/默认模型/按角色覆盖；`credentials` 为单向写入 |
| POST | `/api/model-config/validate` | 校验候选配置，返回 errors / warnings |
| POST | `/api/matches` | 开局（模型未配好时 400 `ERR_MODEL_CONFIG_NOT_READY`） |
| GET | `/api/matches/:id` | 刷新恢复（E8） |
| POST | `/api/matches/:id/action` | 提交人类行动，必须带稳定 `idempotencyKey` |
| POST | `/api/matches/:id/resume` | 技术暂停后重试失败回合 |
| POST | `/api/matches/:id/abort` | 结束并重开 |
| GET | `/api/matches/:id/events` | SSE：`snapshot` + `update` 事件 |
| POST | `/api/matches/:id/dev/pause` | 仅演示控制器：注入一次 E9 技术暂停 |

## 结构

```
apps/web/
  src/
    types.ts           浏览器契约 + GameController / MatchStore(matchService) 注入接口
    server.ts          HTTP 路由、静态资源、SSE
    model-config.ts    设置校验、脱敏视图、0600 凭据库写入
    demo-controller.ts 3A 内存演示控制器（同步 AI，跑通 UI 全流程）
    storage.ts         0600/0700 原子写
    main.ts            CLI 入口
  public/              index.html / styles.css / app.js（原生 ES module）
  tests/               API、对局流程、静态资源与红线断言
```

## 阶段边界

- 3A 的 `DemoAvalonController` 是演示桩：规则简化、AI 同步出牌，只保证 UI 与接口自测通过。3B 接入 `packages/games/avalon` + `GameEngine` 时，实现 `GameController` 接口注入 `createWebApp({ controller })` 即可，HTTP 层与前端无需改动。
- M1 红线：任何接口、SSE 数据与前端代码都不含 `privateThought`；任务暗投只公开成功/失败总数；终局前不向 GM 视角泄露底牌（由引擎保障，前端只渲染引擎投影）。
- 刷新恢复：`localStorage` 记住 `matchId`，页面加载即拉取当前快照；提交使用稳定 `idempotencyKey`，重复提交返回 `duplicate: true` 而不重复推进。

## 自测

```bash
cd apps/web
PATH=/home/oyx/.nvm/versions/node/v24.22.3/bin:$PATH \
TSX_TSCONFIG_PATH=../../deepseek-harness/tsconfig.base.json \
  node --import ../../deepseek-harness/node_modules/tsx/dist/esm/index.mjs --test tests/*.test.ts

PATH=/home/oyx/.nvm/versions/node/v24.22.3/bin:$PATH \
  ../../deepseek-harness/node_modules/.bin/tsc --noEmit -p tsconfig.json
```
