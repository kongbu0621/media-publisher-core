# media-publisher-core

**多平台媒体发布引擎 · P0b-R · 0.1.0-alpha.8**

把审阅过的计划拆成独立目标，在本机 SQLite 保存每次提交、撤销、平台回执和恢复依据。重启后能区分已发布、仍在审核、已停止后续步骤和结果未知。内置适配器只模拟本机接收，不连接真实平台。

| 入口 | 能力 |
| --- | --- |
| `@kongbu0621/media-publisher-core` | P0a 的 `plan`、`comparePreview`、`simulatedTargets`。`PreviewPlan/v1` 仅供预演 |
| `@kongbu0621/media-publisher-core/engine` | `createPlan`、`approvalFor`、`Publisher`、`inspect`。正式计划须经可信宿主批准 |
| `@kongbu0621/media-publisher-core/simulation` | 本地模拟宿主和平台，独立记录每次接收，可控丢响应和迟到证据 |

遇到未匹配回执，宿主检查回执声明的账号，引擎另查目标号和动作号各自的归属。涉及的账号暂停新动作，原件留待核对。进度写入失败后，即使队列已空，也要先完成 `recover()`。详见[接口约定](docs/API.md)和[故障验收](docs/ACCEPTANCE.md)。

接续时，引擎会沿原视频和账号的转移记录逐代核对。即使中间目标没有上传任何文件，仍须能查回先前停止和允许接续的依据。用户可以继续查看原记录、停止当前目标或接收迟到回执。

本机模拟接收端、来源和宿主把待办清单的摘要写入各自的提交标识。来源另存撤权暂停清单的摘要。若待办缺失或错位，`QUEUE_MISMATCH` 会阻止放行。先保留现场并核对原件，再执行恢复。详见[交接故障测试](test/queues.test.mjs)。

引擎还会核对每条原始回执。即使最新查询省略了作品号，先前或迟到的作品关联仍会阻止错误接续。原件缺失或与绑定记录不符时，保留待办，先修复存储再恢复。详见[回执完整性测试](test/evidence.test.mjs)。

## 从上一版升级

清除旧构建产物，按下列版本重新安装和编译。新计划和写动作要求当前有效的完整检测依据。根入口预演仍能重放精简投影。只有通过 `/engine` 创建、经宿主授权并在交付前复核的计划可以执行。报告必须来自受信检测流程，示例中的固定值仅用于虚构数据。

已登记命令仍能读取、停止、撤回和按原动作核对。需要重新检测时，不得将新报告覆盖到已批准的命令里。旧版兼容与索引恢复见[数据库说明](docs/DATABASE.md)。[积压实验](docs/PERFORMANCE.md)给出了完整的 48 组前后对照和未消除的开销。

## 运行

使用 Node.js 24 和 npm。将下列三个同级依赖按顺序放在本仓的相邻同名目录，在各自目录先运行 `npm ci` 和 `npm run build`。精确版本与验证基线如下。

