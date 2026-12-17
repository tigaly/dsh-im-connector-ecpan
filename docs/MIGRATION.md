# 云空间能力迁移到官方 IM 架构 — 决策与实施计划

> 依据：`N:\ecpan-migration-audit\{policy,messaging,cloud,provider}.md` 四份只读审计（含独立复核）。
> 基线：DSH 0.3.0-rc.1 / Cordis 4.2；连接器 0.1.2；旧兼容层 `@xmanrui/dsh-im@5.10.0-ecpan.2`；研发工作台 `D:\pi\dsh-rdmgmt`。
> 本文件只记录**已核证的事实**与**已定决策**，未决项单列 §8。

## 1. 现状（已实证）

- 生产同时装载两套云空间实现：新连接器（官方 IM 平台 `ecpan`，bot `bot-08e196aa97c5`，enabled）与旧兼容层（`inboundMode: "memo"`）。旧侧在 memo 模式下**仍建立完整 CDP 连接与 JSSDK 订阅**（`ecpan-runtime.mjs:689-704,737`），换来的能力是 memo / rdmgmt / ecpanCloud。
- 双游标有磁盘铁证：两侧游标域在同一秒被推进，123 个 chat 同时跟踪、19 个已分叉，方向恒为「新在前」（`provider.md` §6.2，13:09 与 13:18 两次复算一致）。
- 页内全局键互踩（`__dshEcpanSubscription<n>` 双方都从 1 起，后装者 `bus.off` 先装者）——**已在 0.1.2 消除**，线上 9222 只读实证：同页并存 `__dshEcpanSubscription2` 与 `__dshEcpanConnectorSubscription1`。
- 官方 `SafeImConnector` 原先只覆盖 create/provision，`update` 仅 schema 校验 ⇒ Bots 页「所有人」可把 chats 写成 `[]`（官方空数组 = 接纳全部）。**已在 0.1.1 闭环**（update 复用 `secureEcpanAccess`，存量记录不安全时失败关闭）。
- 官方 `ctx.im.send` 要求 chat 已有入站记录（`send.ts:331-337`；写记录只有入站 `intake.ts:528-529` 与发送成功后 `intake.ts:289`）⇒ **无法向从未来信的人主动发第一条**。日报催报正属此类。
- 新连接器目前**不 provide 任何服务**、不调用 `ctx.im.send`；rdmgmt 只能吃旧 `ctx.dshIm`。

## 2. 目标架构（决策）

保持**一个进程内一套 CDP 连接**是硬约束；据此确定包边界，而不是先抽通用包再迁移：

```
官方 IM Host（@deepseek-ai/dsh-im / imConnector）
   ├── 连接器 @xmanrui/dsh-im-connector-ecpan（平台 adapter + 唯一 provider 实例）
   │      ├── src/provider/*         单连接、单订阅、每 chat 发送队列、游标
   │      ├── src/official/*         adapter / router / output / safe-connector
   │      └── src/official/messaging.mjs   ★新增：ecpanMessaging 服务（复用同一 provider）
   │      └── src/official/memo.mjs        ★新增：satori/receive 侧车（不新建连接）
   ├── @xmanrui/dsh-ecpan-policy（独立包）  prepend im/message：逐聊天命令权限、群免 @、steer 门槛
   └── @xmanrui/dsh-ecpan-cloud（独立包，P3） 云内容：复用连接器导出的客户端句柄，不新建连接
```

决策要点：

1. **ecpanMessaging 放在连接器包内**，不新建 `@xmanrui/ecpan-client`。理由：新包会带来第三条 CDP 连接（旧 runtime + connector + client），在旧 runtime 下线前反而放大风险。等连接器自身完成「单连接服务化」后，再按需抽出共享客户端；届时时序是「先迁连接器 → 再迁旧 runtime」，不是反过来。
2. 云内容不塞进 IM 平台层：它是账号/内容能力，挂 connector 插件层思路（审计 §4.3），P3 独立包，复用连接器导出的客户端句柄。
3. 白名单/命令权限**不能**落 platform hooks（官方 7 个扩展点都不碰接纳与命令）；只能走 `access`（一次 update）+ 独立 `im/message` 策略插件。
4. 群白名单空值语义：官方空数组 = 全接纳，旧侧空数组 = 全拒绝。迁移脚本必须 fail-closed：空 chats 整份失败，绝不部分写入。

## 3. ecpanMessaging v1 契约（最小面）

服务名 `ctx.ecpanMessaging`，`contractVersion: 1`、`receiptVersion: 1`、`memo.version: 1`。

