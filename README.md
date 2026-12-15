# media-publisher-core

**多平台媒体发布引擎**

把一份已审阅的计划拆成独立目标，按账号记录每次提交、平台回执和恢复依据。工作进程重启后仍能区分已发布、等待审核和结果未知。

当前版本为 v0.1 设计草案，尚未交付可运行的软件。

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
