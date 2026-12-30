# 云空间 IM 连接器

通过仅监听本机回环地址的 CDP 连接已登录的云空间桌面客户端，并注册为 DSH 官方 IM connector 的 `ecpan` 平台。

- 不需要企业管理员、自建应用、App ID 或 App Secret。
- 复用官方 IM 的消息存储、访问控制、托管会话与发送回执。
- 真实账号 UID 不进入浏览器投影；机器人记录使用本地账号哈希。
- 必需组合：`@deepseek-ai/dsh-im-bundle@0.4.0-rc.2` 提供官方 IM Host、IM connector 和 Bots 页；本包不重复挂载这些服务。
- 初次创建和通用 provision 均强制停用并限定 chatId，之后在 Bots 页配置 Agent 并显式启用。
- 支持文本、图片、文件、历史、持久恢复和每聊独立 Session；未知或部分发送不会自动重试。

## policy 准入（0.2.0）

- 必须与 `@tigaly/dsh-ecpan-policy@0.2.0` 成对使用。策略插件激活时，「云空间人与群白名单」是云空间入站的唯一权威；官方 Bots 页的聊天白名单不参与准入，只在策略包未安装、运行期被卸载或旧版无契约时回退生效。
- 名单为空、记录损坏、快照读取失败或异常时一律拒绝（不生成 official source）；直聊 `mode:'open'` 仍需非空 `users`，群 `mode:'open'` 才允许 `users: []`（仅本群）。
- connector 启动时先进入 `pending` 并撤销全部 ecpan source，再注册平台；policy 服务晚到则自动安装门禁并全量重算，服务撤销则回退 `legacy`。
- 派生 source id 为 `im-connector:<botId>|policy|<chatId>`，`store:'all'`，`output` 省略归一为 `ecpan-final-text`；日志 `[ecpan-policy-gate] {...}` 仅含 bot/模式/revision/source 摘要，不含 secret、prompt 或消息正文。
- 详细语义与字段矩阵见 `docs/CONTRACT.md`「policy 准入」与包 README。

如需 memo、rdmgmt 或 ecpanCloud，可同时保留旧兼容层，但旧 ecpan AI 必须保持关闭。完整说明见包内 README 与 `docs/ROLLBACK.md`。