| 方法 | 返回 | 说明 |
|---|---|---|
| `listBots()` | `Array<{botId, channel:'ecpan', satoriId, state}>` | 来自 `ctx.imConnector.list()`，platform=ecpan |
| `listTargets(botId)` | `Array<Target>` | **只透数组**（旧门面剥包）；来源：本地目标账本 |
| `resolveTarget({personId?, name?})` | `{status:'unique'|'ambiguous'|'unmatched'|'unavailable', target?, candidates, botId?}` | 通讯录 must `complete && !hasMore` |
| `createTarget(botId, {targetId,name,kind:'user',route:{chatId}})` | `Target` | 冲突抛 `target-conflict`；不按 ID 猜 |
| `sendText(botId, targetId, text, {format, signal, idempotencyKey})` | `{sent:true, receipt?}` | 原生直发（`allowNewSession`），必带幂等键 |
| `sendAttachments(botId, targetId, {text, attachments, requestId, signal})` | `{sent:true, receipt}` | **直接投影 `provider.sendMessage()` 的返回值**——它 resolve 的就是 receipt 本体（`provider.mjs:884-921` → `#performSend` → `sendReceipt`），不是 `{receipt}` 包装；逐分片/逐附件 `verifiedInHistory` 已由 provider 回读校验，形状与 rdmgmt `confirmedMediaReceipt` 逐字段吻合，但 **`botId`/`targetId` 要由 messaging 补**；`text` 无文本时必须严格 `null` |
| `getReceipt(operationId)` | `Receipt \| null` | 对账/人工核查 |
| `listRecentMessages(botId, chatId, {count})` | `{messages}` | 仅限已拥有目标；不产生发送 |
| `searchContacts(botId, keyword)` / `searchContactsDetailed` | 通讯录 | 直接复用 `provider/contacts.mjs` |
| `memo.list({botId,consumer,afterSeq,limit})` / `memo.ack` | `{items,nextSeq,hasMore}` / ack | DTO **25** 个公开字段 1:1（实测，原稿误记 26），consumer 独立游标；采集比旧侧更宽（人类消息全入库，`memoEligible:false` 表达不建待办），retention 留 P2 |

不变量（缺一即 rdmgmt 判 `OUTCOME_UNKNOWN`，日报全废）：

- 返回外壳保留 `{sent:true}`，内层 `receipt.outcome ∈ {sent,failed,unknown,partial}`（`partial` 是 provider 原生第四值，只随失败路径的 `error.receipt` 出现）；`error.partial = providerMessageIds.length > 0`。
- `receipt` 必须含 `version/receiptId/requestId/channel/botId/targetId/conversationId/outcome/messageId/providerMessageIds/startedAt/completedAt`；**`text` 与 `attachments[]` 只在媒体发送时出现**（纯文本回执没有这两个键；有附件但无文本时 `text` 为 `null`），附件项含 `verifiedInHistory`。
- 发送前先落 `pending(operationId)`，未知结果**不自动重发**；同 id 异参 → `conflict`。
- 错误码保留 `send-result-unknown`、`ecpan-send-unconfirmed`、`ecpan-send-in-progress`（rdmgmt 用它们判「不要重试」）。

**通道定位（阶段一）**：`ecpanMessaging` 的下行是 provider 原生直发，**不经过** `ctx.im.send`，因此**不会**写入 `im_messages`、**不会**产生 `im_chat` 记录（`announce()` 只在 sender 路径触发）。这意味着：直发成功后该目标对 `ctx.im.send` **仍是不可寻址**——阶段一是「单向广播 + 自建回执」，不要据此认为官方主动发送已打通。官方路径要打通，需上游提供 chat 登记入口（`ImApi` 目前只有只读 `chat()`，`touchChat` 是内部方法），属 P4 之后的上游议题。

**授权模型（决策，回应 K11）**：provider 发送链**没有任何接纳/白名单判断**（`provider.mjs:884-922` 只做就绪/身份/参数校验，`#performSend` 直接调 channel），所以「原生直发」有能力向任意 chat 发消息。若直接对外暴露，等于开出一条绕过 `access` 与 `writable` 的通道。定案：

1. **入站接纳与出站寻址是两个轴**。`access.chats` 只管「谁能触发 AI」；出站寻址以**目标账本**为准（`createTarget` 是唯一登记入口，必须由人工在工作台发起，记录创建者与时间）。不要求目标 chat ∈ `access.chats`——否则日报催报（收件人从未来信）全废，这与旧语义也一致（旧 `allowedSenderIds` 同样只约束入站）。
2. 对外接口**只接受 targetId**，不接受裸 chatId，也**不得**在发送时自动创建目标。
3. 审计字段：每次发送落账本记 `requestId/botId/targetId/operationId/startedAt/completedAt`；`createTarget` 记 `createdAt`（+ 可选 `origin` 字符串）。**不设 `caller` 字段**——`ctx.ecpanMessaging` 是插件级单例，Cordis 在这一层不携带调用者身份，硬造一个恒同值或调用方自报的 `caller` 只是伪审计；`origin` 明确标注为「调用方自报、不用于授权」。
4. 可选严格模式 `requireAdmittedChat`（默认 `false`）：置真时目标 chat 必须在 `access.chats` 内。文档写明默认豁免的原因。
5. v1 只支持 `u*` 直接单聊；`g*` 群发返回 `capability-unavailable`（未实现），不得静默当单聊发。
6. 「谁调用谁就能发」的残余风险由「目标账本 + 草稿审批」承担；任何新增调用方都必须先建目标、走审批，不得绕过。

## 4. memo 侧车（决策）

挂 `ctx.on('satori/receive')`，不挂 `im/message`：

- 与接纳判定**并行** ⇒ 「不依赖接纳结果」（未被任何规则接纳的聊天也采集，强于旧侧）；
- 严格先于平台 ACK（`bot.ts:992-995` await 全部监听器后才 dispatch）；
- 硬约束：**永不抛**（parallel 中 reject 会挂掉 receive/ACK）、按 `(bot,chat,messageId)` `ON CONFLICT DO NOTHING`、排除 `sender.isBot` 与 `raw.progressNotice`、per-chat 串行；
- 游标必须用**自建单调 seq**，禁止用官方 `im_messages.seq`（`maxRecords` 10000/30 天淘汰 + 含出站消息）；
- 无 ack 行时禁止默认从 `max(seq)` 起（换库即静默丢历史）→ 首次必须显式 `afterSeq`。

