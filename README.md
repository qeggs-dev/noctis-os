# NOCTIS / 夜序

> **更正（2026-12-18）**：本仓库是 Node.js 宿主内的 JavaScript 原型，**不是能在裸机上运行的操作系统**。裸机修正版见 [qeggs-dev/noctis-metal](https://github.com/qeggs-dev/noctis-metal)。

**A JavaScript-native operating system — the night is a computer.**

[GitHub 仓库](https://github.com/qeggs-dev/noctis-os) · [MIT License](LICENSE)

![NOCTIS 夜间天文台控制台](docs/screenshots/control-room.png)

NOCTIS 是一个用 JavaScript 从零实现的操作系统原型：拥有自己的 **VFS、进程、内核线程、用户态协程、Shell、HTTP(S)/TCP 网络子系统**，以及一座可选的夜间天文台控制台。

它不依赖任何第三方运行时包。Node.js 22+ 只被当作固件和硬件抽象层；内核、调度、文件系统、Shell、网络策略和用户程序全部由本仓库中的 JavaScript 实现。

## 一眼看懂

- **三类并发原语**：独立 VM 上下文的进程、共享进程堆的内核线程、显式 `yield` 的用户态协程；`ps` / `threads` / `coros` 可随时观察。
- **真网络**：DNS、HTTP(S) 客户端（重定向、gzip/br、chunked、超时、字节上限）、HTTP 服务端、TCP 监听/交换、请求追踪与监听器管理。
- **NOXFS**：带 SHA-256 完整性校验的 JSON 系统镜像与持久磁盘；损坏会大声报错，`--fresh` 才会回到只读种子。
- **JavaScript 原生**：VFS 里的 `.js` 文件就是程序。每个进程在自己的 `node:vm` 上下文里拿到一个 `os` 对象作为系统调用面。
- **可选的夜间天文台控制台**：由 NOCTIS 自己的 HTTP 服务托管，实时显示进程/线程/协程/网络/事件，并可直接操作 Shell。窄屏可用。
- **可验证**：单元、集成、真实外网、真实浏览器验收都可复现。

## 快速开始

要求：**Node.js 22+**（本版在 Node.js 24 上验证），Windows / macOS / Linux。无需 `npm install`，没有运行时第三方依赖。

~~~bash
node bin/noctis.js --fresh                 # 交互式 Shell（首次从只读种子启动）
node bin/noctis.js --cmd "sysinfo" --cmd "ps"
node bin/noctis.js run /home/guest/demos/concurrency.js
node bin/noctis.js run /home/guest/demos/net-tour.js
node bin/noctis.js serve                   # 可选控制台：http://127.0.0.1:7341
npm test                                   # 单元 + 集成测试
npm run verify                             # 一键验证（测试、外网、镜像、CLI 等）
~~~

常用选项：`--disk <path>` 指定持久盘；`--seed <path>` 指定种子镜像；`--fresh` 忽略旧盘、重读种子；`--quiet` 静默引导横幅；`--no-color` 关闭 ANSI 颜色。完整用法见 `node bin/noctis.js --help`。

首次启动会在当前目录创建 `.noctis/disk.noxfs`。可用 `npm run build` 由 `system/` 重新生成 `dist/noctis.noxfs` 种子。

## 文档索引

| 文档 | 内容 |
|---|---|
| [架构](docs/architecture.md) | 分层、启动链、内核部件与数据流 |
| [并发模型](docs/concurrency.md) | 进程、线程、协程的区别、API 与调度语义 |
| [网络](docs/network.md) | HTTP(S)、DNS、TCP、统计口径与示例 |
| [Shell](docs/shell.md) | `nsh` 语法、内建命令、重定向与脚本运行 |
| [系统调用 API](docs/api.md) | 用户程序可用的 `os` 对象完整参考 |
| [验证](docs/verification.md) | 测试、真实浏览器验收、外网验证与复现方法 |
| [边界](docs/boundaries.md) | 它是什么、不是什么，以及安全/持久化注意事项 |
| [设计](docs/design.md) | 名称、视觉语言与控制台信息设计 |

## 环境要求

- Node.js **22 或更高**（ESM；使用内置 `WebSocket` 的验收脚本需要 22+）。
- 可选：关闭动画偏好会被控制台尊重；可选 UI 验收需要本机有 Edge 或 Chrome（或设置 `NOCTIS_BROWSER`）。
- 使用 `serve --host 0.0.0.0` 会把无鉴权的控制台暴露给可路由到的网络——只应在可信网络里这样做，详见[边界](docs/boundaries.md)。

## 许可

[MIT](LICENSE) © 2026 Qeggs
