# Third-party notices

本包为内部私有分发，包含以下第三方实现或其适配代码；各组件保留原许可。

| 组件 | 版本/来源 | 许可 |
|---|---|---|
| Cloud Space Provider | 派生自工作区 `@xmanrui/dsh-im` 5.10.0-ecpan.2 | MIT |
| DeepSeek Harness IM Host / connector / Bots UI | `@deepseek-ai/dsh-im*` 0.3.0-rc.1 | MIT |
| Cordis | `@deepseek-ai/cordis` 4.2.0 | MIT |
| Satori IM core | `@deepseek-ai/cordis-plugin-im-core` 5.0.1 | MIT |
| Schemastery | `@deepseek-ai/schemastery` 3.20.0 | MIT |
| React（开发测试；运行时由浏览器基线提供） | React / React DOM / React Test Renderer 18.3.1 | MIT |
| esbuild（开发构建，不进入运行时依赖） | 0.25.9 | MIT |

构建产物使用 esbuild 合并本包 Provider/官方适配代码；官方 Cordis、IM 与 Schemastery 包作为 peer 依赖保留外部引用。React 不被重复打包。
