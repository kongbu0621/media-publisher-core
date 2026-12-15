# media-publisher-core

**多平台媒体发布引擎**

把一份已审阅的计划拆成独立目标，按账号记录每次提交、平台回执和恢复依据。工作进程重启后仍能区分已发布、等待审核和结果未知。

P0a 实现可运行的双目标本地预演。`plan` 生成只读的 `PreviewPlan/v1`，带有 `LOCAL_ONLY` 标记。它没有批准、登记、平台写入或恢复接口，不能用作后续的正式 Plan/v1。文档中的完整发布生命周期属于后续阶段。

## 运行预演测试

Node.js 24。预发布开发时将 [media-platform-specs](https://github.com/kongbu0621/media-platform-specs/tree/b44d5bc45d808e41d3d72c4216795d0990f833e2) 放在相邻同名目录，先在规格库运行 `npm ci` 和 `npm run build`，再回本仓运行 `npm ci`、`npm test`、`npm pack`。使用分发包时同时安装两个 tgz，规格库为准确版本的 peer dependency。

`simulatedTargets()` 给出两组虚构的规则、入口和能力。为各目标提供最后采用的 `fields` 与可选的独立 `cover`，传入同一份受检视频、目标数组和 UTC 毫秒时间 `asOf`。见[完整示例](test/preview.test.mjs)。同一平台与稳定主体不可重复。可仅预览上传，或预览上传后立即提交。定时、独立重发和分步接续尚未接入。`comparePreview` 只比较新旧预演语义，任何判断都不授予发布权限。

## 职责范围

引擎负责计划确认、调度、去重、取消和核对。宿主提供受信的身份、素材和授权入口。平台能力必须逐项验证。

## 首个验收场景

假平台甲已核实发布，乙收到提交后丢失响应。重启并核对四次，两个平台各自的最终提交次数都应保持为一次。

## 设计文档

| 文档 | 关注点 |
| --- | --- |
| [需求](docs/REQUIREMENTS.md) | 逐目标执行与防止重复提交 |
| [架构](docs/ARCHITECTURE.md) | 持久化动作、状态迁移与适配器接口 |
| [实施方案](docs/IMPLEMENTATION.md) | 故障注入、重启核对与升级回退 |

设计中的公共依赖为 [media-platform-specs](https://github.com/kongbu0621/media-platform-specs) 与 [async-resource-scope](https://github.com/kongbu0621/async-resource-scope)。
