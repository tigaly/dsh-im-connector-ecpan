# 事故复盘：云空间适配器整体掉线（2026-12-17）

## 症状

- 18:00 日报 `daily-nudge`：7 人全部失败，`message_draft.error = ecpan-messaging-unavailable: The Ecpan adapter of this bot is not connected, so no provider is available.`
- `feedback` 每 15 分钟一轮，7/7 失败，同一个 code；`memo` 正常。
- Bots 页「云空间（官方连接器）」显示**离线**，但开关是开的。

## 直接原因（0.1.15 / 0.1.16 实测日志）

单聊历史读取被客户端拒绝时，整个 provider 启动失败，于是 `ecpanMessaging` 永远拿不到 provider：

```
adapter.connect.start → adapter.cursor-store.opened → adapter.provider.created
adapter.connect.failed  code=ecpan-history-invalid
  message="chat/getMessageListByChatId 未返回有效的历史消息列表；客户端结构可能已变化。"
```

`provider.start()` 末尾把**所有**需要补收的聊天串进一个 `Promise.all`；129 个锚点里只要有**一个**聊天被客户端拒绝分页（会话没被客户端加载时就会拒绝），start 就整体 reject，adapter 不发布 provider，发送与历史读取全部报 unavailable。客户端哪些会话当时可读是变化的，所以表现为「重启后有一个短暂可用窗口，之后一直离线」。

## 第二个根因（同一天暴露）

`ecpanProviderRegistry` 原来是**模块级**单例。插件行重载/重装会让 Node 再求值一次该模块，于是适配器和 `ecpanMessaging` 各自拿到一张表：provider 发布进 A 表，messaging 却查 B 表——即使机器人实际在线，也读作「未连接」。已改为 `Symbol.for(...)` 的**进程级**注册表（`src/official/provider-registry.mjs`）。

## 观测缺口

桌面端不落盘 `ctx.logger.warn`，这类失败此前完全没有痕迹。0.1.17 起新增 `src/official/diagnostics.mjs`：

- 文件：`%DSH_HOME%\logs\ecpan-adapter.log`（单文件上限 1 MiB，超出轮转 `.1`）。
- 只在 Electron 宿主内自动开启；纯 Node（单元测试）默认静默，也可用 `DSH_ECPAN_ADAPTER_LOG=1` 强制。
- 事件：`plugin.apply.*`、`connector.snapshot`（平台、**已发布 provider 列表**、每个 bot 的 state）、`adapter.connect.*`、`adapter.cursor-store.opened`、`adapter.provider.created/started`、`adapter.connect.published`、`adapter.disconnect.*`、`messaging.provider.missing`。

## 修复（0.1.17）

1. `provider.start()` 的启动补收改为逐聊天容错：读失败记 `lastError/lastOperation=message.sync` 并交给心跳重试，不再拖垮整个 provider。
2. 仍然是 fail-closed 的部分：游标**写**失败被标记为 `ecpan-cursor-write-failed`，依旧让 start 失败——不能把没落盘的聊天当成已补收。
3. 注册表进程级化（见上）。
4. 回归用例：`test/provider/provider-recovery.test.mjs` 的「a refused history read leaves the provider online and is retried later」。

## 验证

- 0.1.17 安装并重载插件行后，日志在 18 秒内出现 `adapter.provider.started` → `adapter.connect.published`（accountId 1151800180193024），页面出现 `__dshEcpanConnectorSubscription1`。
- 19:21 `feedback`：`status=succeeded, people=7, synced=7, failed=0, fetched=140`。
- 全量自测 271/271。

## 仍未做

- 18:00 的日报今天已经错过：`daily-nudge` 下一个窗口是明天 18:00；今天要补发需要人工确认（会真的发给 7 位同事）。
- `adapter.provider.started` 前的 18 秒来自逐聊天历史读取，仍有优化空间（可并行化或跳过长期不可读的会话）。
