# `os` 系统调用 API

每个 NOCTIS 进程在自己的 `node:vm` 上下文中运行，接收一个闭包绑定于该进程的 `os` 对象。本页以源码 `src/kernel/syscalls.js` 为准。

~~~js
// 一个完整的 NOCTIS 原生程序
const me = os.thread.current();
print('pid=' + os.proc.pid + '  thread=' + me.tid + '  args=' + args.join(','));
await os.fs.writeFile('hello.txt', 'hello from pid ' + os.proc.pid + '\n');
const text = os.fs.readFile('hello.txt');
const res = await os.net.fetch('https://example.com');
print(res.status, os.cwd(), text.trim());
~~~

## 沙箱全局

| 名称 | 说明 |
|---|---|
| `os` | 本页的系统调用对象；同一进程的所有线程共享这一份对象 |
| `args` | 传给当前进程的字符串数组（同 `os.args`，冻结副本） |
| `print(...items)` | 类似 `console.log`，写 stdout，末尾加换行；对象用 `util.inspect` 格式化 |
| `console` | `log/info/debug` → stdout；`warn/error` → stderr；`dir` → stdout |
| `Buffer`、`URL`、`URLSearchParams`、`TextEncoder`、`TextDecoder`、`structuredClone` | 宿主提供的标准 JS 对象 |

**不提供**：`process`、`require`、`module`、`exports`、Node 定时器、`fetch`、宿主的 `console` 之外的全局文件/socket 引用。这不是安全边界（见[边界](boundaries.md)）。

## 顶层字段与方法

| 成员 | 说明 |
|---|---|
| `os.version` | 版本字符串，如 `"0.1.0"` |
| `os.args` | 冻结的参数数组 |
| `os.pid`、`os.ppid` | 当前进程 PID / 父 PID |
| `os.sleep(ms)` | Promise；可被进程 kill 的 `AbortSignal` 中断（以 ProcessExit 137 结束） |
| `os.now()` | 当前毫秒时间戳（内核时钟 `kernel.now()`） |
| `os.monotonic()` | 宿主 `performance.now()` 毫秒 |
| `os.cwd()` | 当前进程 cwd 的绝对 VFS 路径 |
| `os.chdir(path)` | 切换 cwd（相对路径按旧 cwd 解析），返回新路径；非目录抛错 |
| `os.getenv(name, fallback="")` / `os.setenv(name,value)` | 读写当前进程环境变量（值统一转字符串） |
| `os.env` | 当前 env 的**只读副本对象**（getter 每次返回新对象） |
| `os.stdout.write(text)` / `os.stderr.write(text)` | 写入内核捕获的输出流（各自保留最后 64 KiB） |
| `os.print(...items)` | 同全局 `print` |
| `os.log(message)` | 写一条 `source:"user"` 的内核事件，内容带 `[pid]` 前缀 |

### 文件系统：`os.fs`

所有路径都经 `joinPath(proc.cwd, path)` 解析（相对路径相对当前进程 cwd；绝对路径从 VFS 根开始）。操作是**同步**的，直接修改共享 VFS；成功后没有自动落盘，调用方/Shell 退出时由 `system.flush`/`shutdown` 处理。错误是带 `code` 的 `VfsError`（见 [architecture.md](architecture.md)）。

| 方法 | 返回 / 行为 |
|---|---|
| `stat(path)` | `{ name, type:"file"|"dir", size, modified, mode }`；另有不可枚举的 `isFile()`/`isDirectory()` |
| `exists(path)` | 布尔；非法/缺失返回 `false`，不抛 |
| `readFile(path, encoding="utf8")` | 默认返回 UTF-8 字符串；可传 `'buffer'`/其它 Buffer 支持的编码（实际实现：encoding 省略时 utf8——如需 Buffer 请用 `readBuffer`） |
| `readBuffer(path)` | 返回 Buffer 副本 |
| `writeFile(path, data, options={})` | `data` 可 string/Buffer/Uint8Array/ArrayBuffer；`options` 同 VFS（`append`、`mode`、`encoding`）；缺父目录 ENOENT |
| `appendFile(path, data)` | 追加写入（文件不存在时创建） |
| `readdir(path=".")` | 排序后的名字数组 |
| `entries(path=".")` | 排序后的 stat 数组（name,type,size,modified,mode） |
| `mkdir(path, {recursive=false})` | 创建目录；缺父目录/已存在按 VFS 规则抛错 |
| `rm(path, {recursive=false, force=false})` | 删除；递归需 `recursive:true`；缺失且 `force` 不抛 |
| `copy(src, dst, {recursive=false, overwrite=true})` | 复制文件或（递归）目录；不能把目录复制到自身/后代/祖先 |
| `rename(src, dst)` | 重命名/移动；遵循 VFS 的覆盖规则 |
| `touch(path)` | 更新时间戳，缺失则创建空文件 |
| `resolve(path)` | 返回解析后的绝对 VFS 路径，不访问文件系统 |

### 进程：`os.proc`