- [media-quality-core 0.1.0-alpha.6](https://github.com/kongbu0621/media-quality-core/tree/3f66f758788d1006deec79f2804402ee56f17de0) 提供公开的媒体证据验证接口。
- [media-platform-specs 0.1.0-alpha.6](https://github.com/kongbu0621/media-platform-specs/tree/7d81085bcadfc56cc5aba59eaaeb0e5073e98cc7) 提供规范摘要和平台判定。
- [async-resource-scope 0.1.0](https://github.com/kongbu0621/async-resource-scope/tree/a06e45c1c072e12dc1f167d5967d57e3e6beb360) 管理每次运行的中断、借用与清理。

在本仓运行以下命令。

```sh
npm ci
npm test
node examples/local.mjs
npm run test:matrix
npm run test:mutations
npm run test:pack
npm run test:backlog
node test/backlog.mjs media snapshot lineage retained
npm pack
```

独立使用时在四个已构建仓库分别运行 `npm pack`，将产出的四个包放在消费项目目录，执行以下命令。三个运行时 peer 均用准确版本，示例无需账号。

```sh
npm install ./kongbu0621-media-quality-core-0.1.0-alpha.6.tgz ./kongbu0621-media-platform-specs-0.1.0-alpha.6.tgz ./kongbu0621-async-resource-scope-0.1.0.tgz ./kongbu0621-media-publisher-core-0.1.0-alpha.8.tgz
node node_modules/@kongbu0621/media-publisher-core/examples/local.mjs
```

[示例](examples/local.mjs)并发提交两个虚构目标。甲返回 `PUBLISHED`，乙丢响应后为 `UNKNOWN`。只查询原动作，最终两份证明、两次接收。进程崩溃和重启见[独立进程测试](test/crash.test.mjs)。

读取 [API](docs/API.md)、[数据库与恢复](docs/DATABASE.md) 和 [验收记录](docs/ACCEPTANCE.md)。执行库只支持本机单写。发送后收不到证据时保持未决，不承诺跨机或平台外的全局恰好一次。真实身份、批准、不可变素材和平台证据由可信宿主与适配器提供。

停止后仍可在授权有效时核对原动作。重放同一目标的 `cancel` 会返回首次停止决定，保留停止之后新发起的查询。撤回批准或关闭控制器仍会中断查询。详见[取消与核对测试](test/stop-replay.test.mjs)。

宿主在扫描待处理回执后重新核对授权。自动交付、展示人工交接材料和主动查询还要在执行库核对结束后确认资格。若此时授权或已上传对象到期，适配器不会收到该调用。已写许可的动作保留原编号，按当前状态核对，禁止另起一次提交。详见[裁决边界测试](test/decision.test.mjs)。

**已有开发库请先核对版本。** 执行库仍为 v2。已有独立进度的模拟库在新版首次打开时绑定现有待办，升级前要在副本上核对清单。首次恢复或更早处理匹配回执时会核实已有记录并补建回执绑定表。升级前请备份，在副本上核对历史，不要交替使用新旧写入程序。模拟平台使用新版[存储格式](docs/DATABASE.md)，新增 `simulation-progress.sqlite`，独立核对模拟宿主、来源、接收端的进度。请保留整个目录。单个数据文件回退到已确认进度之前会被拒绝。旧模拟库缺少独立进度，不能直接以新版打开或自动迁移。使用有读取权限的宿主通过 `inspect` 只读检查原执行库。不要通过清空历史或重复初始化来重试。数据和进度一起回退时必须另行核对独立证据。

## P0a 兼容性

`simulatedTargets()` 返回两组虚构规则、入口和能力。根入口只接受最终 `fields`、可选独立 `cover`、同一份受检视频、目标数组和 UTC 毫秒时间 `asOf`。详见[预演测试](test/preview.test.mjs)。`LOCAL_ONLY` 不能用于正式确认。

## 封面和预演复核

- 预演只接收 `video`、`targets`、`asOf`。每个目标只接收 `profile`、`capabilities`、`fields` 和可选的 `cover`。素材引用只接收 `sha256`、`byteLength`、`primary`、`report`。传入未知字段或把 `cover` 放到预演根节点会报错。所有输入须是可回读的 JSON 数据。
- 无封面时省略 `cover` 字段。显式传入 `null`、`false`、`0`、空字符串或缺少流清单、检查记录数组的封面时，`plan` 和 `comparePreview` 抛出 `TypeError("INVALID_COVER")`。能构建引用的封面保留在预演中，由规格库判定字节绑定、检测覆盖度和目标能力。
- 预演仅把对应文件的测量值显示在该文件名下。报告版本不是 `Inspection/v1`、文件标识无效、SHA-256 或字节数对不上时，保留所选素材的引用、报告摘要及规格判定，格式与容器时长为 `null`，流清单和检测记录为空。属于当前文件的未完成检测仍可展示已有记录。
- 多个目标可复用同一封面，平台限额仍分别判断。同一 SHA-256 对应的可用报告若在文件长度、图片格式或已知编码宽高上互相矛盾，整次预演抛出 `CONFLICTING_COVER`。请重新核对该文件。身份不匹配、解码不完整等存在争议的报告只保留在对应目标，不作为其他目标的事实依据。
- 非字符串文案、非字符串数组标签等无法生成类型正确的卡片，抛出 `INVALID_FIELDS`。流记录结构错误时按角色抛出 `INVALID_VIDEO` 或 `INVALID_COVER`。旧报告缺少的显示宽高在卡片上显示为 `null`，原报告及摘要保持不变。
- 已知的编码宽高和显示宽高须为正整数。未知值用 `null` 表示。时长分子为 1 至 64 位非负十进制整数字符串，分母为 1 至 64 位正十进制整数字符串且无前导零。平台未设限时也拒绝零分母、负尺寸等无效数据。
- 流时长的来源为 `duration_ts`，容器时长的来源为 `format.duration`。若两者错用，只有来源不符的值显示为 `null`，不拿另一项补算。旧报告可省略来源。时长是否影响目标判定，仍由规格库根据该目标采用的时长规则决定。
- 视频与封面的显示宽高逐轴核对。已知旋转时，按方形像素和直角旋转检查显示轴是否对应编码轴，无法确认的值显示为 `null`。旧报告省略旋转时，两个显示值应能对应原始或互换的编码轴。预演不补算宽高。封面限制仍按编码尺寸检查。
- 若报告提供流时间基，流时长必须等于整数个输入时钟刻度。例如时间基为 `1/25` 秒时，1,001 毫秒对应 25.025 个刻度，预演将该流时长显示为 `null`。时间基为 `1/30000` 秒时，同样的时长对应 30,030 个刻度，可以展示。容器时长和解码区间不受影响。旧报告可省略流时间基。
- 卡片只展示约定的文案和检测字段，包括检测器提供的可选编解码器、语言、默认流标记和起始时间戳。自定义调试字段不进入卡片。规格判断与摘要计算仍以原始输入为准，因此即使只改变未显示的报告扩展字段，也需要重新核对预演。
- `steps` 表示本次预演请求的步骤。即使 `UPLOAD` 通过，`COVER` 仍可能受阻。应展示各自的原因以及整个目标的 `decision.state`。
- `plan` 返回深度只读的快照。`comparePreview(previous, current)` 重新生成 `next`，核对旧快照的内容与摘要。摘要一致但记录时间不同时，使用相同输入在旧时刻重新判定，即使证据有效期交集为空也要核对。目标输入顺序、同一证据有效期内单独变化的记录时间不影响 `same`。旧卡片内容被改动、规则从有效变为过期或换了素材时返回 `same: false`。当前输入无法构建预演时抛出异常，不能沿用旧结果。
- **`same` 只表示两次预演内容一致。** 两次都被阻断也可以一致。预演不授予发布权限。

## 设计文档

| 文档 | 关注点 |
| --- | --- |
| [需求](docs/REQUIREMENTS.md) | 逐目标执行与防止重复提交 |
| [架构](docs/ARCHITECTURE.md) | 持久化动作、状态迁移与适配器接口 |
| [实施方案](docs/IMPLEMENTATION.md) | 故障注入、重启核对与升级回退 |

## alpha.4 复核

逐张验证封面后可以在收集输入时提前检查共享素材。以下示例仅比较已经独立验证的封面，完整判定仍由创建正式计划完成。

```js
import { assertSharedCovers } from '@kongbu0621/media-publisher-core'

export function checkSelections(verifiedCovers) {
  assertSharedCovers(verifiedCovers)
}
```

旧批准不会替代当前证据检查。若撤回时发生存储故障，应保留命令原件，按[数据库说明](docs/DATABASE.md)重试相同操作并恢复。执行端口的同步约束和借用期见 [API](docs/API.md)。同一请求中 32 个目标一起收到回执时，完整命令读取从 64 次降至 2 次，仍逐目标核对历史和证明。

## alpha.5 换版复查

单图封面在同一文件与相同检测上下文中应有一致的唯一流号及方向。旧计划有冲突时，相关目标须重新核对，其他目标保留自己的资格。旧库读回和接收端索引升级见[数据库说明](docs/DATABASE.md)。

宿主可以在确认后回收该条撤回记录。引擎先取得整批的独立副本，逐条持久停止后确认。查询模拟接收端时，未找到原操作只会保持未决。出现多条或回执错配时保留原件并报告错误，不能改成重发。示例见[查询核对](test/receiver-lookup.test.mjs)和[宿主交接](test/grant-batch.test.mjs)。

## alpha.6 恢复与批次

模拟接收端核对原交付正文，再决定是否把回执送回待处理队列。引擎提交前比对整段回执历史，包括不改变当前显示结果、但可能阻止接续的观察。同步队列接口须返回连续的原生数组，离线时请抛错。返回 `{ items: [] }` 会使同步失败，修复后调用 `recover()`。请勿在结果未知时再次提交。读取器停止后不再发起新的借用，先前取得的资源仍按阶段释放。详见[端口约定](docs/API.md)和[验收](docs/ACCEPTANCE.md)。

## alpha.7 升级注意事项

先停止旧进程，成套备份引擎、模拟端和独立进度库，再一起升级。宿主登记时钟下限后，旧版不能继续使用该进度格式。请勿在同一目录混用两版或单独恢复时钟。既有命令仍可查阅和停止，互相矛盾的像素比例或接续证据会阻止相关写动作。详见[迁移说明](docs/DATABASE.md)与[验收记录](docs/ACCEPTANCE.md)。

## alpha.8 接收前复核

模拟适配器拿到材料后，接收端落库前仍可能发生撤回、恢复或争议。控制器按批准命令和账号先封闭同批撤回涉及的所有调用，再逐项中断。适配器在接收前核实执行任期和目标版本。已经接收的动作保留原件，结果未知时继续按原动作核对。

模拟结果必须和实际交付匹配。升级时为接收端 v2 补建事件索引，既有待办也会复核。已结算旧账不会自动更改。曾用自定义模拟结果覆盖动作或目标的使用者，请先核对原始流水与证明。见[端口约定](docs/API.md)和[数据库说明](docs/DATABASE.md)。
