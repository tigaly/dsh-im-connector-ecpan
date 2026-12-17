# 三件套发布方案（npm + GitHub）

目标：把 `@tigaly/dsh-im-connector-ecpan`、`@tigaly/dsh-ecpan-policy`、`@tigaly/dsh-ecpan-cloud`（含 vendored 底座）发布到 npm 与 GitHub，让「装一套云空间官方连接器」从「手传 tgz + file: 路径」变成 `pnpm add` / 下载 release。

## 0. 前置判断：发布是否值得

**值得**，理由：三个包是自包含的（底座已 vendored + esbuild inline），不依赖本机路径；`dsh-im` 删除后它们就是完整方案。npm 发布消除了「file: 绝对路径在他人机器上不可移植」这一最大障碍。

**但接收方仍有环境前提**（写进 README 顶部，不能省）：
- DSH 桌面端，release line 与 `engines.dsh` 匹配（当前 `^0.3.0-rc.2`）
- 官方 `@deepseek-ai/dsh-im-bundle`（同 release line）
- **本机已登录的云空间桌面客户端**（CDP 9222）——硬依赖，没有则全部不可用
- bundle 装载顺序：连接器与策略的 patch 行必须排在官方 `im-bundle` **之后**

## 1. 发布前必须处理的障碍（已实查）

| 障碍 | 位置 | 处理 |
|---|---|---|
| `private: true` | 三包 package.json | 改为 `false` 或删除该字段 |
| **真实 ID 硬编码** | `dsh-ecpan-policy/src/client/locales.mjs` 的 `chatKeyPlaceholder` 真实会话键 | 改成通用占位符（如 `bot-xxxx|u<uid>`），发布前必改，避免泄露真实 bot/uid |
| **内部文档** | `dsh-im-connector-ecpan/docs/MIGRATION.md`（含真实账号 ID、本机路径、内部事故记录） | 发布时**不随包发 MIGRATION.md**；`files` 里 docs 只保留 `CONTRACT.md`（契约，无敏感信息）。或整体脱敏后再发 |
| `file:` 依赖 | 云内容插件 vendored 底座若用 `file:` 指向 `D:/pi/ecpan-cloud` | 必须确认 esbuild 已把底座 **inline 进 lib/index.js**，且 package.json 的 `dependencies` 不残留指向本机路径的 `file:` 项（发布后会解析不到）。若 vendored 用 alias/复制源码则无此问题 |

## 2. 包结构与发布粒度

| 包 | 内容 | 是否自包含 |
|---|---|---|
| `@tigaly/dsh-im-connector-ecpan` | lib/index.js + lib/client.js + lib/safe-connector.js + cordis.patch.yml + locale + icon + README + CONTRACT | 是（cordis/dsh 系为 peer，由宿主提供） |
| `@tigaly/dsh-ecpan-policy` | lib/index.js + lib/client.js + cordis.patch.yml + README | 是 |
| `@tigaly/dsh-ecpan-cloud` | lib/index.js（**含 vendored 底座 contract/core/adapter**）+ cordis.patch.yml + README | 是（底座已 inline） |

peerDependencies 保持现状（`@deepseek-ai/cordis`、官方 IM 包等），由接收方环境提供；版本范围与 `engines.dsh` 对齐。

## 3. 需要用户决策的事项（发布前必须回答）

1. **npm 账号与 scope（已确定）**：使用已登录的 `tigaly` 账号，三包统一采用 `@tigaly` scope；首次公开 scoped 包时使用 `npm publish --access public`。
2. **GitHub 归属**：repo 建在哪个账号/组织下？建议一个 monorepo（如 `dsh-ecpan`）装三包，还是每包一个 repo？**建议 monorepo**，目录 `packages/connector|policy|cloud`，发布用 GitHub Release 挂 tgz。
3. **发布通道**：只发 GitHub Release（tgz 下载）还是同时发 npm？**建议两者都发**：npm 用于 `pnpm add`，GitHub 用于源码审查与 issue。
4. **许可证**：现均为 MIT，确认可公开（底座 `@ecpan/cloud-*` 也需确认其 license 允许 vendored 再发布）。

## 4. 发布步骤（确定账号后执行）

```powershell
# 1) 三包：private:false + 脱敏 + README 补前置条件与装载顺序
# 2) 重新构建 + 全量测试 + npm pack，确认 tgz 在无 node_modules 下可 import
# 3) npm
npm login                              # 或配置 token
npm publish --access public            # 每包各一次（scoped 包首次需 --access public）
# 4) GitHub
#    建 monorepo → 推源码 → 打 tag（connector-v0.1.13 等）→ Release 挂对应 tgz
```

## 5. 验收（发布后）

- 在一个**干净的临时目录**里 `pnpm add @tigaly/dsh-im-connector-ecpan @tigaly/dsh-ecpan-policy @tigaly/dsh-ecpan-cloud`，确认能装上且 `import` 成功；
- 用一个**不含本机路径**的 profile 验证装载顺序说明可复现；
- GitHub repo 的 README 首屏能让陌生人判断「我能不能用」。

## 公网发布（2026-12-17 起）

- npm：`npm publish --registry https://registry.npmjs.org/ --access public`（本机 `.npmrc` 默认指向华为云镜像，必须显式指定 registry；账号 `tigaly`，scope `@tigaly` 归本人）。
- GitHub：公开仓 `https://github.com/tigaly/dsh-im-connector-ecpan`，**不继承本仓内部历史**，用导出树重建：
  1. 复制 `src/ test/ scripts/ locale/ docs/ package.json package-lock.json cordis.patch.yml README.md LICENSE THIRD_PARTY_NOTICES.md icon.webp .gitignore`；
  2. 删掉 `docs/MIGRATION.md`、`docs/PUBLISH.md`（内部迁移审计与发布计划），不复制 `AGENTS.md`；
  3. 公开树内不得出现真实账号 ID、`D:\` / `N:\` 内部路径、凭据与 token（发布前 grep 自查）。
- 版本号在私有仓与公开仓保持一致；每次发布先 `npm run check`（271 项）再 pack/publish。
