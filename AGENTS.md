# 工作约束

- 本项目只实现云空间官方 IM connector，不修改 `D:\pi\dsh-im` 或现有 DSH profile。
- 所有依赖、测试与打包产物留在隔离卷；最终由主 agent 交付纯源码与 tgz。
- 先读 `docs/CONTRACT.md` 并遵守目录边界；跨边界修改必须先由主 agent 协调。
- 新代码使用 ESM `.mjs`，Node >=22.19；当前真实 Host 为 Cordis 4.3.0 / DSH 0.4.0-rc.2。
- worker 只能做无真实副作用的测试。真实 CDP、真实消息、profile 安装/启停由主 agent 统一执行。
- 不得删除或覆盖现有未提交热修复，不得 commit/push。