## 5. 分阶段计划

| 阶段 | 内容 | 验收依据 |
|---|---|---|
| **P0（已完成）** | ① 0.1.1 `update` fail-closed；② 0.1.2 页内键命名空间；③ 文档与 tgz 交付 | 132/132、133/133、线上 9222 实证 |
| **P0'（进行中）** | 迁移脚本 fail-closed（旧白名单 → access，空/非法整份失败）；`allowNewSession` 原生直发 + pending 账本（ecpanMessaging 前置） | policy A1/A2/A21；messaging MC-02/03/10/23/24 |
| **P1** | `src/official/messaging.mjs`：目标账本、通讯录解析、sendText/sendAttachments、回执、历史 | messaging MC-01…MC-28 |
| **P1** | `src/official/memo.mjs`：satori/receive 侧车 + DTO 投影 + ack + fence | messaging MC-15…MC-22 |
| **P2** | rdmgmt 切换：8 处能力探测 + 13 个调用点 → `ctx.ecpanMessaging`（保留旧门面回退开关）；旧 bot 设 `inboundMode:'ai'` 或停用，消除双消费 | messaging MC-25/26/27；policy K9 |
| **P2（切换前置）** | **目标账本一次性迁移**：旧目标在通道 workspace 文档（`integrations/dsh-ecpan/workspaces.json` → 8 条 `kind:'user'`，形状与新账本同形），需逐条灌入 + **旧 botId(`ecpan_<hash>`) ↔ 新 botId(`bot-<hex>`)/satoriId 映射** + 逐元素等价校验。漏做的表现是 `RDMGMT_IM_TARGET_REQUIRED`，已审批草稿与每日催报静默停发 | messaging MC-32/MC-33；先跑再开自动投递 |
| **P2** | `@xmanrui/dsh-ecpan-policy`：逐聊天命令权限、群免 @、steer 门槛 + 管理 UI 扩展 | policy A6/A7/A10–A17/A20 |
| **P3** | `@xmanrui/dsh-ecpan-cloud`：个人/群组空间、知识库、协作文档、WPS、Grant/Audit、账号代际（`accountEpoch` + `connectionGeneration` 双轨，命名以 §6 为准） | cloud A–G 47 条 |
| **P4** | 全量回归后移除旧 `EcpanRuntime`，只保留一个连接所有者 | 全矩阵 + 回滚演练 |

## 6. 风险登记（迁移期必须处理）

| ID | 风险 | 缓解 |
|---|---|---|
| R1 | 双消费：旧 runtime 与 memo 侧车各写一库，rdmgmt 可能双开日报 | 切换时旧 bot 设 `inboundMode:'ai'` 或停用；rdmgmt 只认一个 botId |
| R2 | 双发：官方 operationId 只护同 id，原生直发无 im_receipts | 自有 pending 账本 + 必填幂等键；未知不重试 |
| R3 | 游标回退/淘汰 | 自建单调 seq；首次显式 afterSeq |
| R4 | 日报账期重复 | 切换窗口选 00:00–08:00；保留草稿表与 attempt 语义；先只读对账 |
| R5 | 停机补收缺失 | 切换前记录旧 acked_seq/max(seq)，切后显式补收 |
| R6 | 8 处 typeof 静默降级 | 启动自检输出缺失方法名 |
| R7 | 旧 memo 直发**无任何互斥**（media 是拒绝式互斥，非队列） | 迁移期页级发送锁；P1 统一发送队列 |
| R8 | 官方无 verifiedInHistory | 发送后回读历史自证 |
| K7 | 群消息默认全量入库 | 群 source 显式定 `store`（与「免 @」需求冲突，需取舍） |
| 代际 | 一个整数同时承担「连接新鲜度」与「账号纪元」：每次 connect 都 bump（`ecpan-runtime.mjs:717`），而 Grant 严格相等绑定且不可 patch（`grants.mjs:246,383,397-398`）⇒ 任何重连/HMR 令全部 Grant 失效；Grant 又**不含账号标识**（`grants.mjs:179-190` 无 `cloudSubject`），双实现还会撞号。且 cloud 的 `authorize()` 把 `accountGeneration` 当**授权输入**（`cloud/service.mjs:489,504-505`）⇒ 该字段必须由连接层唯一产出、授权层只消费，两侧不得各自计算 | P3 定案：① 持久化 `{accountEpoch, epochAccountId}` 二元组，**全局单调递增**，仅当签名账号与基线不同才 +1（按账号分键会让 A→B→A 复活旧 Grant，禁止）；② `connectionGeneration` 每次 connect +1，只用于 handle/缓存/在途失效，**永不进入 Grant**；③ Grant 增加 `cloudSubject` 做精确匹配（纵深防御 + 诊断），但**不放进 `updateGrant` 的 patch 白名单**；④ 老 Grant 置 `enabled:false` + `needs-account-confirmation`，**不用当前账号回填**；⑤ `accountEpoch` 只由连接层产出，云端插件不得自行持有第二份计数器 |

## 7. 明确不做

