# NOCTIS 架构

> 这份文档描述实际实现；源码是最终依据。

## 1. 范围与固件边界

NOCTIS 是**JavaScript 原生操作系统原型**，不是一个 Linux 发行版，也不声称替代内核。Node.js 22+ 作为「固件」提供宿主进程、事件循环、`node:vm`、`node:async_hooks` 与底层系统 API（文件宿主、DNS、socket、TLS、HTTP 传输、压缩、计时器）。

固件边界之上均为本仓库 JS：

| 层 | 组成 | 责任 |
|---|---|---|
| 引导 | `bin/noctis.js`、`src/kernel/boot.js` | 解析选项，读取并校验镜像，装配内核，启动 PID 1 |
| 内核 | `kernel.js`、`process.js`、`threads.js`、`coroutines.js`、`syscalls.js` | 进程表、线程/协程记录、`os` 系统调用面、事件、`/proc` |
| 存储 | `vfs.js`、`image.js`、`storage.js` | 同步内存树、NOXFS/1 镜像、原子落盘 |
| 网络 | `net.js`、`http.js`、`net/content.js` | DNS、HTTP(S)、TCP、监听器、请求记录与统计 |
| Shell | `src/shell/*` | 词法/语法、管线/重定向、内建命令、JS 程序装载 |
| 控制台 | `src/dashboard/server.js`、`ui/*` | 由 OS 自己的 HTTP 服务托管的可选观测与 Shell 页面 |
| 种子 | `system/**` → `dist/noctis.noxfs` | 引导时挂载的逻辑文件树（含演示程序、`/etc/init.js`、`/www`） |

**没有**系统命令代理：`ls`、`cat`、`grep`、`ps`、`net` 等全部是 `src/shell/builtins-*.js` 的 JS 函数，不会去调用宿主机的 shell。

## 2. 启动链

~~~
bin/noctis.js
  → boot({ storage, seedPath, fresh, init })
      → 读取磁盘（如果不 fresh）：verifyImage → imageToVfs
      → 或读取种子：verifyImage → imageToVfs（SHA-256 不匹配即硬失败）
      → new Kernel({ vfs, network, hostname, username })
      → kernel.start() → 从 /etc/init.js 创建 PID 1（独立 VM 上下文）
      → 返回 { kernel, trace, flush, shutdown }
  → ShellSession / 演示程序 / 控制台
~~~

- 种子镜像：`dist/noctis.noxfs`（由 `tools/build-image.mjs` 从 `system/` 以固定 epoch 确定性构建）。
- 持久盘：默认 `<cwd>/.noctis/disk.noxfs`；每次写入磁盘都是整张 NOXFS 快照。
- `fresh` 会忽略旧盘，完整从种子重开；**不会静默丢弃损坏的盘**：校验失败时给出可读错误，需显式 `--fresh`。
- PID 1 的 `/etc/init.js` 打印一行启动日志，随后 `await os.sleep(2147483647)` 常驻；内核 `shutdown()` 向它发协作式 SIGTERM。Shell 本身是宿主层的命令会话，不是进程；它拉起的程序才是进程。

## 3. 内核对象

### 3.1 进程 ProcessManager（`src/kernel/process.js`）

- pid 顺序分配（PID 1 是 init）；字段含 ppid、cwd、env、args、script、主线程 tid、状态、退出码、错误、时间戳。
- 每个进程拥有一个独立的 `vm.createContext` 全局环境。脚本被编译为 `(async (os, args) => { … })`，因此顶层 `await` 可用；闭包、全局对象不会跨进程共享。
- 进程通过 `os.proc.spawn(script, args, options)` 或 Shell 的 `run` / `spawn` 创建。子进程默认继承父进程的 cwd、env 与输出 sink。
- 状态机：`running → exiting → exited`；未捕获异常为 `failed`（exitCode 1）；`kill()` 发协作式 SIGTERM 并中止 `os.sleep` 等等待，最终为 `killed`（137）；`os.proc.exit(code)` 为正常退出。
- 主线程返回后，若还有本进程的线程在跑，状态停在 `exiting`；最后一个线程结束后才 `exited`。**不**自动等待未 `waitAll` 的协程——进程退出时会取消剩余协程。
- 进程隔离是**语言级 VM 隔离**，不是安全沙箱（见[边界](boundaries.md)）。

### 3.2 线程 ThreadManager（`src/kernel/threads.js`）

- 每个进程至少有一个 `main` 线程；`os.thread.spawn(fn, {name})` 创建**内核可见线程**。所有线程共享该进程的 VM 全局、闭包、cwd 与输出 sink。
- 实现：`node:async_hooks` 的 `AsyncLocalStorage` 记录当前 `{pid, tid, name}`；线程本质是共享同一 Realm 的异步执行流，由 Node 事件循环调度。`join()` 返回其最终值；失败被记录并传播给等待者，但不会造成未处理拒绝（内部有 catch）。
- 线程状态 `running / completed / failed`；超时、计数都存于 `ThreadManager`。`kill` 不中断不可抢占的同步代码，但睡眠等待会收到取消信号。
- 线程不是 CPU 并行：它是协作式 I/O 并发。同步死循环会卡住事件循环。

### 3.3 协程 CoroutineScheduler（`src/kernel/coroutines.js`）

