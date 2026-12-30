# Ecpan 官方连接器内部契约

## 目录边界

- `src/provider/`：CDP/JSSDK、会话与历史、消息规范化、附件、串行发送、持久 cursor 的 Provider 接口。
- `src/official/`：Satori Adapter、平台注册、安全创建、每聊路由、最终输出和官方 cursor store。
- `src/client/`：插件详情页的本机接入面板；复用官方 `remote.imConnector`，不新增 Host Remote。
- `test/`：全部默认使用 fake channel/provider/store，不访问真实 9222。

## Provider

`createEcpanProvider(options)` 返回：

- `start()` / `close()` / `identity` / `status()`；
- `listConversations()`、`readHistory()`、`readMessage()`、`searchContacts()`；
- `sendMessage({ target, text, attachments, requestId, signal })`。

`onMessage` 成功且 cursor 持久化后才推进锚点。写失败保留旧锚点，重投由官方 IM/memo 去重。`latest` 对新聊天不回放旧历史，已有锚点用于停机补收；`startup` 使用有界启动窗口。账号不匹配时拒绝读写。

Provider 回执为 `sent / failed / unknown / partial`。已有确认前缀后发生失败或未知结果时为 partial，并保留全部 providerMessageIds。附件仅在 Provider 层安全暂存，core prepare/upload 不产生平台消息。

## 官方适配

- `ImConnectorPlatform`：`id='ecpan'`，提供 options、EcpanAdapter、satoriId、adapterConfig、provision、check。
- 本地身份映射：`appId=local-<sha256(origin + NUL + accountId) 前24位>`；secret 为版本化 JSON，真实 UID 只在 Host 凭据中。
- provision 不返回 owner；Bots 页不接触原始 UID/Cookie。
- `SafeImConnector` 继承官方 ImConnector，仅对 ecpan 的 create/provision 强制 `enabled:false`、合法非空 chats、空 users、admitOwner=false。`update` 同样对 ecpan 重新套用该白名单校验（官方 update 只做 schema 校验，Bots 页"所有人"会提交空 chats，必须 Host 侧拒绝）；记录本身的 chats 不安全时 update 失败关闭。其他平台原样委托。
- `cordis.patch.yml` 禁用官方原 im-connector 行，另插入 SafeImConnector 行。官方 IM bundle 提供 Host、Bots UI、HTTP、Satori、markdown 与 slash commands。
- Satori 内部资源路由按稳定 bot.id 注册，不按 Cordis 代理对象身份；URL 按稳定消息 ID 复用，释放按实例防止旧 HMR 误删新实例。
- 上传使用 `createResourceFetcher` 的有界读取：图片 10 MiB、文件 120 MiB、120 秒超时、禁止重定向；inline 在解码前检查编码长度。
- Provider partial 转为官方 `PartialSendError`，confirmed parts、cause、receipt 和 handle.state 均保留；`idempotentSend=false`，未知/部分结果不自动重发。

## 会话与输出

仅处理 ecpan、addressed、已配置 dispatch 且非自身的消息。每个聊天使用 `conversation:<chat.key>`，同聊天复用、跨聊天隔离；重复消息由 `deliveredTo` 返回原代际。组合变化以 expectedGeneration 重置当前聊天。

默认输出为 `ecpan-final-text`，仅在回合 done 时发布一次非空助手 markdown。显式 `output:'none'` 或自定义 renderer 不被覆盖。官方 slash commands 始终位于 waterfall 前部。

## memo 侧车

`src/official/memo.mjs` 挂 `ctx.on('satori/receive')`，**不**挂 `im/message`：与接纳判定并行（未被 `access.chats` 容纳的聊天、群内非 @ 消息同样采集），且由 `bot.receive` 在 ACK 前 await。

- 监听器**永不抛**：`parallel` 中 reject 会使 `bot.receive` 失败并影响 ACK，全部异常转 `logger.warn`。
- 只采本平台（`session.bot.platform === 'ecpan'`）且 `session.type === 'message'` 的帧，读 `session.raw`（归一化前的 provider 消息）。
- 排除 `raw.senderIsBot`、`session.message.sender.isBot`、`raw.progressNotice`。普通群消息照采，DTO 以 `memoEligible:false` 表达「不建待办」。
- 按 chat 串行（自建队列），跨 chat 并行；`handle()` 在写库完成后才 resolve。
- botId 取连接器 bot 记录 id（`listBots()` 的 `botId`），由 `satoriId → id` 解析；解析不到则告警跳过，不臆造归属。
- `memo.status()` → `{ version, available, counter:'global'|'meta'|null, capturedCount, storedCount, lastError? }`，**永不抛**；单元打不开时 `available:false` + `lastError`，`memo.list`/`memo.ack` 以 `ecpan-memo-unavailable` 拒绝并在 `error.reason` 带上同一原因。这是「没有消息」与「采集被关掉」的唯一可观测区分点。