- 把旧「开放模式」迁成官方空 `chats`（等于把 fail-closed 默认改成 fail-open）。
- 把白名单/命令权限塞进 `platform.options`（schema 拒绝未知键，且语义错位）。
- 把云内容塞进 IM 平台层或 Satori adapter。
- 在旧 runtime 下线前新建第三个 CDP 客户端包。

## 8. 未决（需真机/探针）

1. `ctx.connectorAccounts` 的注册 API（本 profile 未安装 `dsh-client-ui-connector-account`）——P3 前用一次真实 Cordis 探针确认，不臆造 API 名。
2. `session-commands` 的 `passthrough` 能否覆盖旧 `/model /preset /workspace`——在启用 IM 的会话执行 `/help` 观察。
3. 群 `store:'addressed'` 与 ecpan 路由的兼容性、`replyMode` 的 `quote.sender` 判定。
4. 真实双消费者并发发送的表现（页级锁是否足够）。
5. **P3 验收硬项（与审计报告冲突时以本节为准）**：必须包含「A→B→A 不得复活旧 Grant」用例——A 签发 → 切 B（A 的 Grant 被拒）→ 切回 A → 用最初 A 的 Grant 调用，判据是错误码 `GRANT_ACCOUNT_CHANGED`，**不是「epoch 值不同」**（后者按账号分键的实现也会通过）。该用例与 cloud 侧 `D8` 是同一条不变量的两层断言，不是两份独立证据。`provider.md` 若仍有「按账号分键」的表述，以 MIGRATION §6 的全局单调二元组为准。

## 9. 发布记录

| 版本 | 内容 | tgz sha256 |
|---|---|---|
| 0.1.1 | `SafeImConnector.update` 对 ecpan 复用白名单硬化（堵 Bots 页「所有人」fail-open） | — |
| 0.1.2 | 页内全局键命名空间（`__dshEcpanConnector*`），消除与旧包互踩 | — |
| 0.1.3 | 页内订阅 owner token + 每实例 binding 名（跨包/同包重载/反向 install 三种顺序） | — |
| 0.1.4 | close 的 evaluate 与 removeBinding 拆成两个 try（修 binding 泄漏） | — |
| 0.1.5 | 页内槽位 `startedAt` 抢占顺序 + handler binding 存在性守卫 | — |
| 0.1.6 | `ecpanMessaging` 原语：目标账本、原生直发、回执投影、幂等账本、provider 注册表 disposer、`g*` 拒绝、pre-send 不烧 key | `5FDA7FB7…C554` |
| 0.1.7 | 回执降级判据收窄到「身份不符」；`#verifyAttachments` 三段顺序修正（provider 已确认零回读） | `A9DA8817…489E` |
| 0.1.8 | memo 侧车：`satori/receive` 采集、三表 + DTO 25 字段 + ack/fence、经 `ecpanMessaging.memo` 暴露 | `961288A6…F682` |
| 0.1.9 | `memo.status()` 可观测 + 降级原因；`meta` 表兜底计数（取 `max(global, meta)` 双写，切换落点不回退 seq）；open 时种子写入，使「打不开」与「没写入」可区分 | `84ED3E1D…38A0` |
| 0.1.10 | 修 `materialize()` 在「旧单元只有 `global.seq`」时把 `meta` 播成 0 的回退 bug（改为收敛到当前值、显式写 global，`setGlobal` 不可用则回落 meta）；真机确认 `ecpan_memo` 装载后 global/meta 均为 0 种子且无 version-mismatch | `89BB97DD…4099` |
| 0.1.11 | 纯文档重打包：补上 `docs/CONTRACT.md` 的 memo 两节与 RESIDUAL 声明（0.1.10 包内为旧版）；`lib/index.js` 逐字节未变 | `F41D6B6B…0A9C` |
| 0.1.12 | `ctx.ecpanClient`：把**已有那一条**连接交给其他插件（`list/get/subscribe/status`）；channel 为受限代理（14 个只读/发送方法，生命周期成员调用即 `ecpan-client-forbidden`），provider 为只读代理（禁 `sendMessage`，保住目标账本单一发送路径）；`provider-registry` 增 `channel(key)` 与 `register` 的 channelGetter；`adapter.createProvider()` 复用 provider 既有 `channelFactory` 缝捕获同一 handle。零新建 CDP、零新增 binding | `6B914EE0…D7A3` |
| 0.1.13 | **纯元数据**：`engines.dsh` 与 `dsh-im`/`dsh-im-connector`/`dsh-client-ui-im-connector` 三个 peer 抬到 `0.3.0-rc.2`，与桌面端 release line 对齐（详见 §8 第 8 条、§11）。`lib/index.js` 与 0.1.12 逐字节相同；仅补文档（§8 第 8 条、§11–§13） | `0F3BD648…355C` |

每个版本都经 `npm run check` 全绿并有独立对抗集（25 条）复核；安装后以页面只读探针确认 `__dshEcpanConnectorSubscription` 的 owner 与 handler 存活。注意：每次插件重载会在页面留下一个孤立的 `__dshEcpanConnectorMessage<token>` 函数（旧实例 close 时 evaluate 失败所致，惰性无害，页面刷新即清），不影响订阅。

## 10. 切换记录（2026-12-14）