- 协程是生成器函数 `function*`；`os.coro.spawn(fn, ...args)` 后由调度器维护 `ready / waiting / running / done / failed / cancelled`。
- 调度器每轮用 `setImmediate` 取队首协程执行一次 `next()`，再把普通 `yield` 的值回送并放到队尾（轮转）。`yield thenable` 会把协程置为 `waiting`，resolve 后带回结果、reject 则通过 `iterator.throw()` 进入生成器。
- `os.coro.waitAll()` 等待本进程全部主动协程收束；`os.coro.join(cid)` 取单个返回值。`cancelForPid` 在进程终结时取消未完成的协程。
- 记录：`steps`、`yields`、创建/结束时间、tid 来源、名字；可通过 `os.coro.list()/stats()` 或 Shell `coros` 查看。

### 3.4 系统调用面（`src/kernel/syscalls.js`）

每个进程获得一份独立的 `os` 对象（闭包绑定 pid/cwd/env 与中止信号）：`os.fs.*`、`os.proc.*`、`os.thread.*`、`os.coro.*`、`os.net.*`、`os.sleep`、`os.system.info()`、`os.stdout` 等。完整参考见 [api.md](api.md)。

VM 沙箱还提供 `print`、`console`、`Buffer`、`URL`、`URLSearchParams`、`TextEncoder/TextDecoder`、`structuredClone`。不注入宿主 `process`、`require`、定时器或文件系统引用。**VM 不是安全边界**：恶意脚本仍可能通过原型链等方式逃逸，仅用于教学/本地演示。

## 4. 存储：NOXFS/1

- `VFS`：同步、内存中的树；POSIX 规范化（`.` 折叠，`..` 越过根抛 `EINVAL`），错误带 `code`（ENOENT/EEXIST/ENOTDIR/EISDIR/ENOTEMPTY/EINVAL）。方法包括 stat/readdir/readFile/writeFile/appendFile/mkdir/rm/copy/rename/touch/usage/snapshot/fromSnapshot。
- 快照是 JSON 安全的：目录/文件节点带 mode、modified 与 base64 `data`；空目录保留。`VFS.fromSnapshot` 严格校验，循环或坏结构会被拒绝。
- `image.js`：信封 `{ magic: "NOXFS/1", label, createdAt, snapshot, sha256 }`。`sha256` 是 `stableStringify(snapshot)` 的小写十六进制摘要；篡改抛 `ImageError`（`EINTEGRITY`）。`verifyImage` 返回 `{ok:true, …image, image}`。
- `FileStorage` 写临时文件后 `rename` 覆盖（对 Windows 的短暂 EPERM 做一次显式替换）；`MemoryStorage` 用于测试/临时启动。
- `kernel.refreshProcfs()` 把实时数据写入 `/proc/version, uptime, meminfo, hostname, processes, threads, coroutines, net/tcp`；每次 Shell 命令结束、`snapshot()` 前同步。它只反映最新状态，不是独立 procfs 实现。

## 5. 网络（摘要）

`NetworkSubsystem` 建立在 Node 的 `dns` / `net` / `http` / `https` 原语上，向上提供 NOCTIS 自己的抽象：`dnsLookup`、`httpRequest`（重定向、解压、chunked、超时、限额、AbortSignal）、`listenHttp`（返回式 handler 或 Node 风格 res）、`listenTcp` / `tcpExchange`、`snapshot()` 与 `closeAll()`。它维护统计、50 条最近 HTTP 请求、监听器表和最近网络日志；所有 socket/server 都挂 error 监听器。

控制台就是这层网络的普通消费者：`startDashboard` 调 `kernel.network.listenHttp` 监听回环地址，托管 `ui/` 静态资源与 `/api/state`、`/api/exec`、`/api/file`、`/api/health`。详见 [network.md](network.md)。

## 6. 统一状态与观测

`Kernel.snapshot()` 产生可 JSON 序列化的全量遥测：`identity、clock、counts、processes、threads、coroutines、network、filesystem、events、system`。`counts.processes / threads / coroutines` 是**累计记录总数**（与前端「活跃 n · 已终止 n」一致），`counts.activeProcesses / activeThreads / activeCoroutines` 是当前活跃数；`counts.listeners` 为监听器数，`connections` 为进行中的 HTTP 请求数。`Kernel.events` 是 400 条环形日志，带单调 `seq` 与时间戳。

`/proc` 文件和 `/api/state` 读取的是同一份状态；控制台每 2 秒轮询一次，不推送也不修改输入焦点。所有记录都只在内存中，重启后进程/线程/协程/事件历史清零，只有 VFS 会落盘。

## 7. 依赖方向（避免循环）

- `vfs.js` 不依赖其它内核模块；`image.js` 依赖 `vfs.js`；`coroutines.js` / `threads.js` / `events.js` 独立。
- `process.js` 依赖 `threads.js`、`syscalls.js`；`syscalls.js` 只使用传入的 `kernel` 门面。
- `kernel.js` 组装上述部件并依赖 `net.js`；`boot.js` 依赖 `vfs/image/kernel/storage`；`shell/` 通过 `kernel` 门面访问全部能力。
- `src/dashboard/server.js` 只通过 `kernel.snapshot()`、`ShellSession` 与 `kernel.network` 工作，前端不直接接触内核对象。
