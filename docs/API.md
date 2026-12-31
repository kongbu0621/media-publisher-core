# P0b-R 本机执行接口

Node.js 24，ESM。根入口保留 P0a 的 `plan`、`comparePreview` 和 `simulatedTargets`。`/engine` 提供正式计划与 `Publisher`。`/simulation` 提供可复现实验，所有身份、规则和平台均为虚构数据。示例的 `Inspection/v1` 仅用于测试。

**α13 升级入口**　已有模拟目录先按[保管链迁移](DATABASE.md#alpha13-保管链迁移)核对停写快照。旧版已配对的宿主也需要 `legacyCustody`。本页的初始化示例只适用于全新空目录。

## 本地材料清单

包根 `prepareLocalKit({ platform, video, cover, title, description, tags })` 接受 `douyin` 或 `wechat-channels`、一条视频、可选封面和按项保留的标签。要求非空标题、有效文案、与原文件摘要和字节数匹配的当前 FULL 证据。视频与封面角色不可互换。输入缺失、报告矛盾和未知平台抛错。

返回 `LocalKit/v1`，包括平台资料、文件摘要、长度、主轨、格式、文案、标签及内容摘要。不会附带源路径或原始工具报告。调用方须按清单复核实际副本。该摘要用于发现预览后的内容变化，不能证明文件来自谁。

此接口只在内存中整理资料，不调用适配器，不创建请求、授权或回执。账号能力仍为 `UNVERIFIED`。未来真实交接仍需独立的账号、入口、计划、授权和结果证据。测试见 `test/kit.test.mjs`。

## 能力与显示边界

- 自 α25 起，旧报告标为 `DECODE` 但所有解码器均未启动时，`decision.actions.UPLOAD` 为 `UNRESOLVED`，`video.report.reason` 提示 `CONFLICTING_REPORT`。请重检，不要把整批 `BLOCKED` 直接显示为素材损坏。

- 自 α24 起，旧 MKV 或 WebM 报告使 `createPlan` 返回 `BLOCKED`，问题位于 `video.report.videoDisplayVersion`。旧批准重放不恢复执行权限。`run` 和 `beginHandoff` 遇到 `MEDIA_RECHECK_REQUIRED` 时，先核对已接收对象，按需停止旧目标，再用重检结果重新审阅和批准。丢回复的目标仍可 `reconcile`。

- 自 α23 起，`createPlan` 即使已有被阻断或待核对的目标，也会比较其他目标的有效封面。捕获 `CONFLICTING_COVER` 后请按原件和检测环境重新核对，不能靠跳过无关账号排除冲突。单份报告失效时通过对应目标的 `decision.issues` 查看原因。

- 预演使用包根的 `plan`，仅产生 `PreviewPlan/v1`。创建可审批计划使用 `/engine` 的 `createPlan`。最终展示读取该计划中的目标、字段、素材和步骤。不同检测配置得到的报告不能按文件名互换。
- `MANUAL` 要求本人操作入口自身的规则、适配器和稳定账号证据。按该入口重建目标并重新确认，不能把原自动入口的禁止改写成允许。本人回填单独记录。
- `draft: true` 要求独立的 `DRAFT` 能力。仅上传时只请求 `UPLOAD`。本地编辑草稿无需调用此接口。
- 当前 `effect` 与 `matched` 只比较无争议发布回执中的可见范围。标题、封面、声明等字段没有独立的平台读回值。显示时可用“已核实发布，可见范围一致”，不能据此推断所有字段均已核实。

## 可核对的原操作

α16 中，`next: 'VERIFY_ONLY'` 表示该目标自身已有可供核对的操作。自动操作需要派发许可，人工交接需要已登记的 `HANDOFF`。执行时仍须核验批准、当前账号和 `QUERY` 证据。

同一接续链上，迟到的冲突回执可能使多个目标进入争议状态。尚未执行的后继目标不会继承原操作的查询入口。已失去领取者且尚未取得许可的自动意图也不能主动查询。这两种情况下 `next` 为 `NONE`，`lookupScope` 返回 `NO_LOOKUP` 错误。保留原状态和争议标记，沿原操作人工核对。`NONE` 不能作为确认未发送、解除占用或重试的依据。

## 独立远端建稿

α15 与 Specs α7 配套。下表列出 `STAGED` 的全部请求顺序。预演输入只带 `capabilities.requested`，正式目标另设 `draft`。最终审阅读取 `createPlan` 产出的实际步骤。

| `capabilities.requested` | `draft` | 上传后的新动作，未复用时 |
|---|---|---|
| `['UPLOAD']` | 省略或 `false` | 无 |
| `['UPLOAD', 'DRAFT']` | `true` | `DRAFT` |
| `['UPLOAD', 'SUBMIT']` | 省略或 `false` | `FINAL_SUBMIT` |
| `['UPLOAD', 'DRAFT', 'SUBMIT']` | `true` | `DRAFT` 再 `FINAL_SUBMIT` |

顺序错误或重复动作抛出 `UNSUPPORTED_PREVIEW_SCOPE`。请求和开关不一致、在直接提交或人工交接时请求建稿，抛出 `DRAFT_SCOPE_MISMATCH`。建稿须由 `profile.rules`、`capabilities.adapter` 和 `capabilities.account` 各自的 `supports.DRAFT` 明确支持。缺证或禁止时计划为 `BLOCKED`，不能先发上传。示例默认没有建稿证据。`DRAFTED` 表示已保存远端草稿，`verified` 仍为 `false`。

旧版已登记的 `draft: true` 目标若没有独立判定，原批准不能继续写入。需要写入时 `next` 显示 `NONE`，强行运行返回 `DRAFT_RECHECK_REQUIRED`。结果未知时仍可按查询权限核对。查清后停止旧目标，按 `previous.reuse` 携带完整的可复用对象，重新核验并取得新批准。复用已确认的草稿也要声明建稿范围，已完成的建稿步骤不会重发。

## 核对当前打开的数据库

α26 增加 `Publisher.assertStorage(): void`。工作台在本地写入、清理和宿主 `current` 回调内同步调用它。此方法只读文件元数据，不执行 SQL、不调用外部端口，可以在宿主决策期间调用。关闭中或已关闭返回 `CONTROLLER_UNAVAILABLE`。路径缺失、不可读、出现别名或已指向另一文件，抛出 `STORE_REPLACED`，当前打开的连接持续拒绝使用。调用者应暂停写入并按[存储恢复步骤](DATABASE.md#运行期间的文件身份)处置。

检查覆盖控制、执行和进度库，以及已绑定的内置模拟端口所持的库。外部端口须自行维护其存储。调用成功只表示本次抽查一致，无法替代 `recover()`、清单核对或单次动作授权。

## 核对完整请求清单

α14 增加同步只读方法 `publisher.assertRequestIndex(requestIds: readonly string[]): void`。适用于独占整个部署、持有完整请求索引的宿主。先完成 `recover()`，在没有其他调用写入的情况下，逐项用 `get` 核对本地记录与计划摘要。将实际取得执行记录的请求号传入，包含已撤回的请求。尚未登记的意图可以没有执行记录，已登记的请求缺失必须停止。

输入顺序任意。引擎逐个检查传入请求号的 READ 权限，拒绝重复、遗漏和多余的请求号。匹配时返回空值，集合不符抛出 `REQUEST_INDEX_MISMATCH`，拒绝访问抛出 `ACCESS_DENIED`。调用方拿不到缺失条目的内容或编号。检查只对本次读取有效，不能授权发布、恢复整套回退的数据或自动暂停引擎。宿主在核对失败时应关闭控制器并保留素材和数据库。

## 从输入到确认

```js
import { Publisher, createPlan, approvalFor } from '@kongbu0621/media-publisher-core/engine'
import { SimulatedHost, SimulatedPlatform } from '@kongbu0621/media-publisher-core/simulation'

// directory 是新的本地目录。后续打开同一份历史应省略 initialize。
const adapter = new SimulatedPlatform(directory, { initialize: true })
const host = new SimulatedHost(directory, adapter, { initialize: true })
const p = new Publisher({ directory, host, adapter, media, initialize: true })
try {
  p.recover()
  const plan = createPlan(input)
  if (plan.state !== 'READY') throw Error('Review per-target decisions')
  const approval = approvalFor(requestId, approvalId, plan, start, end, reviewer, authRef)
  // 仅限模拟宿主。实际应用须在展示完整计划并取得确认后保存原始绑定。
  host.approve(plan, approval)
  const batch = p.confirm(requestId, plan, approval)
  const t = batch.targets[0]
  if (t?.next === 'RUN') await p.run(t.targetId, t.version)
} finally {
  await p.close()
  host.close()
  adapter.close()
}
```

首次打开或恢复前，内置宿主与执行库按[配对协议](DATABASE.md#alpha12-配对与升级)核对身份。自定义 `Host.bindExecution(storeId, root, previous, empty)` 同步返回持久且非空的宿主号。首次 `previous` 为空时只能据可信部署选择固定执行库，不能接管未知历史。`empty` 仅说明当前没有命令。执行库持久化反向关联后携宿主号再次调用，此后须核对原配对。已确认配对缺任一侧都应报错。`Challenge.storeId` 绑定同一执行库，`lookup` 仅在 LOOKUP 时出现，包含原操作范围及可选独立批准。自定义实现必须在授权时及接收前检查。包装器须同步原样转交 `confirmStop` 的参数，禁止复制、缓存或直接确认宿主待办。

可直接运行包内的 `examples/local.mjs`。控制、执行和提交进度三个文件必须配套保存。缺失、错配、执行库单独回退或旧版开发库只能先[只读核对](DATABASE.md)。执行库保持 SQLite 格式 v2。模拟宿主、来源与接收端还须保留各自目录中的 `simulation-progress.sqlite`。旧版模拟文件没有这份进度，打开时会报告 `UNSUPPORTED_STORE`，不会自动迁移。`inspect` 仍支持 v1，只反映所读文件的内容，无法证明快照最新。不得据此恢复外发或重新初始化。宿主和适配器由调用方拥有。每个控制器只负责自己取得的执行库、写锁、借用任务和读取器。

- `createPlan(input)` 也导出为 `/engine` 的 `plan`。输入含唯一视频、非空目标集合及 UTC 毫秒 `asOf`。素材含 `sha256`、`byteLength`、主流索引 `primary` 和完整检测报告 `report`。每个目标沿用预演的 `profile`、`capabilities`、最终 `fields` 和可选 `cover`，必须明确 `fields.visibility` 及 `mode`。α17 起，`Destination.fields` 在预演字段类型上增加 `{ visibility: string; scheduleAt?: never }`。从宽类型的预演对象构建正式输入时，先选定可见范围并移除定时字段。缺失与空值分别处理。未定义的字段、非法主体及非规范摘要会抛错。
- `DIRECT` 一次调用提交全部素材。`MANUAL` 只在本人要求时交接。两者仅接受按顺序请求 `UPLOAD` 与 `SUBMIT`。`STAGED` 允许分步上传、建稿和最终提交。`parts` 可省略，或按视频、封面顺序各列一组正整数字节长度，空组代表整件，分片须恰好覆盖文件。`draft: true` 显式增加草稿步骤。计划不发起定时动作。
- 计划按平台和稳定账号归一排序并递归冻结。查看 `targets[].decision` 的原因、动作和证据时窗。只有整批通过才为 `READY`。`approvalFor(requestId, approvalId, plan, startsAt, expiresAt, approvedBy, authorizationRef)` 生成批准数据，宿主必须独立保管并认可其准确绑定。生效区间含起点、不含终点。授权引用只存不透明标识，禁止传入账号秘密。
- `confirm` 从完整输入重算计划。首次登记按一个执行库事务完成所有目标。读回时复算命令与批准绑定。写入提交进度失败时执行库可能已有决定，禁止用新号重试。原号原负载返回原批次最新状态或 `WITHDRAWN`。原号异参拒绝。若调用结果丢失，使用 `get` 查回或以原参数重试。`get` 返回 `null` 只表示当前未查到。

## 运行、停止与恢复

| 方法 | 行为 |
| --- | --- |
| `recover()` | 首次打开及存储故障后必须执行。立即废止旧任期，中断领取前的素材读取及已派发调用，清临时领取，将未结意图转成未知，补办撤回与本地证据交接。全部成功后才可执行。没有平台查询或自动投稿 |
| `get(requestId)`、`target(targetId)` | 读取批次或原目标。独立观察者用 `inspect(directory, requestId, host)`，只读连接不会回收任务 |
| `run(targetId, version)` | 一次只执行一个批准步骤。与相同目标的活动调用互斥。后续步骤读回最新版本再调用。多个目标可用 `Promise.allSettled` |
| `cancel(targetId, version)` | 版本匹配时持久停止后续步骤，随后发出中断。重复停止返回首次决定，不中断停止之后另行获准的查询。`VERSION_CONFLICT` 时读回原目标，不套用新持有者。已许可时保留记录。进度写失败仍会报告错误，若读回确认停止已提交，则发出中断 |
| `withdraw(requestId, plan, approval, subject)` | 原确认回复不明时按平台和稳定账号撤回。宿主先保存撤销与待办，未登记则整批作废，已登记则只停原目标。撤回会撤销原批准及该主体在原命令上已有的查询批准，处理撤回时仍要中断已停止目标上的在途查询。失败须查回或重试 |
| `beginHandoff(targetId, version)` | 仅 `HANDOFF_PENDING`，先记永久许可再交材料。回复丢失时只核对已有交接 |
| `reportManual(targetId, {source, work, time})` | 仅交接或未知状态，追加本人线索。不能生成平台证明 |
| `sync()` | 重放本地证据及已持久化的撤回。匹配失败保留原件。不会恢复执行任期 |
| `lookupScope(targetId)` | 持有本地读取权且原操作可核对时取得范围。只返回原绑定，不自动授予权限 |
| `reconcile(targetId, version?, approval?)` | 仅核对原动作，省略版本时读取当前版本。主动查询需有效授权、当前身份和查询能力。无许可的未知意图保留供人工核对 |
| `close()` | 启动全部中断，等借用、清理和记账结束才释放单写权。重复调用共享一个 Promise。不能从自己的借用或清理任务等待本控制器关闭 |

`run`、`beginHandoff`、`reconcile` 返回 `Promise<{target, cleanup}>`。平台结果看 `target`。清理错误单列，库内只记资源名，运行时报告保留原异常。执行失败会拒绝 Promise，同时出现多项错误时保留 `AggregateError.errors`。清理完成后若最终读回被拒，读回错误和清理原异常一并返回，已提交的发布事实保持不变。接收后丢回复可抛 `RESPONSE_LOST`，先查目标，禁止按异常重试外发。

`next` 表示当前状态允许尝试的入口，每次仍要通过授权。`verified` 只统计无争议的可信发布。`effect` 为 `MATCH`、`MISMATCH` 或 `UNVERIFIED`，只有匹配才增加 `matched`。意外定时、范围不符和争议应提示核对。`stopped`、`stop`、`operations`、`observations`、`reports`、`cleanup` 分开读取，不能把停止解释成撤稿。

恢复开始后，即使恢复本身失败，正在等待 `Media.open` 或 `read` 的旧调用也会收到中断。调用方应等旧调用结束，再读取目标的新版本和允许动作。恢复返回时，同一目标仍可能在清理，提前重试会得到 `ALREADY_ACTIVE`。请让素材端口响应 `AbortSignal` 并完成退出。

如果首次停止已经写入，独立进度更新和随后的停止读回却都失败，调用会报告 `STOP_UNCONFIRMED`，其中保留两项错误。修复存储后，重试原目标的停止可补发对原调用的中断。只有在停止之后开始的核对才不受旧停止重放影响。存储故障后仍须 `recover()` 才能再次执行。

已收到的可信回执会保留。`UNKNOWN` 只说明本次没有查明结果。同一动作的两次未决查询，一次有作品号、另一次未返回作品号时仍可接收原始证明。两个不同的作品号会触发争议。原始成功证明仍能核实发布。若收到的 `NOT_SENT` 或 `REJECTED` 比当前未决回执旧，就只留证。无法证明它更新或已有作品归属矛盾时，仅允许核对。若先收到否定回执，随后又收到版本更新、相同或无法排序的未决查询，相关历史与接续目标一并进入争议保护。能够证明早于否定回执且不带作品号的查询只留证。查询拿到可信回执后再抛错或拒绝 Promise，仍会尝试记账，调用方应在收到原错误后查回状态。

接续要先证明原目标可转移并停止，另建新计划和批准。`previous` 填原 `targetId`、准确 `version` 及 `reuse`。已上传对象按原顺序完整复用，所选入口、文件、动作、主体、证据和期限必须匹配。更换封面时从复用清单中去掉旧封面对象，保留原视频，按新计划上传新封面。登记、领取、许可和交付均复核每个复用对象的原始动作与回执。已有草稿绑定原字段与素材，不能替换其内容。未知、已受理、人工已交接、已发布和争议历史均不能新开投稿。

执行接续计划时，登记、领取、许可、自动交付和人工交接都会检查整条接续链。即使 `previous.reuse` 为空，前任及更早目标的停止决定、原动作和结算依据仍需完整。历史目标收到更新的同向回执后，必须能核实转移时和当前两个版本。仅版本增加不会使有效接续失效。

读取目标时，系统会核对每条已保存的回执及其绑定，包括未改变目标版本的迟到查询。原件缺失会报告 `MISSING_OBSERVATION`，正文、摘要或关联不符可报告 `OBSERVATION_MISMATCH`，绑定表与原件索引不配套会报告 `INCOMPLETE_EVIDENCE_INDEX`。在 `sync()` 或 `recover()` 处理回执时遇到这类故障，该事件不会被确认，执行任期失效。单个目标读取成功不代表其他目标已核对。

若出现上述错误或 `TRANSFER_MISMATCH`，停止新增交付，保留原始数据库，核实缺失记录及原动作状态。恢复正确记录后调用 `recover()` 并读回当前状态。已放行的动作仍沿用原编号核对，不凭错误自行重发。查询原动作和停止当前目标无需重新取得历史批准。

### 本机模拟队列的错误

`QUEUE_MISMATCH` 表示待处理事件或撤权暂停清单与最近一次提交不符。`INVALID_QUEUE_STAMP` 表示无法识别该角色的队列摘要。恢复期间发生这些错误时不会创建新任期。正在运行的控制器也会在授权裁决时拒绝新动作。无法确定缺失记录涉及哪个账号时，暂停范围包括所有新交付。

保留全部数据库和进度文件。若上游尚持有原件，重放同一事件可以补回下游缺失的副本，前提是补回后整个集合与原记录一致。否则先从可信来源或一致备份核实缺失内容。不要清空队列或重写进度。修复后重新调用 `recover()`，核对争议、暂停和原动作状态，仍有撤权待办时按原请求重试。

## 独立查询批准

当目标允许核对，先同步原件与撤回待办，再由可信宿主确认用户对这次核对的授权。示例中的时间均为整数毫秒。

```js
p.sync()
const t = p.target(targetId)
const scope = p.lookupScope(targetId)
const q = host.approveLookup(scope, {
  lookupId, startsAt, expiresAt, approvedBy, authorizationRef
})
const { target } = await p.reconcile(targetId, t.version, q)
// 需要单独关闭这份资格时调用
host.revokeLookup(q.lookupId)
```

宿主核对原命令、主体、库号与撤回待办。宿主不保存执行库的操作清单。由引擎在实际使用时从原目标和已许可动作重新推导完整范围并精确比对。传入自造的目标或操作编号，即使得到同形批准也不能访问其他操作。没有许可的未知意图不能主动查询。发布批准与查询批准的标识分属不同类型。

- 独立查询要求批准号、原范围、内容、监督代次一致，处于起点包含、终点排除的有效窗口。当前账号、适配器、QUERY 规则、暂停与争议检查仍然适用。恢复本身不会续期或主动查询。
- 未独立签发时，省略第三个参数可沿用仍有效的原批准。该操作一旦切换到独立批准，就必须显式指定。省略时报 `LOOKUP_REQUIRED`，错配报 `LOOKUP_SCOPE`。替代或撤销后旧号报 `LOOKUP_REVOKED`，旧号改参报 `ID_CONFLICT`。
- 单独撤销查询不撤销发布。按原命令和主体再次撤权、撤回时，也会关闭此前的查询批准。停止待办未确认时该主体不能新授查询权，报 `STOP_PENDING`。等原库完成停止后可以新号授权。已核实的接收事实保留。
- 发起查询时不打开素材，不增加接收次数。人工交接没有可信新原件时仍为 HANDOFF。权限撤销、查询失败、空结果和收到冲突证据均不自动启动写动作。


## 可信端口

- `Host` 和 `Sender` 的方法均为本地同步操作，包括回执保管与确认。宿主核对尚未完成时不能获得执行任期。返回 Promise 或其他可等待对象时，同步入口报告 `ASYNC_PORT`，宿主裁决仍报告 `NO_REPLY`。错误的 `cause` 保留该 Promise，可检查其最终结果。修正端口并核对未完成的请求后再恢复。
- `Host.access` 区分读、停止和本人报告。该同步回调不能重入控制器或启动关闭。`decide` 同步串行处理本次挑战与撤销，校验命令绑定、原批准连续性、当前时间和待处理证据，只允许在锁内回调一次并原样回显随机序号。返回值必须为 `undefined`。授权、证据及身份检查都只读本地事实，不在事务内等待网络。`withdrawals` 和 `confirmStop` 负责待办交接。
- `Challenge.objectsExpireAt?: number` 是本次交付依赖的已上传对象中最早的失效时间，与批准使用同一时基。没有对象或仅做查询时省略。自定义宿主在扫描队列后提供新的 `Reply.now`。对 `DELIVER`、`DISPLAY`、`LOOKUP`，还须在回调成功后、返回前重新确认批准代次和有效期，按动作核对证据。交付时当前时间必须严格小于对象期限。查询只要求查询所需的证据，不沿用提交资格。
- 这些检查仅使用可信的本机同步读数。`current(nonce)`、`clock()`、账号和能力读取在一次裁决中可能调用多次，各次监督询问使用不同的随机序号。读数须及时返回，不得重入控制器或切换其他端口的身份。宿主应保证裁决期间本地授权变更有明确顺序。外部状态在裁决结束后仍可能变化。
- `Sender.progress?(): string` 同步返回非空提交标识，队列每次变更都须产生新标识，无法确认进度时抛错。包括终审时钟采样后在内，此读取必须是本地纯读，不能调用用户代码或改变时间、授权或队列。省略此方法的可信发送方须自行保证快照最新且一致，直至裁决返回。内置模拟器在读取、写入裁决和交付之间核对标识。出现 `EVIDENCE_CHANGED` 时原操作可能已记账，但不得继续交付。先查回状态并同步。确认后上游仍有待处理事件时，本次同步报 `INCOMPLETE_SYNC`，重新完成 `recover()` 才能执行。
- `Reply.pending?` 列出尚未解决的 `{ targetId, operationId }`。宿主先阻止回执声明的主体，再将所有待核对的编号交给引擎。省略该字段等同没有待查编号。引擎在本次写事务中分别核实两种编号的所属主体。任一路命中都拒绝并报告 `EVIDENCE_PENDING`。没有完整匹配的回执继续保留，不更新目标结果，也不能据此自动重发。
- `Media.open(file, signal)` 返回本次借用独有的读取器。`read()` 提供完整字节，`close()` 释放。当前实现持有内存快照，每次上传分片也复核整个文件。读取和适配器必须响应中断或自行结束，忽略中断且永不完成的外部任务会阻碍关闭。
- `Adapter.describe` 返回本地已核实的规则及能力摘要，格式见 `revision(target)`，`checkIdentity` 返回当前稳定账号。`perform` 必须只提交一次且禁用透明重试，`handoff` 只交材料，`lookup` 只核对。`Delivery` 含原动作、主体、获批步骤、对象及内容绑定。传入的字节仅属当前步骤，草稿和分步最终提交使用已核实对象。
- 可信发送方独立保存事件，来源持久保留后才能确认。`Host.synchronize` 核对来源进度，`inbox` 给出未决原件，`verify` 必须独立核实原始证据，`acknowledge` 只删除已经记账的准确事件。`Receipt/v1` 的必需字段见声明文件。`revision` 为空代表无可靠顺序，不能按本地到达时刻裁决冲突。
- `SimulatedHost` 默认每次新建产生新授权代次。即使因撤权、未决回执或来源离线拒绝本次操作，宿主也会保存已采样的有效时间。时钟倒退时拒绝新操作。采样不能写入时该实例继续记住时间下界。若裁决和保存进度同时失败，`DECISION_FAILED` 的 `errors` 分别保留两个原因。
- 撤权或撤回未确认时，按原请求、主体和操作重试。只要来源库保存了暂停记录，其他连接和重启的执行者也会拒绝新外发。若撤销记录与原请求的独立摘要不符，`REVOCATION_MISMATCH` 会阻止相关操作，详见[数据库说明](DATABASE.md)。测试可用 `current(nonce)` 模拟持续在线的监督者，不应从磁盘重新接受旧代次。`SimulatedPlatform` 的 `emit`、`result`、`lost`、`offline`、`accepted` 和各端口的 `checkpoint` 仅用于本机实验。模拟身份、审批与事件均不能当作真实平台凭证。

## 证据升级、借用与批量确认

- `Inspection/v1` 描述数据结构，`MediaEvidence/v1` 描述有效性接口。正式创建以文件长度、SHA-256、所选流、工具链、配置及检查覆盖为依据。同字节、检测上下文相同的单图封面必须具有相同的唯一流号、方向和显示尺寸。可选的 `diagnostics` 为字符串映射，参与批准摘要，不决定能否执行。未知结构或关键枚举拒绝，检测过期或缺依据不得进入 READY。
- 相同请求的精确重放返回已登记内容。历史记录按当时投影核实，读取、停止、撤回及接收原动作证据不要求重新质检。主动查询须按原操作重新判定查询资格。新的写入和人工交接须满足现行媒体依据，缺失时 `next` 为 `NONE`，尝试执行会报告 `MEDIA_RECHECK_REQUIRED`。旧上传对象内容绑定包含报告摘要，重检后若不匹配不得直接复用或重新投稿。先核对原动作，符合接续条件后再批准。
- 每个异步读取或适配器返回的 Promise 必须覆盖完整借用期。Promise 子类要允许原生订阅，端口不得在结算后继续使用借入的资源。未在返回值中反映的后台工作及永不响应中断的端口超出关闭保证。整件及分片使用独立的 Uint8Array，分片只拥有选定字节。收到停止请求后，模拟器在本地接收前再次检查中断。已接收的事实不因后续中断消失。
- `SimulatedPlatform.emitBatch(events)` 一次持久登记一组模拟事件。`Host` 与 `Sender` 可实现同步 `acknowledgeBatch(events)`，仅确认这一组已持久接收且逐一匹配的原件。省略时仍逐条调用 `acknowledge`。晚到事件不在本批确认范围内。批次失败后保留原件并重新核对，不以队列暂空推断成功。

### alpha.4 的调用边界

- 根入口 `assertSharedCovers(covers: readonly Asset[]): void` 供多个目标选择封面时提前比较。调用前应分别核对当前完整报告。相同文件的可比事实冲突时抛出 `CONFLICTING_COVER`。配置及工具链相同时还比较唯一流号、方向和显示尺寸。空列表和单张没有跨项冲突。此函数不授予执行资格。
- `Host.withdraw` 和 `Host.confirmStop` 都是不可重入的同步调用。请求尚未改变授权时，宿主可用 `Refusal` 表示 `NO_APPROVAL`、`ID_CONFLICT` 或 `WRONG_SUBJECT`，不影响其他目标。结果不明时不得使用这三种拒绝。撤回结果不明或确认失败会使当前执行任期失效。先核实并重试原撤回，再调用 `recover()`。
- 借用端口和模拟接收回调直接返回同一控制器的关闭 Promise 会产生 `REENTRANT_CLOSE`。释放回调中的错误按清理报告返回。异步包装、组合 Promise 或外部事件隐藏的等待环仍须由端口实现者避免。同步端口不得返回 Promise 或 thenable。

### alpha.5 的交接与核对

- `Host.withdrawals()` 返回本次待处理项。首条确认前引擎会重建并核对命令摘要，保存独立的主体与命令快照。宿主可在确认时移除或复用条目。新追加的撤回在下一次同步或恢复处理，宿主仍必须即时禁止被撤销的动作。
- 模拟查询发现同一操作多次接收、回执与目标、主体、操作、动作或上传内容不一致时拒绝入队，报告 `LOOKUP_MISMATCH`。接收端原件损坏报告 `DAMAGED_SENDER`。一次未查到结果不解除重复保护。
- 后续步骤开始后，旧步骤的同一对象确认仍能提供版本依据。严格早于有效确认的否定保留为历史。等版本、更新版本或无法比较的否定仍进入争议，其他对象的确认不能充当依据。
- 在同一模块实例中，端口直接返回另一控制器的原始关闭 Promise 时，允许无环等待。形成闭环的最后一项等待会收到 `REENTRANT_CLOSE`，各借用独立清理。不同模块副本、组合或包装过的承诺、外部信号形成的间接依赖，仍由端口避免。

### alpha.6 批次与读取器

- `Host.withdrawals()`、`Host.inbox()`、`Sender.pending()` 同步返回连续的数组。空数组表示明确没有待处理项，离线或读取失败应抛出异常。普通错误对象、布尔值、类数组、代理数组、空洞及索引访问器均不满足约定，报 `INVALID_PORT_BATCH`。异步返回仍按异步端口错误处理。读取失败后先修复来源并完成恢复。
- `emitBatch` 及两个模拟端的 `acknowledgeBatch` 同样只接受实际数据项。成员由数组自有下标确定，可使用冻结数组。覆盖迭代器或集合方法不会更改成员。普通同步调用不改变对主机串行化、可信来源和准确进度的要求。
- 解析 `Media.open` 或 `Reader.read` 若同步触发停止，方法体不得随后启动。已取得的读取器仍须释放，尚未结束的借用仍须等待。深层调用下作用域可以延后发出中断，停止接纳立即生效。
- 模拟接收记录与原交付不符会报 `LOOKUP_MISMATCH`。批次回读与预期观察不同会报 `OBSERVATION_MISMATCH`。两者都不能作为未发送的证明。查清差异前保留原操作及待办。

### alpha.7 接收、核对与升级

- 同一封面即使没有显示尺寸，两个已知且不等价的像素宽高比也会触发 `CONFLICTING_COVER`。例如 `2:1` 与 `4:2` 等价，未测值既不推定为方形，也不能消除已知冲突。
- 终止时先禁止本轮所有借用继续接收，再派发中断。模拟适配器在实际接收前复查，独立调用保留调用方的中断原因。已接收的结果仍按原件核对。第三方端口也必须在副作用前落实终止约定。
- 本机未发出许可时，后到的拒绝仍须和此前同一动作的未决查询比较。顺序有争议时禁止继续自动执行或开启人工交接。旧记录按原样读取，接续前重核祖先依据。
- 模拟宿主发现时钟行数或已见证下限异常时返回 `CLOCK_MISMATCH`。持久化下限完整但采样时间倒退时返回 `CLOCK_ROLLBACK`。保留原件，核对存储与时间源，勿以重新授权绕过检查。

### alpha.8 缓冲中的调用和模拟结果

- 本机模拟接收前再次检查中断、撤回、执行任期和目标版本。收到 `REVOKED`、`RECOVERY_REQUIRED`、`VERSION_CONFLICT` 或中断时查回原目标。已有许可仍须核对，切勿据此重发。处理多条撤回时，首条确认失败不会重新开放其他已撤回的调用。
- `recover()` 开始时中断已经派发的旧调用。已接收的动作仍可留下有效证明。单纯重放已完成的取消，仍不应中断停止后启动的新查询。
- `Simulation.result` 可设置模拟结果。若它改变操作号、目标、主体、动作或上传对象的内容绑定，报告 `RESULT_MISMATCH`，不写接收流水。独立后续事件请用 `emit` 或 `emitBatch`。
- 旧待办与接收记录错配或同一事件指向多次接收时，可能报告 `UNVERIFIED_SOURCE` 或 `UNVERIFIED_INBOX`。先核对原件与进度，恢复可信记录后再执行恢复。不会自动重写历史证明。
- 对外部适配器，控制器仍提供中断信号。外部端口须自行处理其缓冲、接收时序及平台回执的真实性。引擎无法撤销平台已接受的请求，也无法保证另一系统与本机同时提交。

### alpha.9 模拟接收复核

- `Publisher` 仍只派发一次。内置模拟端接收前，使用新随机数再次调用 `Host.decide` 的原终审点，自动交付为 `DELIVER`，人工交接为 `DISPLAY`，查询为 `LOOKUP`。每次挑战只允许一次同步答复。宿主实现应允许重复核对同一动作，不能把核对次数当成提交次数。不会再领取或写入许可。
- 原信号、方法、完整交付内容、素材顺序和字节必须一致。可以转交等值副本。改换端口或交付可能报 `DELIVERY_MISMATCH`，再次进入同一借用报 `RECEIVER_REPLAY`，素材不符报 `MEDIA_CHANGED`。接收钩子拿到独立字节快照。在途占用随借用结束释放，后续有权查询原动作。
- 入口绑定限同一模块内由控制器派发的模拟调用。包装层应传递原信号。旧版允许脱离借用独立调用，alpha.11 起该入口关闭。alpha.9 的宿主裁决与模拟接收分开提交，下一节说明新版的本地互斥范围。
- 发现重复流水时，待办核实可能报 `UNVERIFIED_SOURCE` 或 `UNVERIFIED_INBOX`。先核对原件，不能清空待办、伪造未发送或再次投稿。若已有多条旧记录，参见[旧库检查](DATABASE.md)。

### alpha.10 接收与撤回的提交顺序

`SimulatedPlatform` 受管调用先固定材料，取得接收写权后执行原终审。宿主完成答复并确认时间进度后，再预留宿主和来源写权，持有至接收库提交。见[状态转换与事务边界](DELIVERY.md)。

| 情况 | 调用方处理 |
|---|---|
| 宿主已撤权或撤回待确认 | 原授权不再允许接收或主动查询。原操作已收到的被动证据仍需处理 |
| 撤回遇忙或返回 `REVOCATION_FAILED` | 未确认。按原请求、负载和主体重试撤回。恢复不能补造两处均未持久化的请求 |
| `CLOCK_CHANGED` 或 `EVIDENCE_CHANGED` | 终审与提交依据不一致，放弃本次接收。查回原操作，核对时间和待办 |
| `UNCOORDINATED_RECEIVER` 或 `RECEIVER_MISMATCH` | 没有唯一可用的本地裁决或接收器错配。检查模拟器组合。不能重投已许可操作 |

受管内置模拟器要求同一模块实例的 `SimulatedHost`，其 `decide` 包装层只能按原对象转交一次挑战。使用内置平台作为发送方时须绑定同一实例。自定义发送方必须保证其证据快照在本次交付期间有效。只实现通用 Host 答复、复制挑战、把同一挑战交给两个宿主，均无法授权内置平台落库。独立调用模拟器的变化见下一节。自定义适配器仍须自行定义其交付边界。

`PERMIT`、`HANDOFF` 只限制重复调用。接收后丢答复、确认失败或撤回时，先按原操作核实。仅在有查询资格时主动查询。不能从异常、停止或一次空查询推断未提交。

### alpha.11 升级注意事项

- 通过 `Publisher.run`、`beginHandoff`、`reconcile` 发起动作。模拟器的 `perform`、`handoff`、`lookup` 只接收本轮派发的原始信号。直接调用、换信号或借用失效会被拒绝。已中断信号先报告中断原因。其余无有效借用的调用报 `DELIVERY_MISMATCH`。同一借用再次使用、已有流水再次写入均报 `RECEIVER_REPLAY`。
- 必须保留原 `SimulatedHost` 实例。可包装其方法，不可用其他对象冒充宿主转交终审。内置宿主在派发和接收时分别复核，可能增加同步监督、时钟及身份检查次数。端口应可重复读取当前值。使用自定义宿主与自定义适配器时，交付保证取决于双方实现。
- 已有观察仍走 `emit`、`emitBatch` 或正常证据同步。被动核实不需要发起主动查询。即使交付返回失败，已签发许可也不可重用。保留旧流水和回执供核对，从 α10 到 α11 表结构不变。α12 的升级另见[数据库说明](DATABASE.md)。