- **研发工作台已切到 official**：profile 的 `dsh-rdmgmt` 配置项 `ecpan.backend: official`；`dsh-workbench` 升到 0.7.5（该版本引入 `src/ecpan-service.mjs` 适配层、开关、8 处能力探测、13 个调用点替换、旧目标账本迁移、memo 跨身份去重）。
- **切换证据**（重启后）：`data_sync_state.memo.summary_json` 的 `results[0].botId = bot-08e196aa97c5`（连接器记录 id，非旧 `ecpan_7deaa…`），`status=succeeded`、`memos=0`，每 30 秒一次；`ecpan_messaging/targets` 已导入 8 条目标，ID/姓名与旧 `workspaces.json` 逐条一致；页面订阅 owner 存活。
- **回退**：把 `ecpan.backend` 改回 `legacy` 后重启即可；两套游标在 `memo_sync_state` 中按 botId 独立，回退不会丢数据（跨身份重复已由工作台的 `(chat_id, message_id)` 去重兜住）。
- **未验证**：真实发送路径（`sendText`/`sendAttachments`）尚未有真实报文；下一条日报或手工发送是首次实跑，需确认回执 `outcome=sent` 且草稿状态进入 `sent`。
5. **冷启动未验证**：0.1.1/0.1.2 是进程内插件重载生效（GUI 进程启动于 07:34，早于构建；宿主没有 applied/reload 落盘记录），**证据类型为运行期页面键观测**：页面出现 `__dshEcpanConnectorSubscription1` 且与旧侧 `__dshEcpanSubscription2` 并存。下次 DSH 重启后需复验：键仍匹配 `^__dshEcpanConnector(Message|Subscription)\d+$` 且恰好一个、无残留 `__dshEcpanSubscription1/__dshEcpanMessage1`（0.1.0/0.1.1 旧键）、关闭后本包键消失而旧侧键仍在、`__handlerMap` 旧 handler 计数不变、bot 自动恢复 enabled、adapter 正常连接。
6. **页内订阅的「命名空间 + 计数器」有一个隐含前提：dispose 先于 install**。单 bot + 顺序重载时安全（同名安装会主动 off 旧 handler）；并发重载或多 bot 场景下，旧实例 dispose 可能删除新实例刚写入的同编号键，留下两个活跃订阅或误杀新订阅。P4 单连接服务化时改为「每客户端一个页内订阅 + 进程内 fan-out」，不再按实例建键；在此之前不要在单进程里跑多个 ecpan bot。
7. **profile 的插件安装会重排依赖图**（2026-12-14 实测）：升级 `dsh-workbench` 时 pnpm 判定 `@deepseek-ai/cordis` 为「不在依赖树且无安装记录」，把它移到 `node_modules/.ignored`，导致 IM 相关 9 个条目 import 失败（`ENOENT … @deepseek-ai/cordis/lib/index.js`）。恢复方式与永久修法：把 `@deepseek-ai/cordis@4.2.0` 显式写进 profile 的 `dependencies`（本机已做），再重启 DSH；重启后 9 个条目全部 `active`，页内订阅与目标账本迁移均正常。**后续任何插件升级前先确认 `@deepseek-ai/cordis` 仍在 `node_modules`**，否则整条 IM 栈会在下次启动时离线。
8. **DSH 升版会让整套官方 IM 静默离线（2026-12-14，已修）**：桌面端 15:46 自行升级到 `0.3.0-rc.2`，而 profile 仍装 `@deepseek-ai/dsh-im-bundle@0.3.0-rc.1`。`@deepseek-ai/dsh-im@0.3.0-rc.1` 没有 `engines.dsh`，于是兼容门退到「DSH peer 依赖」比对，而它把 14 个 `@deepseek-ai/dsh-*` peer **精确钉在 `0.3.0-rc.1`** ⇒ 运行期 rc.2 一律不满足，`im`/`im-session-commands`/`im-connector-ui`/`lark`/`qq` 被判 `enabled:false`。链条：`im` 未挂载 → `SafeImConnector` 永远 `pending (waiting for service: im)` → ecpan 平台行等不到 `imConnector` → 客户端半边 `client-modules: waiting for activation`（插件页顶部那条报错），而 `ecpanMessaging`/`ecpanClient` 不存在使 rdmgmt 悄悄退回旧 bot。**判据**：`cordis-plugin-http`/`im-core`/`im-markdown` 只依赖 `@deepseek-ai/cordis ~4.2.0` 所以仍 active——「3 活 6 死」就是版本门而不是行状态锁；`plugin_manager set_plugin` 会返回 `overridden`，那是**掩盖性症状**，不要据此去改 patch 行（实测插入同模块的新行 `im-host` 同样死）。**修法**：`@deepseek-ai/dsh-im-bundle` 升到与桌面端同一 release line（0.3.0-rc.2，行 id 完全未变，连接器 patch 的 `im`/`im-connector` 覆盖继续有效），连接器同步把 `engines.dsh` 与三个 dsh peer 抬到 rc.2（0.1.13 纯元数据，`lib/index.js` 与 0.1.12 逐字节相同）。**升级 DSH 桌面端后必须复验这 9 个 IM 条目是否 active**。

## 11. 单连接服务化验证（2026-12-14 23:31，rc.2 重启后）

