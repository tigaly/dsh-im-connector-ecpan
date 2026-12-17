# 停用与回滚

## 正常停用

1. 在官方 Bots 页关闭云空间机器人，确认状态为 stopped。
2. 不需要退出云空间客户端，也不要删除 memo 或云端消息。
3. 保留旧兼容层时，memo、rdmgmt、ecpanCloud 继续工作，但旧 AI 不得重新开启。

## 回滚到旧 AI

1. 先关闭官方 ecpan bot，确认官方 IM 中没有运行中的 Provider 或准入规则。
2. 停用/移除 `@tigaly/dsh-im-connector-ecpan`；不需要其他 IM 平台时可同时停用官方 IM bundle。
3. 确认旧兼容包仍为 `@xmanrui/dsh-im` 5.10.0-ecpan.2；其源码含 Cordis 4.2 热修复和旧 AI 防重入。
4. 只有确认官方 owner 已停用后，才在旧云空间设置中切换 AI。旧运行时会再次检查 owner，防重复回复。
5. 若需恢复切换前配置，使用任务生成的本机备份；恢复前先停止相关 Host，避免覆盖运行中的 memo/state。

## 数据边界

- 删除官方 bot 只删除 connector 记录和凭据，不退出客户端、不撤回云端消息、不删除 memo。
- 持久 cursor 与旧 memo/state 分开保存；回滚时不要互相覆盖。
- 备份中的 memo.sqlite 含消息正文，应仅保存在受控本机，使用完毕后按组织的数据保留要求处理。

## 装载顺序与行状态（实测坑）

1. 官方 `im-connector` 行必须保持 `disabled: true`。本包的 `im-connector-safe` 注册的是同一个 `imConnector` 服务，两行同时启用会以 `service "imConnector" has been registered at <ImConnector>` 失败，随后 ecpan 适配器与 Bots 页一起 `pending`，云空间机器人静默掉线。
2. 该禁用由本包 `cordis.patch.yml` 提供；但在插件页整体切换官方 IM bundle 的启用状态后，profile 可能把该行重新启用。发现 `include:im-connector` 变回 active 时，关掉它并把 `include:im-connector-safe` 关/开一次即可恢复（profile 的 `cordis.patch.yml` 末尾会落下持久的 `- id: im-connector` + `disabled: true`）。
3. 给 profile 安装/升级本包时，不要让 IM 行在 pnpm 替换依赖树的那几十秒里热重载：`im-http`/`im-core` 的求值失败会被 Node 模块缓存记住，之后只能重启 DSH 恢复。稳妥顺序是先把 IM 相关行停用，装完再启用。
