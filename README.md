# 云空间官方 IM 连接器

`@tigaly/dsh-im-connector-ecpan` 把本机已登录的云空间桌面客户端接入 DeepSeek Harness 官方 IM 体系。它通过 `127.0.0.1` 上的 CDP/JSSDK 工作，不需要企业管理员、自建应用、App ID 或 App Secret。

## ⚠️ 必须三个包一起装，单独装一个不能工作

云空间能力拆成三个插件，它们**互相依赖、共享同一条 IM 连接**：

| 包 | 负责 | 缺了它会发生什么 |
|---|---|---|
| [`@tigaly/dsh-im-connector-ecpan`](https://github.com/tigaly/dsh-im-connector-ecpan) | 官方 IM 连接器：唯一持有本机 CDP 连接，发布 `ecpanMessaging` / `ecpanClient` | 另外两个包永远 `pending`——没有连接可复用，什么都跑不起来 |
| [`@tigaly/dsh-ecpan-policy`](https://github.com/tigaly/dsh-ecpan-policy) | 逐会话策略 + 人/群白名单 | 私聊与群消息按默认拒绝处理；白名单在界面上无法配置 |
| [`@tigaly/dsh-ecpan-cloud`](https://github.com/tigaly/dsh-ecpan-cloud) | 云内容：个人/群空间、知识库、协作文档、WPS、Grant 授权 | 左侧没有「云空间」页；云内容完全不可读 |

一条命令装齐（推荐）：

```powershell
pnpm --dir $env:DSH_HOME\profiles\desktop add @tigaly/dsh-im-connector-ecpan @tigaly/dsh-ecpan-policy @tigaly/dsh-ecpan-cloud
```

装完**重启 DSH**：插件清单在进程生命周期内缓存，刷新页面不够。

## 配置入口在左侧「云空间」页，不在插件详情页

云空间的全部配置——账号与连接、知识库来源、云内容开关、**人与群白名单**、Grant 授权——都在**左侧导航 →「云空间」**这一页里。

三个包的**插件详情页只显示说明文档与「包含的组件」**，那里没有配置表单是**正常的**，不是加载失败。这样设计是为了让同一份配置只有一个入口：详情页再放一份，会让人以为改了两个地方。

## 前置条件与装载顺序

- 使用 DSH 桌面端，release line 必须满足本包 `engines.dsh`（当前 `^0.3.0-rc.3 || ^0.4.0-rc.1`）。
- 安装相同 release line 的官方 `@deepseek-ai/dsh-im-bundle`。
- 本机云空间桌面客户端必须已登录，并仅在本机 `127.0.0.1:9222` 开启 CDP；这是硬依赖。
- 本包与 `@tigaly/dsh-ecpan-policy` 的 patch 行必须排在官方 `@deepseek-ai/dsh-im-bundle` **之后**。

## 组成

- `@deepseek-ai/dsh-im-bundle@0.3.0-rc.3`：官方 IM Host、connector、Bots 页和 `im_*` 工具。
- 本包：`ecpan` 平台、Satori Adapter、持久锚点、每聊独立 Session、最终文本输出及本机接入面板。
- 可选扩展：`@tigaly/dsh-ecpan-policy` 提供逐聊天策略，`@tigaly/dsh-ecpan-cloud` 提供云内容能力。

## 安装与启用

1. 保持云空间客户端已登录，并仅在本机 `127.0.0.1:9222` 开启 CDP。
2. 在满足 `engines.dsh` 的 DSH 上安装同 release line 官方 IM bundle 和本包 tgz。
3. 在本包的插件详情页填写机器人名称及明确的聊天 ID，创建**停用**机器人。
4. 打开官方 Bots 页，配置 Agent preset、模型路由和绝对工作目录，检查连接后再显式启用。
5. 按需安装策略与云内容扩展，并遵守上述装载顺序。

初次创建、官方通用 provision 和后续 `update` 都经过 Host 安全子类：聊天 ID 必须非空且合法、发送者列表为空、创建/接入时机器人保持停用。空聊天白名单不会被当成“允许全部聊天”，Bots 页的“所有人”选项会被 Host 拒绝。

## 已实现行为

- 私聊、群聊 @、进度提示过滤、稳定消息 ID 去重。
- 文本、图片和文件收发，Satori 惰性资源路由及逐字节历史回读。
- 官方 `confirmed / failed / uncertain / partial` 回执，禁止未知结果自动重发。
- 官方 storageDomain 持久锚点，停机补偿、账号切换 fail-closed、关闭排干。
- 每聊独立 `conversation:<chat>` Session，组合变更只重置当前聊天。
- 默认在 Agent 回合完成时发布最终文本；显式 `output:'none'` 或自定义 renderer 会被尊重。

音频、视频、原生引用回复、消息编辑/撤回、reaction 和流式更新不在当前能力范围内，调用会明确返回不可用。群成员列表没有可靠原生接口，也不会用模糊联系人搜索冒充。

## 验证

发布前执行：

```powershell
npm run check
npm pack --ignore-scripts
```

本次交付的 Host/Client 检查为 **271/271**（在 `0.3.0-rc.3` 依赖树上执行）。真实 CDP 连接、私聊去重回复、文本/图片/文件历史确认、连续附件字节回读、群聊 @/未 @ 控制以及持久重启均已验证。群聊 @ 验证使用零输出受控入站，不向同事群实发测试消息。

浏览器原生自动化句柄不可用，因此插件页亮/暗主题、窄栏和读屏的最终视觉检查仍需在真实页面人工复核；此项不以 mock 测试代替。

安装、安全和生命周期内部契约见 `docs/CONTRACT.md`，回滚见 `docs/ROLLBACK.md`。