- **代码**：连接器 0.1.12/0.1.13 提供 `ctx.ecpanClient`；旧插件 `@xmanrui/dsh-im@5.10.0-ecpan.4` 的 `src/channels/ecpan/shared-client-channel.mjs` 在 `createChannel` 处优先借用官方那一条连接（按**已验证账号**关联，不看 botId —— 两侧 id 体系不同：`bot-<hex>` vs `ecpan_<hash>`）。
- **证据 1（运行期权威）**：`integrations/dsh-ecpan/bots/<botId>/state.json` 的 `ecpanTransport = {"kind":"official","at":"2026-12-14T15:31:32.209Z"}`。该字段由 runtime 在 `#start` 拿到 channel 后写入，是「本次连接来自官方」的自证，不依赖任何推断。
- **证据 2**：`Get-NetTCPConnection -RemotePort 9222 -State Established` 恰为 **1** 条。迁移前旧 runtime 自建连接时该值为 2。
- **证据 3**：`plugin_manager` 里 IM 组 12 行全部 `active`（`im`、`im-core`、`im-http`、`im-markdown`、`im-session-commands`、`im-connector-ui`、`im-connector-lark`、`im-connector-qq`、`im-connector-safe`、`im-connector-ecpan`）；`im-connector`（官方原行）按设计 disabled。
- **证据 4**：`data_sync_state.memo` 回到 `results[0].botId = bot-08e196aa97c5`、`succeeded`，30 秒一次。
- **页面探针的误判**：`__dshEcpanMessage1/2`、`__dshEcpanSubscription1/2` 仍能在页面上看到，它们是**本轮之前**几次重载留下的死键（旧实例 close 的 evaluate 失败所致，已知无害，页面刷新即清），本轮**没有**产生新的 `Message3/Subscription3`。因此「页面键数量」不能当作单连接判据，应看 `ecpanTransport` 与 9222 连接数。
- **未验证**：真实发送（`sendText`/`sendImage`/`sendFile`）经借用连接的回执、以及官方重连后既有订阅需重新 `subscribe()` 的行为（`CONTRACT.md` 已记为已知限制）。


## 12. 旧 runtime 的下线方式（2026-12-15 修订）

**先纠正一个我写错又撤回的方案**：最初按「官方接管时整条旧通道不启动」实现（`ecpan-owner.mjs`），复核云内容插件时发现这是**功能回退**——旧 `ecpanCloud` 的 grant 句柄来自旧 runtime 实例（`cloudFor` → `runtimeFor` → `runtime.cloudHandle`），通道不启动即云内容全灭，而新云内容插件今天还没有 drive/groups 的 transport 提供者。该方案已删除，未发布。

改成只下线**消息消费**这一层：

| 运行期事实 | `messaging` | 后果 |
|---|---|---|
| 官方连接器列出 `platform='ecpan'` 且 `enabled=true` | `off` | 旧 runtime 照旧连接、暴露身份与 `cloudHandle`，但**不装 `onMessage`、不建 bridge、不做 baseline/heartbeat 补收** |
| 无连接器 / 无启用 bot / `list()` 抛错 | `on` | 与迁移前完全一致 |
| `config.ecpan.messaging` 显式 `'on'`/`'off'` | 按配置 | 回滚开关 / 提前强制交接 |
| 其他任何值 | — | 抛 `ecpan-messaging-invalid`，**不静默选边** |

- 判据与旧 runtime 的 `ecpan-official-ai-owner` 守卫同源（同一个 `listBots()` 谓词），「官方在跑」不会出现两种答案。
- 运行期证据：`status.messaging = 'official' | 'native'`，与 `status.channelSource = 'official' | 'native'` 并列——前者说「谁消费消息」，后者说「谁持有页面连接」，两者可以不同（当前就是 `channelSource=official` + `messaging=official`：连接来自官方、消息也归官方，旧 runtime 只剩连接与云）。
- **仍未下线**：旧 `EcpanRuntime` 本身、旧 `ecpanCloud` 门面、旧 memo 写入路径。它们的下线前提是 `@xmanrui/dsh-ecpan-cloud` 提供 drive/groups/WPS 的 transport（云内容审计 §7.5 的端口），否则就是拿能力换整洁。当前 `messaging='off'` 已消除重复消费者、重复 memo 写入与重复补收循环。
- 测试：`test/host/ecpan-messaging.test.mjs` 12 条（含「官方接管时 `messaging=off` 且旧 cloud 仍安装」「无连接器保持历史行为」「非法配置不被吞掉」「off 不订阅但读 session list」「on 仍然订阅」），`npm test` 316/316。

## 13. 两个新包（2026-12-15）

| 包 | 角色 | 关键约束 |
|---|---|---|
| `@xmanrui/dsh-ecpan-policy` | `im/message` 前置监听：逐聊天命令权限、群免 @、steer 门槛；`ctx.ecpanPolicy` 服务 + 面板 | 必须排在 `@deepseek-ai/dsh-im-bundle` **之后**装载；patch 行**禁止**任何 `isolate`（`im` 在默认作用域，隔离会让它永远 pending）；不含 `disabled:` |
| `@xmanrui/dsh-ecpan-cloud` | 账号层云内容：`contacts.*`、`knowledge.roots`（可跑）+ Grant/Audit/账号代际 | `inject: ['ecpanClient']`，不自建 CDP；drive/groups/knowledge.search 走 `ctx.ecpanCloudTransport` 端口，**当前无提供者 → 显式 `ecpan-cloud-transport-unavailable`** |

两个包的 `engines.dsh` 都是 `^0.3.0-rc.2`（与桌面端同一条 release line，见 §8 第 8 条）。

