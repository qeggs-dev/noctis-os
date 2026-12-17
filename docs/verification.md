# 验证记录与复现方法

> 验证时间：2026-12-18 凌晨（Asia/Shanghai）。环境：Node.js 24.x，Windows；可选控制台用本机 Edge 的 CDP 无头模式。所有命令都从仓库根目录执行。

## 一条命令

~~~bash
npm test          # node --test --test-isolation=none → 140 tests / pass 140 / fail 0
npm run verify    # node tools/verify.mjs → 7 项全部 PASS
~~~

`node tools/verify.mjs` 的一次完整运行输出（时间数字每轮略有差异）：

~~~text
NOCTIS verify
  [PASS] seed image         NOXFS/1 verified; sha256 matches deterministic rebuild; 12 files, 14 dirs, 6589 bytes payload
  [PASS] test suite         140 tests passed, 0 failed (2.3s)
  [PASS] CLI + persistence  boot → command → flush → second boot restored /home/guest/verify.txt
  [PASS] concurrency demo   CLI run exited 0: coroutine round-robin, 4 threads sharedTotal=4, child processes alpha/beta code 0
  [PASS] external network   DNS + HTTPS GET https://example.com → HTTP 200, 577 bytes in 662 ms
  [PASS] public scan        63 text files checked; no host-local paths, private IPs or identifiers
  [PASS] browser UI         8 checks passed: live telemetry, shell, concurrency demo, external fetch, tab switch, 390px mobile, zero console errors; screenshots refreshed (13.4s)

Summary: 7 passed, 0 failed, 0 skipped
~~~

可选项：`node tools/verify.mjs --offline`（跳过外网验证与 UI 的外网 fetch；其余保留）、`--no-browser`（跳过浏览器 UI，适合 CI 无桌面环境）。外网不可达时 `external network` 会标 FAIL；这符合「能够连接网络」的验收要求，不要把它当可选绿勾。

## 测什么

`test/` 共 11 个测试文件、140 个 `test()` 用例。覆盖：

| 领域 | 测试文件 | 关键断言 |
|---|---|---|
| VFS | `vfs.test.js` | 路径规范化、`..` 不逃逸根、同步读写、递归复制/合并原子性、重命名覆盖规则、mode、JSON 快照 round-trip、prototype 敏感名字 |
| NOXFS 镜像 | `image.test.js` | 信封校验、SHA-256 稳定性、base64 数据保真、篡改/坏结构拒绝、空目录保留 |
| 协程 | `coroutines.test.js` | 轮转顺序、thenable 等待/resume/throw、未捕获异常、步数统计、`cancelForPid`、非生成器拒绝 |
| 线程 | `threads.test.js` | 返回值/失败传播、`AsyncLocalStorage` 上下文跨 `await`、共享闭包、未 join 的失败不产生 unhandled rejection、结算回调 |
| 进程与 `os` | `process.test.js` | 独立 VM 全局、`os.proc.exit`、未捕获异常、语法错误记录、cwd/chdir、子进程、线程 join、协程 waitAll、主线程先返回 → `exiting` → 线程完成后 `exited`、`kill`→137、`/proc` 与 JSON 可序列化快照 |
| Shell | `shell.test.js` | cd/ls/cat/mkdir/cp/mv/rm、管道、`&&`/`||`/`;`、`>`/`>>`/`<`/`2>`、`$?`、变量展开、语法错误=2、未知命令=127、run/spawn/wait、history/sysinfo 等 |
| parser | `parser.test.js` | 引号、空引号、转义、注释词边界、操作符紧贴、任意位置重定向、fd 前缀、所有语法错误 |
| 网络/HTTP | `net.test.js`、`http.test.js` | DNS 解析、回环 HTTP 服务请求、真实 https://example.com 已验证（手工+verify）、gzip/br/chunked、重定向与敏感头剥离、超时、maxBytes、TCP 监听/交换、handler 抛错 500、并发 closeAll、`Router`/MIME |
| 启动与持久化 | `boot.test.js` | 种子校验、flush、第二进程恢复、损坏盘报错、篡改摘要检测、`--fresh` 重开、缺种子提示、注入时钟 uptime |
| 控制台 API | `dashboard.test.js` | 静态三文件、`/api/state` 形状、`/api/exec`、`/api/file`、非法 JSON 400、405、404、listener 显示、afterExec 回调 |

## 并发演示实跑

~~~bash
node bin/noctis.js --no-color --quiet --fresh run /home/guest/demos/concurrency.js
~~~

输出（结构固定，时间/ID 可能变）：

~~~text
NOCTIS concurrency showcase
...
coroutines  A1 → B1 → C1 → A2 → B2 → C2 → A3 → B3 → C3
            A finished | B finished | C finished
...
threads     sharedTotal=4  results=[1,2,3,4]
            worker-1#1003  worker-2#1004  worker-3#1005  worker-4#1006
...
processes   alpha pid=4 code=0 | beta pid=5 code=0
all three concurrency levels exercised. the night is yours.
~~~

- 协程按 A1 B1 C1 A2 B2 C2 A3 B3 C3 轮转。
- 线程结束后共享计数为 4、各线程返回值 [1,2,3,4]。
- 两个子进程分别在不同时长后返回 code 0；PID 连续。

## 真实网络