| 成员 | 说明 |
|---|---|
| `os.proc.pid`、`os.proc.ppid`、`os.proc.name` | 当前进程身份（与顶层 `os.pid` 等一致） |
| `os.proc.exit(code=0)` | 立即结束当前进程；抛出内部 `ProcessExit`；主脚本顶层未捕获时被装载器捕获为正常退出码 |
| `os.proc.spawn(script, args=[], options={})` | 新建独立 VM 进程；返回 `{pid, name, wait(), kill()}`，不等待。`options`: `name`、`cwd`（相对 cwd）、`env`（与当前 env 合并）、`detach:true`（不继承父子输出 sink；默认继承） |
| `os.proc.wait(pid)` | Promise → 进程快照 `{pid, ppid, name, state, exitCode, signal, error, cwd, args, script, createdAt, startedAt, finishedAt, mainTid, threads, …}` |
| `os.proc.kill(pid)` | 协作式 SIGTERM；成功返回 `true`，不存在或已发过返回 `false`；结果状态 `killed`/exitCode 137 |
| `os.proc.list()` | 所有进程的快照数组（按 PID 升序，最多 200 条） |

`spawn().wait()` 返回快照并额外带 `stdout`、`stderr` 捕获文本。进程状态：`running → exiting → exited | failed | killed`；`exitCode` 在未结束前为 `null`。脚本编译失败会在 `spawn` 同步抛出，同时留下 `failed` 记录。

### 线程：`os.thread`

| 成员 | 说明 |
|---|---|
| `os.thread.spawn(fn, {name}={})` | 新建内核线程；`fn` 可为 async 或普通函数；返回 `{tid, name, join()}`。进程已结束/退出中抛错 |
| `os.thread.join(tid)` | 等待线程并取其返回值；失败时 Promise 拒绝 |
| `os.thread.current()` | `{tid, pid, name}`；由 `AsyncLocalStorage` 在跨 `await` 后保持准确；无上下文时退回 main 线程信息 |
| `os.thread.list()` | 当前 PID 的线程快照（TID、PID、name、kind `main/worker`、state `running/completed/failed`、时间戳、error、result 摘要） |

线程共享当前进程的 VM 上下文、全局对象、cwd、env 与输出。没有优先级、CPU 并行或抢占。

### 协程：`os.coro`

| 成员 | 说明 |
|---|---|
| `os.coro.spawn(genFn, ...args)` | 用生成器函数新建协程；返回 `{cid, name, join()}`；非生成器函数抛 `TypeError` |
| `os.coro.join(cid)` | 等该协程完成并取其 return 值；异常时拒绝 |
| `os.coro.sleep(ms)` | 返回可在 `yield` 后等待的 Promise（内部用 `os.sleep`，可被 kill 中断） |
| `os.coro.waitAll()` | 等当前 PID 全部活跃协程清零（`ready/running/waiting`） |
| `os.coro.list()` | 当前 PID 协程快照：cid、pid、tid、name、state、steps、yields、创建/开始/结束时间、error |
| `os.coro.stats()` | 全局 `{created, completed, failed, steps, contextSwitches, active, queued}`；`active` 为当前 PID 的活跃数 |

普通 `yield value` 立即让出并把 `value` 作为下一次 `next(value)` 的输入；`yield Promise` 会进入 `waiting`，resolve 值传回，reject 抛入生成器。详见 [concurrency.md](concurrency.md)。

### 网络：`os.net`

| 成员 | 说明 |
|---|---|
| `os.net.fetch(url, options={})` | 默认 GET；选项 `method/headers/body/timeoutMs/maxRedirects/maxBytes/signal`；返回 `{ok,status,statusText,headers,url,redirects,body,bodyText,bytes,elapsedMs,json()}`。非 2xx resolve 为 `ok:false`；网络/超时等拒绝 |
| `os.net.dns(host)` | `{host, addresses:[{address,family}], elapsedMs}` |
| `os.net.serve(handler, options={})` | 启动 HTTP 服务；handler 收到 `{method,url,path,query,headers,body,remoteAddress}` 并返回 `{status,headers,body}`；`options` `host`、`port`（0=自动）、`name`；返回 `{id,host,port,url,close()}` |
| `os.net.tcpExchange(options)` | `{host,port,data,timeoutMs}` → `{data:Buffer, elapsedMs, bytes}`；写完后半关闭并收完响应 |

`fetch` 的 `options.signal` 会被合并（`os.proc.kill` 的 AbortSignal 会中止在途请求）。详见 [network.md](network.md)。

### 系统信息：`os.system`

| 成员 | 说明 |
|---|---|
| `os.system.info()` | `{name,version,hostname,username,pid,processName,uptimeMs,node,platform,arch,threads,coroutines}`（threads/coroutines 是本 PID 的活跃数） |
| `os.system.memory()` | `process.memoryUsage()` 的副本 |
| `os.system.events(limit=20)` | 最新若干内核事件（JSON 对象数组） |

## 重要的语义提醒

- `pid` 从 1 起；PID 1 是常驻 init。`os.coro.waitAll` 只等协程；要让主进程等线程，请 `await handle.join()` 或 `await Promise.all`。主线程返回而线程仍活着时进程进入 `exiting`。
- `os.proc.exit` 是异常控制流；除非你确知后果，不要用 `try/catch` 吞它。用返回值（数字）也能作为退出码：脚本返回 0–255 的整数会被采用。
- 错误栈里可能带 `<noctis>` 替换的宿主路径；错误文本是给人读的，不是稳定 ABI。
- 所有 I/O 都是异步友好但 FS 是同步调用；对 VFS 的修改不保证立即持久化。
- `os` API 是兼容承诺的主要面；字段增补优先，破坏性变化会更改版本。
