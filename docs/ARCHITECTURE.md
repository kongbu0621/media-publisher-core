# media-publisher-core · 架构

**按目标可靠提交与结果核对**　｜　v0.1 设计草案，待实现和验证

单进程写本地 SQLite。引擎在事务内写调用、计划快照、目标和事件。可调用 media-platform-specs 复核规则，使用 async-resource-scope 管理单次运行资源。输入使用值对象，禁止导入上层视图或检测器实现。

| 操作 | 前置与后置条件 |
|---|---|
| `plan(input)` | 无外部写入。生成逐目标判断、规范化快照和摘要 |
| `confirm(requestId, digest, approval)` | 从受信端口核验权限和计划。相同请求重放返回原结果，摘要不同则冲突。一个事务登记目标 |
| `run(targetId)` | 复核主体、证据、授权、版本和占用。先提交动作意图再做一次外部调用，另一个事务记录结果 |
| `get / reconcile` | 前者读本地，后者只查询原操作，不能产生上传、保存、提交或删除 |
| `cancel` | 未开始可取消。已开始只停止后续动作，保留核对能力，迟到证据照录 |

建议的存储键包括 `requests(requestId PK, payloadDigest, batchId)`、`targets(id PK, batchId, accountKey, assetHash, state, version)`、`guards(platform, accountKey, assetHash, ownerTarget)`、`actions(opId PK, targetId, attempt, step, partId, status)`、`events(seq PK, targetId, opId, evidenceRef)`。guard 前三列组合唯一，动作的目标、尝试、步骤和非空分片号组合唯一。每个目标保留完整冻结快照，平台身份不可用显示名代替。人工交接同样受防重复保护。

适配器按 `describe / checkIdentity / perform / lookup` 注入。能力证据决定可启用的步骤。无法查证时保留 UNKNOWN。手工报告保留来源。账号与本次动作的可信关联及已发布事实缺一不可。