## memo 存储

`src/official/memo-store.mjs` 的 `ecpan_memo` 域三张业务表 + 两个游标落点：

| 表 | 键 | 作用 |
|---|---|---|
| `memo` | sha256(bot\0chat\0messageId) | 出门箱；`seq` 来自单调计数，删除不回退 |
| `ack` | sha256(bot\0consumer) | 每消费方独立游标，只前进 |
| `fence` | sha256(sourceMessageKey) | 删除围栏；与插入共用同一写链 |
| `meta` | `seq` | 游标的表内落点：后端无可用 `global` 时用它，否则每跳也同步写一份 |

游标取值恒为 `max(meta, global)`，每跳先写 `meta` 再写 `global`（`global` 运行期失败自动翻转到 `meta`），因此后端能力切换或降级都不会让 `seq` 回退。装载时 `materialize()` 会把两个落点收敛到当前值并显式写一次 `global`，使空单元也落盘、只读介质在加载期失败。

**已知且不可达的残余**：介质里「已有 `memo` 行、但既无 `meta` 也无 `global`」时会从 1 重新计数。任何已发布版本都产生不了这种形状（0.1.8 无 memo；0.1.9 起每跳先写 `meta`），故不为此加自动播种逻辑；若将来要关闭该理论窗口，可在 `materialize` 发现两落点皆空时用行内 `max(seq)` 播种。

- 键必须匹配 `[a-zA-Z0-9_-]+`（per-record 后端把键当路径段），故用哈希键，原始 id 留在记录里。
- storageDomain 无跨表事务：`record()` 的围栏检查与插入、`fence()` 的围栏写入与删除，都在 `#serial` 单写链内完成；`readPage` 额外过滤已成围栏的行，覆盖「围栏已写、删除未完成」的崩溃窗口。
- **游标：global 优先 / meta 兜底 / 双写取 max。** 打开时探测 `global.get/set`（缺失、抛错、`set` 未实现都算不可用）→ 可用则落点 `global`，否则落点 `meta`；每跳**先写 meta 再写 global**，取值恒为 `max(meta, global)`；打开时 `materialize()` 把两个落点收敛到同一值（旧单元只写了 `global` 时不会把 `meta` 播成 0）。因此后端升级或降级导致落点切换时 **seq 不可能回退、也不可能复用**。`ack` 的上界用同一个 `#counterValue()`，与写入侧同源。
- 先记计数再写记录（崩溃只留空洞、不重号），**禁止**复用官方 `im_messages.seq`；无 ack 行且未显式给 `afterSeq` 时抛 `ecpan-memo-cursor-required`，绝不默认从 `max(seq)` 起。
- `ECPAN_MEMO_DOMAIN.version` 恒为 1，不设 `compatibleVersions`：本轮只**新增** `meta` 表、不改既有表与记录形状，属于兼容扩展（旧单元用 3 表 + global 打开时，第四表按空表加载、`materialize()` 收敛计数）。
- **装载期写盘（已接受的设计代价）**：`materialize()` 每次装载都会显式重写一次 `global`（值不变），换来两件事——未写入过的空单元在磁盘上可见、只读或错路由介质在**加载期**就失败而不是等到第一条消息。
- **RESIDUAL（已评定为不可达，不修）**：若介质里**已有 `memo` 行**、却**既无 `meta.seq` 也无可用 `global`**，两个落点都读作 0，第一条新记录的 `seq` 会从 1 开始并与已有行重叠。任何已发布形态都产生不出这个组合：0.1.9 之前没有 `meta` 表但有 `global`（种子走 global 分支），0.1.10 起 `materialize()` 在装载时就收敛两个落点、且每跳恒先写 `meta`。若要彻底关闭，可在 `materialize()` 发现两落点皆空时用行内 `max(seq)` 播种（约 3 行），本轮按 @coordinator 裁决不做。

## 共享客户端 `ctx.ecpanClient`

`src/official/client-service.mjs` 把**已经存在的那一条**连接交给其他插件，自身不建立任何 CDP 连接、不写任何 page binding。它在 `registerEcpanMessaging` 的同一个 `inject(['storageDomain'])` 作用域内 `provide('ecpanClient')`，与 `ecpanMessaging` 同生命周期。

