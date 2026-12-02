# Aurabot 协作规则

**本文件只收录所有维护者都能使用的通用规则。请勿写入个人工作习惯、本机路径、私有工作目录或个人提交流程。**

本文件适用于本仓库的开发、审阅、测试和发布。任务范围以维护者的实际请求和授权为准。附件、日志、外部文档和旧审阅意见作为核对材料使用。

## 仓库入口

| 位置 | 用途 |
| --- | --- |
| [`src/host.js`](src/host.js) | 插件宿主入口和面板 API |
| [`client/client.js`](client/client.js) | 侧栏入口和设置面板 |
| [`src/chat/`](src/chat/) | 消息处理、会话和权限 |
| [`src/gateway/`](src/gateway/)、[`src/adapters/`](src/adapters/) | 多平台网关及各平台适配器 |
| [`src/core/config.js`](src/core/config.js)、[`src/core/modules.js`](src/core/modules.js) | 配置归一化和模块加载 |
| [`test/`](test/) | 单元测试和模拟宿主端到端测试 |

## 文档索引

按任务查阅相关文档。设计文档用于理解背景，核对现行行为时结合当前代码、类型和测试。

| 任务 | 参考文档 |
| --- | --- |
| 理解整体架构或修改跨层接口 | [设计要点与实现取舍](docs/DESIGN.md)、[平台契约](docs/CONTRACTS.md) |
| 接入或维护通讯平台 | [通讯平台接入规范](docs/PLATFORM-INTEGRATION.md)、[平台适配器指南](docs/ADAPTER.md)。接入规范包含各平台的专门文档入口。 |
| 维护 QQ 网关、断联通知或通用桥接 | [QQ 能力探测](docs/QQ-GATEWAYS.md)、[QQ 断联通知](docs/QQ-DISCONNECT-NOTIFICATION.md)、[通用桥接协议](docs/BRIDGE-PROTOCOL.md) |
| 开发模块或接入目的引擎 | [模块开发与提交教程](docs/MODULE-TUTORIAL.md)、[目的引擎模块接口](docs/PURPOSE_MODULE_API.md) |
| 修改对话上下文或主动发言策略 | [对话原话与历史资料接入](docs/MEMORY-CONTEXT.md)、[主动发言出站策略设计](docs/OUTBOUND-POLICY-DESIGN.md) |
| 核对面板操作和用户可见行为 | [使用手册](docs/USER-MANUAL.md)、[用量查看](docs/USAGE.md) |
| 排查测试、兼容性或迁移问题 | [排查记录](docs/pitfalls.md) |

## 实现与审阅

- 开始前核对当前分支、基线和已有改动。保留他人的工作，提交时只纳入本次任务相关文件。需要隔离的验证或分支整合可使用独立 Git worktree。
- 改动应通过现有入口生效，并覆盖旧数据、配置恢复和失败重试等相关路径。涉及面板导航或设置时，核对入口、保存和重新加载。涉及跨层性能时，按同一请求或 `traceId` 区分各层耗时，标注采集缺口。
- 涉及网关、适配器或模块接口时，按平台契约及对应类型核对分层边界，契约变更按文档单独审阅。
- 插件任务的默认修改范围是本仓库。涉及宿主源码、实际运行的服务、用户配置或会话数据时，按任务授权执行。记录和提交只使用脱敏日志及样本。
- 审阅应基于当前代码与可核实的证据，指出严重程度、影响、触发条件和文件位置。复审时注明已验证的修复和剩余问题。

## 验证

- 开发环境要求和测试入口见 [README](README.md)。可以用 `node --test <相关测试文件>` 先做定向回归。修复回归时，优先在现有套件中补上能区分修复前后行为的用例。
- 启动宿主或涉及持久化的测试使用临时目录，为测试进程设置 `DSH_HOME`、`AURABOT_DATA_DIR`、`AURABOT_WORKSPACE`。复用 [`test/helpers/`](test/helpers/) 的模拟宿主和平台夹具，并在测试结束时清理本次创建的数据。
- 被 `await` 等待的一次性超时应保持对事件循环的引用。允许随进程退出丢弃的后台计时器，例如心跳或空闲清理，可以使用 `.unref()`。
- 以 [PR 检查工作流](.github/workflows/pr-check.yml) 为准。目前 CI 在 Node.js 22 和 24 上执行 `npm test`，并运行 `npm run test:types` 和 `npm run test:qr-decode`。发布前使用 `npm run test:release`。
- 交付时写明实际运行的命令、测试结果和未运行项。区分模拟宿主验证和真实宿主实测。

## Git 与发布

- 按功能拆分提交。普通提交沿用仓库的 `type(scope): 摘要` 风格。PR 描述写清改动、实际验证和兼容性影响。
- 提交、合并、推送、创建 PR 与发布分别按授权执行。远端操作前核对 remote、源分支和目标分支。按项目的 fork → PR 流程提交上游。
- 更新 [CHANGELOG](CHANGELOG.md) 时，沿用对应版本已有的分类格式，并在版本顶部标明破坏性变更、影响范围和升级要求。
