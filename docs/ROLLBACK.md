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