| 成员 | 语义 |
|---|---|
| `list()` | `[{ botId, satoriId, status }]`，只列 adapter 已发布 provider 且有连接器 bot 记录映射的实例 |
| `get(botId)` | `{ botId, satoriId, identity, status, channel, provider }`；未连接/未列出/非 ecpan/非法 id 一律 `null`，**绝不因缺失而开连接** |
| `subscribe(botId, listener)` | 返回同步 cancel；本地 fan-out |
| `status()` | `{ contractVersion, count, ready, bots }` |

- `channel` 是**受限代理**：只放行 14 个只读/发送方法 —— 邮件 `findSession`、`getSessionList`、`getMessageList`、`sendText`、`sendImage`、`sendFile`；目录 `searchUsers`、`searchGroups`、`userInfo`、`groupInfo`；身份与健康 `readIdentity`、`isSupported`；资源 `readPageResource`、`downloadFile`。后四类是为让迁入的旧 runtime 行为不降级而加的（`isSupported` 是它自己的 fail-closed 健康检查，被 `typeof` 守卫，缺失会静默跳过检查；其余三类是它读附件体、解析群组的唯一途径），四者都只是在**已连接的页面**上做读操作，不连接、不订阅、不绑定、不拆连接。`connect/start/stop/close/onMessage/addBinding` 调用即抛 `ecpan-client-forbidden`（不是 `undefined`，避免"看起来支持却什么都没做"）；其余成员读作 `undefined`；代理整体只读。
- `provider` 是**只读代理**：`identity` + `listConversations`、`readHistory`、`readMessage`、`searchContacts`；`sendMessage` 拒绝，防止绕过 `ecpanMessaging` 的目标账本另开一条发送路径。
- channel 来自 `provider-registry` 的 `channel(key)`，由 `adapter.createProvider()` 通过 provider 的既有 `channelFactory` 缝捕获**同一个** handle；断开/连接失败/排干时清空，因此代理不会把已关闭的 page session 交给调用方。
- `subscribe()` 每个 channel 只调用一次 `onMessage`：一个消费方取消只删自己的 listener，页面恒为一条绑定。
- **已知限制**：adapter 重连后 `channel` 会换成新 handle，但只有在下一次 `subscribe()` 调用时才把旧 listener 迁过去；在这之前既有 listener 挂在已关闭的 channel 上。消费方若依赖重连后的消息，应在自己的重连钩子里重新 `subscribe()`。
- 插件卸载只摘自己的 listener，绝不 `close()` channel/provider：官方 IM 路径不能因为别的插件被卸载而断掉。

## 兼容层

旧 `@xmanrui/dsh-im` 的 memo、rdmgmt、ecpanCloud 保持原接口。官方存在启用的 ecpan bot 时，旧 AI 的启动/切换以 `ecpan-official-ai-owner` 拒绝，在 Harness/CDP 之前发生。官方停用时旧 AI 才能由用户显式恢复。

## policy 准入（0.2.0，跨包契约 v1）

对端 `@tigaly/dsh-ecpan-policy@0.2.0` 是同一契约的另一半，两包必须成对发布；接口以本文件与策略包的跨包契约 v1 为准。