1. **回环**：`node bin/noctis.js run /home/guest/demos/net-tour.js`：`os.net.dns` → `os.net.fetch('https://example.com')` → `os.net.serve` 启动回环服务器 → 自己 `fetch` 得到 `{"hello":"NOCTIS","pid":2}` → `server.close()` → exit 0。
2. **外网验证**：`tools/verify.mjs` 的 `NetworkSubsystem.httpRequest('https://example.com')` 得到 HTTP 200、`Example Domain`、577 字节（2026-12-18 实测、约 662 ms）。该数字随后随网络/内容变化，仅作快照。
3. **浏览器里的真实请求**：`tools/ui-verify.mjs` 通过页面 `/api/exec` 输入 `net fetch https://example.com`，等待 `Example Domain` 出现在 transcript 中（真实浏览器 + 真实 TCP/TLS）。
4. 测试还覆盖了 `httpRequest` `opts.signal` 中止在途请求、`maxBytes`、超时、重定向、压缩与 `listenTcp` 回显等（见 `net.test.js`）。

## 真实浏览器验收

`node tools/ui-verify.mjs` 启动一个**全新的内存内核**、在其临时回环端口上挂控制台，使用 CDP（`tools/cdp.mjs`，无 Playwright 依赖）操作本机 Edge headless，随后清理。8 项检查全部通过：

1. 页面加载到 `body.dataset.link === "online"`，四大遥测面板和 Shell 输入存在；
2. 页面 Shell 输入 `uname -a`，transcript 出现 `NOCTIS noctis 0.1.0`；
3. 页面 Shell 输入 `run /home/guest/demos/concurrency.js`，出现 `all three concurrency levels exercised.`；
4. 页面 Shell 输入 `net fetch https://example.com`，出现 `Example Domain`；
5. 2 秒遥测轮询后 `worker-1` 等线程与 `concurrency.js` 进程出现在表中，状态保持 online；
6. 点击协程 tab（`#tab-coroutines`）→ `aria-selected=true`，表格显示已完成的 `ticker` 协程；
7. 1440 级窗口下 `innerWidth=1416`、`scrollWidth=1416`（无横向溢出）；截首屏与整页图；
8. 用 `Emulation.setDeviceMetricsOverride` 模拟 390×844：`innerWidth=scrollWidth=390`、Shell 输入宽 272px；截移动端图；恢复；全程 0 条 console error / runtime exception。

输出的 `measurements`（最近一次）：desktop `{innerWidth:1416, innerHeight:1008, scrollWidth:1416, scrollHeight:2629, overflow:false}`；mobile `{innerWidth:390, innerHeight:844, scrollWidth:390, scrollHeight:3971, overflow:false, inputWidth:272}`。桌面窗口并非 1440 精确内宽：`--window-size` 是外窗尺寸，验收用真实内宽与 `scrollWidth` 比较；没有用 device-metrics 把桌面强行改成别的尺寸（移动端模拟仅用于响应式验证）。

### 截图

| 文件 | 内容 |
|---|---|
| [control-room.png](screenshots/control-room.png) | 1440-class 首屏，真实执行过并发与网络演示后的状态 |
| [control-room-full.png](screenshots/control-room-full.png) | 同状态整页（含文件系统、事件日志、colophon） |
| [control-room-mobile.png](screenshots/control-room-mobile.png) | 390×844 设备视口首屏 |

截图由 `node tools/ui-verify.mjs` 每轮覆盖刷新；因此其中的时钟、uptime、请求统计、进程/线程数会随每次运行而变化（其余结构、文案、计数语义不变）。

### 浏览器自动化是怎么做的

`tools/cdp.mjs` 首先从 `NOCTIS_BROWSER` 或平台环境变量（`ProgramFiles(x86)`、ProgramFiles 等）找 Edge/Chrome，启动 headless、分配临时 `user-data-dir` 与空闲调试端口，连上页面 WebSocket，然后：`Page.enable / Runtime.enable / Log.enable` → `Page.navigate` → 等待 `readyState` → 用 `Runtime.evaluate` 驱动真实的 input 事件 / form.submit() → `waitFor` → `Page.captureScreenshot`（整页用 `captureBeyondViewport` + `cssContentSize`）。清理时 `Browser.close`，失败时子进程也会终止并删临时 profile。

## 手工验收（可选）

~~~bash
# 1) 启动并看看
node bin/noctis.js --fresh
# 2) 在内置 shell 中：
sysinfo
run demos/concurrency.js
threads
coros
run demos/net-tour.js
net serve 8080 /www        # 浏览器打开 http://127.0.0.1:8080/
net fetch https://example.com
netstat
# 3) 另开一个终端：控制台
node bin/noctis.js serve --port 7341
# 打开 http://127.0.0.1:7341/ 输入 ps / threads / coros / netstat 等
~~~

## 没有（或不能）验证的事

- 未在 Linux/macOS 上实机运行（代码只用 Node 跨平台 API；Windows 上实测）。
- 没有安全审计/渗透测试；`node:vm` 不是安全边界。不要把控制台暴露到不可信网络。
- 没有规模化/压力测试、长期稳定性测试、崩溃恢复一致性测试；`threads/coros` 历史 Map 无 GC。
- 没有压缩磁盘占用、限速、多用户、资源配额、守护进程监督。这些都写在[边界](boundaries.md)。
- 本验证文档中的外网字节数/耗时是 2026-12-18 的快照；网络内容与路由可能变化。
