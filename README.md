# media-publisher-core

**多平台媒体发布引擎**

把一份已审阅的计划拆成独立目标，按账号记录每次提交、平台回执和恢复依据。工作进程重启后仍能区分已发布、等待审核和结果未知。

P0a 实现可运行的双目标本地预演。`plan` 生成只读的 `PreviewPlan/v1`，带有 `LOCAL_ONLY` 标记。它没有批准、登记、平台写入或恢复接口，不能用作后续的正式 Plan/v1。文档中的完整发布生命周期属于后续阶段。

## 运行预演测试

Node.js 24。预发布开发时将 [media-platform-specs](https://github.com/kongbu0621/media-platform-specs/tree/dce1f28380cbc3f0b454fc2d1ea1b8e5d23bee43) 放在相邻同名目录，先在规格库运行 `npm ci` 和 `npm run build`，再回本仓运行 `npm ci`、`npm test`、`npm pack`。使用分发包时同时安装两个 tgz，规格库为准确版本的 peer dependency。

`simulatedTargets()` 给出两组虚构的规则、入口和能力。为各目标提供最后采用的 `fields` 与可选的独立 `cover`，传入同一份受检视频、目标数组和 UTC 毫秒时间 `asOf`。见[完整示例](test/preview.test.mjs)。同一平台与稳定主体不可重复。平台、入口和稳定账号标识不得包含 NUL 字符，也不能带首尾空白。可仅预览上传，或预览上传后立即提交。定时、独立重发和分步接续尚未接入。

## 封面和预演复核

- 预演只接收 `video`、`targets`、`asOf`。每个目标只接收 `profile`、`capabilities`、`fields` 和可选的 `cover`。素材引用只接收 `sha256`、`byteLength`、`primary`、`report`。传入未知字段或把 `cover` 放到预演根节点会报错。所有输入须是可回读的 JSON 数据。
- 无封面时省略 `cover` 字段。显式传入 `null`、`false`、`0`、空字符串或缺少流清单、检查记录数组的封面时，`plan` 和 `comparePreview` 抛出 `TypeError("INVALID_COVER")`。能构建引用的封面保留在预演中，由规格库判定字节绑定、检测覆盖度和目标能力。
- 多个目标可复用同一封面，平台限额仍分别判断。同一 SHA-256 对应的可用报告若在文件长度、图片格式或已知编码宽高上互相矛盾，整次预演抛出 `CONFLICTING_COVER`。请重新核对该文件。身份不匹配、解码不完整等存在争议的报告只保留在对应目标，不作为其他目标的事实依据。
- 非字符串文案、非字符串数组标签等无法生成类型正确的卡片，抛出 `INVALID_FIELDS`。流记录结构错误时按角色抛出 `INVALID_VIDEO` 或 `INVALID_COVER`。旧报告缺少的显示宽高在卡片上显示为 `null`，原报告及摘要保持不变。
- 已知的编码宽高和显示宽高须为正整数。未知值用 `null` 表示。时长分子为 1 至 64 位非负十进制整数字符串，分母为 1 至 64 位正十进制整数字符串且无前导零。平台未设限时也拒绝零分母、负尺寸等无效数据。
- 卡片只展示约定的文案和检测字段，包括检测器提供的可选编解码器、语言、默认流标记和起始时间戳。自定义调试字段不进入卡片。规格判断与摘要计算仍以原始输入为准，因此即使只改变未显示的报告扩展字段，也需要重新核对预演。
- `steps` 表示本次预演请求的步骤。即使 `UPLOAD` 通过，`COVER` 仍可能受阻。应展示各自的原因以及整个目标的 `decision.state`。
- `plan` 返回深度只读的快照。`comparePreview(previous, current)` 重新生成 `next`，核对旧快照的内容与摘要。摘要一致但记录时间不同时，使用相同输入在旧时刻重新判定，即使证据有效期交集为空也要核对。目标输入顺序、同一证据有效期内单独变化的记录时间不影响 `same`。旧卡片内容被改动、规则从有效变为过期或换了素材时返回 `same: false`。当前输入无法构建预演时抛出异常，不能沿用旧结果。
- **`same` 只表示两次预演内容一致。** 两次都被阻断也可以一致。预演不授予发布权限。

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
