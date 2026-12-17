# 云空间 IM 连接器

通过仅监听本机回环地址的 CDP 连接已登录的云空间桌面客户端，并注册为 DSH 官方 IM connector 的 `ecpan` 平台。

- 不需要企业管理员、自建应用、App ID 或 App Secret。
- 复用官方 IM 的消息存储、访问控制、托管会话与发送回执。
- 真实账号 UID 不进入浏览器投影；机器人记录使用本地账号哈希。
- 必需组合：`@deepseek-ai/dsh-im-bundle@0.3.0-rc.3` 提供官方 IM Host、IM connector 和 Bots 页；本包不重复挂载这些服务。
- 初次创建和通用 provision 均强制停用并限定 chatId，之后在 Bots 页配置 Agent 并显式启用。
- 支持文本、图片、文件、历史、持久恢复和每聊独立 Session；未知或部分发送不会自动重试。

如需 memo、rdmgmt 或 ecpanCloud，可同时保留旧兼容层，但旧 ecpan AI 必须保持关闭。完整说明见包内 README 与 `docs/ROLLBACK.md`。