**账号代际口径**（cloud 包实现，与 §6「代际」行一致）：持久化 `{accountEpoch, epochAccountId}` 全局单调；`cloudSubject` 精确匹配但不进 `updateGrant` patch 白名单；`connectionGeneration` 不进 Grant/审计；**A→B→A 的判据是错误码 `GRANT_ACCOUNT_CHANGED`，不是「epoch 值不同」**。

**为什么旧 `EcpanRuntime` 仍然在**：cloud 包的 `drive/groups/WPS` 需要页面 transport，而 `ctx.ecpanClient` 按设计只发布消息 channel。旧 runtime 因此仍保留「连接 + `cloudHandle`」职责，只把消息消费让出去（§12）。等 transport 落地后，旧 runtime 与旧 `ecpanCloud` 才能整体删除——那时才是 §5 的 P4。

### 13.1 `ctx.ecpanCloudTransport` 由旧 Host 发布（2026-12-15 补）

云内容插件把 drive/group-space 读写成「端口 + 显式 `ecpan-cloud-transport-unavailable`」，这本来是诚实的降级，但**能力等于没有**。补法不是让新插件自建 CDP（§7 明确禁止），而是让**已经拥有那些页面目标**的一方把端口发布出来：

- 新增 `plugin-src/host/channels/ecpan/cloud-transport.mjs`，由 `ecpan/index.mjs` 在 `ctx.provide('ecpanCloudTransport', …)` 发布；
- 端口是**既有 cloud adapter 的薄投影**：`drive.list({parentId,diskType,page,pageSize,includeSubdirectories})` 与 `groups.list({groupId,dirId})`，返回值规整为 `{items,complete,nextPage}`（groups 把 `directories` 与 `files` 合成一页，且因单目录已被完整走过而给 `complete:true`，不是 `'unknown'`）；
- 每次调用都重新解析「当前唯一已连接的 bot」，**不缓存 handle**：重连后不会用旧适配器；
- 失败一律具名拒绝，不返回空页：`no-connected-bot` / `multiple-connected-bots` / `cloud-handle-unavailable` / `cloud-adapter-unavailable` / `transport-method-missing`。**两个已连接 bot 时拒绝而不是随便挑一个**——挑错就是读另一个账号的网盘。

于是云内容插件的 `drive.list` / `groups.list` / `knowledge.search` 从「已实现但不可达」变成**今天可达**，且没有第三条 CDP 连接：端口复用旧 runtime 一直持有的 cloud target pool。

代价与边界（仍然写清）：这个端口的所有者是旧 Host，所以 **P4「删掉旧 runtime」依然做不到**——那需要把 cloud adapter 迁进连接器或新插件。区别是：现在它挡住的只是「代码归谁」，不再挡住「功能能不能用」。

## 14. 装机验收（2026-12-15 07:38 重启后）

四个包一次性装机后重启（root 96908 → 90048），实测：

| 检查项 | 结果 |
|---|---|
| IM 组共 13 行（官方 bundle 9 + safe + ecpan + policy + cloud） | **12 行 `active`**；`im-connector`（官方原行）按设计 `disabled` |
| `im-connector-safe` / `im-connector-ecpan` | 均 `active` |
| `im-connector-ecpan-policy` | **`active`**（`isolate` 删除后不再 pending） |
| `ecpan-cloud` | **`active`**（见 §14.1 的 `Invalid effect` 修复） |
| 9222 established 连接数 | **1** |
| 旧 runtime `state.json` `ecpanTransport` | `official`，写入时间 07:38:41（本次启动后） |
| rdmgmt memo 同步 | `succeeded`，`results[0].botId = bot-08e196aa97c5`（官方），07:41 +08 |
| `ecpan_memo` 计数器 | `global.seq = 0`、`meta.seq = 0`（无新消息，非回退） |

### 14.1 一个装机期才暴露的缺陷：`apply` 返回非函数

首次热加载时 `ecpan-cloud` 直接 `failed`，diagnostic 是 **`Invalid effect`**。根因：`apply()` 把 `installEcpanCloud()` 的返回值（一个用于检查的对象）直接 `return` 了出去，而 Cordis 把 `apply` 的返回值当 effect/disposer 处理，非函数即整行失败。

用真实 cordis 4.2.0 做了三种返回值的最小实验，确认判据：

```
returns-object   : state=3   （FAILED）
returns-undefined: state=2   （ACTIVE）
returns-function : state=2   （ACTIVE）
```

修法：`apply` 只 `await installEcpanCloud(...)`、**不返回**安装结果（teardown 已在 install 内部通过 `ctx.effect` 注册），并补一条单测锁住「`apply` 的返回值必须是 `undefined`」。cloud 包因此升到 0.1.1（tgz `AFE119FB…0271`）。

教训与 §8 第 8 条同类：**Cordis 的约定边界（`apply` 返回值、`isolate` 语义、`prepend` 是 unshift）都不能靠类比猜**，每一条都要么有代码证据、要么有最小实验。

### 14.2 两条精度更正（复核方指出，非缺陷但必须写准）