- **唯一权威**：`ctx.ecpanPolicy` 具备 admission contract v1（`admission === true`、`admissionContractVersion === 1`、`typeof admissionSnapshot === 'function'`、`typeof onChange === 'function'`）时，connector 的 `ecpanPolicyMode = 'policy'`，入站准入只由 `admissionSnapshot().records` 派生的官方 source 决定；官方 `access.chats` 被忽略但仍经 `secureEcpanAccess` 校验非空合法。
- **准入语义**：`src/official/policy-admission.mjs` 的 `policySourcesForBot(bot, records)` 是纯函数。chatKey 必须恰好两段且首段等于 `bot.satoriId`，chatId 必须匹配 `POLICY_CHAT_ID_PATTERN`（`u…` 直聊 / `g…` 群）；直聊与群 allowlist 需要非空 `users`（裸 `sender.id`，原样保留不去前缀），仅群 `mode:'open'` 生成 `users: []`；空名单/损坏/跨 bot/重复 chatKey 一律跳过。`freeResponse`/`steerRequiresCommand`/`privateOnlyCommands`/`canExecuteCommands` 不参与准入。
- **source 字段**：`id = im-connector:<botId>|policy|<chatId>`，`bot = bot.satoriId`，`chats:[chatId]`，`users` 去重保序，`writable = bot.access.writable === true`，`store:'all'` 显式携带；`dispatch` 仅在 `bot.access.dispatch !== undefined` 时携带，深拷贝全部字段并将省略的 `output` 归一为 `ecpan-final-text`（显式值透传）。一次全量 reconcile 先 `entry.withdraw()` 同步撤销该 bot 全部旧 source，再提供新 source；单条 `provide` 抛错只拒绝该聊天。policy 模式派生为空时 `entry.withdraw` 为 no-op 函数，绝不回落官方 source。
- **生命周期**：`SafeImConnector` 实例字段 `ecpanPolicyMode: 'legacy' | 'pending' | 'policy'`（初始 `legacy`，单独装载保持官方行为）与 `ecpanPolicyGate`。方法 `holdEcpanAdmissionPending()`、`installEcpanPolicyGate(gate)`、`clearEcpanPolicyGate(fallback = 'legacy')`、`enableEcpanLegacyFallback()`、`refreshEcpanAdmission()`、覆盖的 `provideSource(entry)`。`refreshEcpanAdmission` 同步遍历全部 ecpan entry、防重入（嵌套调用在当前轮后补跑一轮）、绝不外抛。`install` 校验 `gate.version === 1` 及 `snapshot`/`onChange` 为函数，不合法抛 `ImConnectorError('configuration', 'Invalid Ecpan policy admission gate.')`；重复安装先退订旧 gate；`onChange` 订阅抛错时清空 gate、置 `pending` 并撤销全部 ecpan source。
- **启动顺序**：`apply()` 第一步 `holdEcpanAdmissionPending?.()`（在 `registerPlatform` 与 adapter 启动之前撤销官方 source）→ `registerEcpanPolicyAdmission(ctx)`（同步、不 await）→ `registerEcpanMessaging`。`registerEcpanPolicyAdmission` 在服务缺席时按 `detectPolicyPackage()`（`createRequire(import.meta.url).resolve('@tigaly/dsh-ecpan-policy/package.json')`，结果缓存）区分：未安装 → `enableEcpanLegacyFallback()`；已安装 → 保持 `pending`。服务出现且能力齐备 → 安装 gate；旧版/缺任一能力 → 回退 `legacy` 并 warn；安装抛错 → 保持 `pending` 并 warn。`ctx.inject(['ecpanPolicy'], ...)` 的 scope disposer 执行 `clearEcpanPolicyGate('legacy')` 并重置已评估对象，使服务重载后可重新评估。
- **失败关闭**：`snapshot()` 抛错、返回非 v1 或 `records` 非数组 → 该 bot 本轮 `records = []`（撤销全部 ecpan source、不回落 legacy）；`revision` 非安全整数时日志记 `null`。
- **source id 兼容**：`router.mjs` 的 `rawDispatchOf` 用 `isConnectorSourceId(bot.id, event.source.id)` 同时识别旧 `im-connector:<botId>` 与新的 `im-connector:<botId>|policy|<chatId>`（且不误匹配其他 bot），从而仍从 `bot.access.dispatch` 读取原始 `output`（省略 → `ecpan-final-text`）。policy 侧 `handler.mjs` 的 `rawDispatchOf` 由该包按同一规则内联实现。
- **日志**：`SafeImConnector` 在每次 `provideSource` 完成后按 bot 输出一行（行内容与上次相同则省略）到 `logger.info('[ecpan-policy-gate] %s', json)`：`{"bot":"<botId>","mode":"policy|pending|legacy","revision":<int|null>,"sources":[{"id":"…","chat":"<chatId>|*","users":<count|-1>,"output":"<renderer>|null","writable":true,"store":"all"}]}`；`sources` 按 id 升序，`users:-1` 表示空 users（群 open / legacy），`output:null` 表示 source 无 `dispatch`，`revision` 仅 policy 模式有值。告警统一前缀 `[ecpan-policy-gate]`；不得输出 secret、prompt、消息正文或 user id 列表。
- **版本配对**：connector 0.2.0 与 policy 0.2.0 成对发布；policy 的 `status().connectorGate` 通过 `ctx.get('imConnector')` 是否存在 `installEcpanPolicyGate` 判定 `supported/unsupported/absent`。connector 不静态 import policy，仅运行时 `detectPolicyPackage` 正探测。

## 验证约束

依赖与中间产物仅写隔离卷。真实 CDP、真实消息和 profile 启停由主 agent 统一协调。所有不支持能力必须明确失败，不得伪造回执或静默成功。
