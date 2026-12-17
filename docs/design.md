# 设计：NOCTIS / 夜序

## 名字与气质

**NOCTIS**（拉丁语「夜」）加上中文名「夜序」。副标题：`a JavaScript-native operating system — the night is a computer.`

它想要的气质不是「又一个 SaaS 仪表盘」：更像一间深夜开放的天文台——暗色蓝黑底、暖琥珀色的纸灯、细线刻度、望远镜观测日志的排版。强调「观测一个活的系统」，而不是把数据堆成卡片。视觉元素都对应真实状态：环轨上的亮点是活跃轨迹、暗点是已终止轨迹；链路指示从「校准遥测…」切到「遥测在线／离线」；所有数字来自 `/api/state`。

## 视觉系统

- **背景**：`#050912` 深空蓝黑、径向冷光与极细噪声；顶部一条跨页的经线刻度。`starfield` Canvas 画低密度星点与缓慢漂移，`prefers-reduced-motion` 时静止。
- **色板**：主文字为冷米白；辅助文字为低对比蓝灰；琥珀色（`#ffb65c` 附近）用于核心强调/数字；冰蓝（`#92d9ff` 附近）用于轨道与网络；状态绿仅用于 running/online 等状态。
- **排版**：品牌与节标题用衬线展示字体（Georgia / Noto Serif / 系统衬线回退），正文用系统无衬线栈；数字与元信息用等宽字体。全中文/英文双语小标（如 `01 PROCESSES · 进程`），让仪表读数有技术期刊感。
- **边框与材质**：1px 冷蓝细线，圆角克制；面板不做大块玻璃模糊，只做淡淡内阴影和角标（° 00、° 90 等装饰刻度），保持信息密度和对比度。
- **动效**：只在状态变化处（星点漂移、链路呼吸、表格进入/计数 transition）；没有无限滚动字幕。减少动画偏好会关闭或缩短非必要动效。

参考截图：[首屏](screenshots/control-room.png)、[整页](screenshots/control-room-full.png)、[移动端 390×844](screenshots/control-room-mobile.png)。

## 信息架构（单页控制台）

1. **Masthead**：品牌、`station·观测站`（user@host）、LINK 状态、时钟（服务端校准 + 本地 tick）、uptime、日期/时区。  
2. **00 轨道总览**：大标题「今夜观测 N 条执行轨迹」、一话描述、开机时间/同步时间/Node、轨道星图（进程、线程、协程三色轨迹）、四个核心指标卡（进程/线程/协程/网络）。  
3. **01 进程表**：PID、PPID、命令名、状态、线程数、启动时间；包括已结束记录。  
4. **02 并发轨道**：线程/协程两个 tab；有记录数徽标。Tab 用正确的 `role=tablist` / `aria-selected` / aria-controls 语义；键盘可切。  
5. **03 网络**：8 个网络统计卡、监听器表（含可点击的 URL）、最近请求表、网络事件文本。  
6. **04 文件系统 + 05 事件日志**：VFS footprint 条与文件/目录/节点数，最近 `seq` 的内核事件列表。  
7. **06 观测终端**：右侧固定列。提示符/cwd、可滚动的 `role=log` 输出、快捷命令 chips（ps / threads / coros / netstat / uptime）与输入 composer；Enter 提交，Shift+Enter 换行，Esc 清空，上下箭头翻历史。请求发送中按钮忙态不会抢焦点。  
8. **Colophon**：品牌版本、Node 版本、平台、RSS/Heap、轮询节律。

响应式：在窄屏（≤900/600px 等断点）改为单列；终端仍在文档流末尾可操作。390×844 下没有横向溢出，输入框保持 272px 宽（CDP 实测）。

## 信息可信与状态处理

- `online` 时才显示实时状态；请求失败切到 `offline` 并在所有占位处显示离线提示，不展示上一次假数据当新数据。恢复后自动重绘。
- 不把「现在的执行轨迹」误写成持久历史：计数从快照 `counts` 读取，活跃vs 已终止由列表里的 state 再派生，二者分开展示。
- 轮询为 2 秒；不使用 Server-Sent Events/WebSocket，减少复杂度且方便审计。
- 列表由 DOM 文本构造（`textContent`），不使用 `innerHTML` 插入远端内容；命令输出作为等宽文本展示，避免 HTML 注入。
- 前端无框架、无 CDN、无第三方字体、无外部图片与内联数据 URI 之外的资源。一个 `index.html` + 两个静态文件即完整 UI。

## 可访问性

- 跳至观测终端的 skip link；header/main/aside/footer 地标；`role=log aria-live=polite` 的输出区；`aria-busy` 与 `aria-live` 状态提示；按钮有明确可见文本或 aria-label。
- `prefers-reduced-motion` 全局关动画；`color-scheme: dark`；自定义焦点样式可见。
- 关键文本/背景对比、命中区域等由 CSS 与自动化验收保证；浏览器验收记录零 console error。

## 为什么还做了 GUI（用户说可以不做）

内核与网络才是必需项。控制台是「可选的观测窗口」：它由 OS 自己的 HTTP 服务托管，直接用同一份 `kernel.snapshot()` 与 `ShellSession`，不是另外写一套演示数据。它的存在让「进程、线程、协程、网络」三分钟可被看见与操作，也是对外最直观的可靠性展示。