1. **条目计数口径**：不是「九行」。官方 `@deepseek-ai/dsh-im-bundle` 贡献 9 行，加上 `im-connector-safe`、`im-connector-ecpan`、`im-connector-ecpan-policy`、`ecpan-cloud`，装机后 IM 组共 **13 行**：12 行 `active` + 1 行（`im-connector`）按设计 `disabled`。
2. **`ecpanCloudTransport` 的 `complete` 是单向上转**：`groupPage()` 只把 `coverage.complete === true` 透传为 `true`，其余一律 `'unknown'`。也就是说适配器返回 `false` 也会变 `'unknown'` —— 这个方向是安全的（永不误报「已看全」），但下游若需要区分「明确未完整」与「无法判断」，必须知道这个归并。当前云插件只把它用于覆盖度提示，不用于授权判断，故可接受；若将来有逻辑依赖 `false`，需要先扩契约。

### 14.3 复核方 #4 的第 8 项证据已被我的重打包取代（自查记录）

独立复核方在 07:5x 完成 8 项复验时，连接器还是 `50FED305…2399`。此后我为 §14.2 的计数更正与「`complete` 单向上转」补记做了一次**纯文档重打包**，装机态因此变成 `0F3BD648…355C`。为免「用旧证据给新产物背书」，我在重装后自己重跑了三方比对：

| 项 | 值 |
|---|---|
| 当前 tgz | `9F52CBF62E14B52DF70CB947DC479C38537F20BC6BC1FB7C1E217F0DC9561AB8` |
| tgz 内 `lib/index.js` | `F688254F…5C8ABE` |
| 装机 `lib/index.js` | `F688254F…5C8ABE`（与重打包前逐字节相同） |
| tgz 内 `cordis.patch.yml` | `B9CC63D0…598EE` |
| 装机 `cordis.patch.yml` | `B9CC63D0…598EE`（未变） |
| 装机 `docs/MIGRATION.md` | 含 §14.2 两条更正（检索命中 2） |

结论：**本轮只有文档内容与 tgz 哈希变化，`lib/index.js` 与 patch 逐字节未变**，因此运行期行为不变、无需再次重启；重启后加载的也是同一份字节。核对运行态：根进程仍是 90048（07:38:21 启动）、9222 established 仍为 1、`ecpanTransport` 仍为 `official`、IM 组各行仍 `active`。

**方法学教训**：产物一旦在验收之后被重打包，验收证据就自动过期——哪怕只改文档。要么冻结产物再验收，要么在重打包后显式重跑受影响项并记录「哪一项的证据被取代」。这次我选了后者。

## 15. P4：彻底删除 dsh-im（2026-12-15 10:27 重启后）

**目标达成**：`@xmanrui/dsh-im`（14 通道旧大包）已从 profile 彻底删除，云空间能力完全由官方连接器 + 策略插件 + 云内容插件承担。

### 关键转折：`ecpanCloudTransport` 改由云内容插件自持有

§12/§13 记录的「旧 runtime 暂不下线」的原因（cloud adapter 是 transport 唯一提供者）已被消除：云内容插件 0.2.0 **vendored 了底座三包**（`@ecpan/cloud-contract/core/adapter`，37 个源文件），自己创建 `CdpTargetPool` + cloud adapter 并发布 `ctx.ecpanCloudTransport`，不再 import 旧 dsh-im 的任何东西。

- 底座 target 独立于 IM（`/portal/`、`/space-view/viewFile`、WPS 编辑器），lazy 创建，与「IM 单连接」不冲突。
- `accountResolver` 双重验证：`portalCookieAccountResolver` + `ecpanClient.channel.readIdentity()`，不一致即 `ACCOUNT_MISMATCH`。
- **真实 CDP 验证**：vendored 底座连真实 portal，`drive.list` 返回 `recordCount=64` 的真实文件，portal cookie 与 IM identity 一致。

### 删除安全性验证（删除前逐项实测）

| 假设 | 验证 | 结果 |
|---|---|---|
| 云底座可独立存活 | 真实 drive.list | 通过（64 条真实记录） |
| rdmgmt 对 `dshIm` 缺失容错 | 真实 cordis 实验：`inject` 不阻塞、`dshIm` 保持 null、走 official | 通过 |
| sliver 服务外部消费者 | 全量扫描 | 零（除 rdmgmt fallback 与云内容插件） |

### 删除后实测（root 96684）

- `node_modules` 里 `dsh-im` 已不存在；pnpm 带走 **120 个依赖包**。
- IM 组 12 行 `active`（含 `im-connector-ecpan-policy`、`ecpan-cloud`），`im-connector` 按设计 `disabled`。
- 9222 established = **1**（IM 单连接保持）。
- rdmgmt memo 同步 `succeeded`，走 `bot-08e196aa97c5`。
- 旧数据目录 `integrations/dsh-ecpan`（config.json / bots / workspaces.json）保留作历史归档，不影响新架构。

### 云内容能力面（0.2.0）

从「只能列目录」扩到：drive list/info/parents/capacity/**read/download**；groups list/listFiles/listDirectories/path/getPath/getFile/**read/download**；collaboration list/permissions/info/read/download；wps readWord/listExcelSheets/readExcel/waitForPersistence；knowledge roots/search/read；artifacts renew/release。未做：collaboration.share、wps 写、IM Turn 授权轨、管理 RPC/Web 面板。

### 回滚

`package.json.bak-20261215-102426-pre-p4-remove` 恢复 + `pnpm install` + 重启即可回到旧架构（dsh-im 仍在 `D:\pi\dsh-im` 源码与 dist 里，未删除源）。
