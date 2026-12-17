# 并发模型：进程、线程、协程

NOCTIS 在同一内核里并排提供三类原语。它们不是同义词：隔离边界、共享范围、调度方式都不同。

| 原语 | 谁调度 | 共享什么 | 不共享什么 | 标识 | 典型创建方式 |
|---|---|---|---|---|---|
| **进程 Process** | 内核 ProcessManager + 事件循环 | VFS、网络、内核事件 | VM 全局对象（独立 `node:vm` 上下文）、cwd/env、输出 sink | PID | `os.proc.spawn()`、Shell `run` / `spawn` |
| **内核线程 Thread** | 内核 ThreadManager（共享事件循环上的 async 流） | 本进程的全局、闭包、堆、cwd、fd | 其它进程的 Realm | TID | `os.thread.spawn(async () => {…})` |
| **用户态协程 Coroutine** | CoroutineScheduler（显式轮转） | 本线程中的闭包与对象 | 独立栈；只能通过 `yield` 主动让出 | CID | `os.coro.spawn(function* () {…})` |

> 三者都是**协作式**的：Node 的事件循环承载 I/O 并发，但没有抢占式时间片或 CPU 并行。同步死循环会阻塞整个宿主事件循环。

## 进程

~~~js
// 每个 VFS 里的 .js 文件都可直接作为进程运行：
//   node bin/noctis.js run /home/guest/demos/concurrency.js
print('pid=' + os.proc.pid + ' ppid=' + os.proc.ppid);

const child = os.proc.spawn('/home/guest/demos/child.js', ['alpha', '20'], { name: 'alpha' });
const done = await child.wait();  // { pid, ppid, state, exitCode, stdout, stderr, ... }
print('child code=' + done.exitCode);

os.proc.exit(7);                   // 正常退出码 7（抛出内部 ProcessExit 哨兵）
~~~

- `os.proc.spawn(script, args, options)` 返回 `{ pid, name, wait(), kill() }`，不等待。
  - `options`：`name`、`cwd`、`env`（与父 env 合并）、`detach: true`（不继承父子进程的 stdout/stderr sink）。默认继承输出 sink，所以父进程看到的子输出通常直接进入同一终端/采集器。
  - `wait()` 返回进程快照并附带 `stdout` / `stderr` 捕获文本。
- `os.proc.exit(code)` 立即结束当前进程（可以跨 `await` 抛出）；未捕获异常使状态为 `failed`、退出码 1，错误栈写入快照 `error` 与事件日志。
- `os.proc.kill(pid)` 是协作式 SIGTERM：置 `killed` 标记、`AbortController.abort(ProcessExit(137))`；正在 `os.sleep` 的等待会立刻抛出并终止。纯 CPU 循环无法被抢占。
- `os.proc.list()` / Shell `ps` 显示所有进程，包括已结束的：状态 `running / exiting / exited / failed / killed`。
- 退出语义：主线程完成后若还有本进程的线程在运行，状态为 `exiting`，最后一个线程结束后才 `exited`。进程终结时剩余协程被 `cancelForPid`，再进行中的 `os.sleep` 会以 137 结束。父进程退出不会自动杀死子进程；子进程的 `ppid` 保持数字，仅作记录。
- 每个进程有独立的 VM 上下文。以下代码不会泄漏到另一个进程：

~~~js
globalThis.secret = 42;   // 仅当前进程可见
const preview = os.proc.spawn('/home/guest/probe.js'); // probe.js 里 typeof secret === 'undefined'
~~~

- 源码中的顶层 `this` 不是 `globalThis`（脚本被包在 `async (os, args) => {}` 内）；需要全局状态时显式写 `globalThis`。
- 参数：`args` 是传给脚本的字符串数组（从脚本视角是函数参数，也作为全局 `os.args`）。`os.pid/ppid/version` 直接可用。

### 启动与 shell 的进程

- PID 1 是 `/etc/init.js`：打印一行、写事件，然后 `await os.sleep(2147483647)` 常驻。
- `nsh` 的 `run file.js args…` 新开进程并等待；`spawn file.js args…` 立即返回 PID 并继承 `liveWrite`（交互式终端直写；控制台 API 下会落入缓冲；`wait <pid>` 等待完成）。`js '…'`、`./file.js` 同样走进程装载路径。
- Shell `wait <pid>`、`kill <pid>`、`threads [pid]`、`coros [pid]` 分别观察/操作这些对象。

## 内核线程

~~~js
let total = 0;

const h1 = os.thread.spawn(async () => {
  const me = os.thread.current();  // { tid, pid, name }
  await os.sleep(10);              // I/O 等待期间其它线程继续
  total += 1;
  return 'one';
}, { name: 'worker-1' });

const h2 = os.thread.spawn(async () => { await os.sleep(5); total += 2; });

const results = await Promise.all([h1.join(), h2.join()]);
print(total, results.join(','));      // 3 one
~~~

- `os.thread.spawn(fn, {name})` → `{ tid, name, join() }`。`join()` 返回 `fn` 的返回值；线程抛错时 `join()` 拒绝，记录状态 `failed` 并写事件日志（未 join 也不会产生未处理的拒绝）。
- `os.thread.current()` 读取 `AsyncLocalStorage` 上下文，在跨 `await` 后依然正确；在非内核线程上下文里返回当前 `main`。`os.thread.list()` 返回本进程线程记录。
- 所有线程共享同一个 Realm 的闭包/堆/`globalThis` 与该进程的 `os.env`、cwd，所以闭包变量修改（JavaScrip 单线程执行 + `await` 让出）是共享的；没有数据竞争，但存在交错。
- `ThreadManager` 记录 `kind: main|worker`、`state: running|completed|failed`、时间戳、错误栈与结果摘要。`threads [pid]` 显示最近 50 条（总计最多 200 条快照）。
- 这些线程是 **内核线程抽象**，不是 `worker_threads` 的 OS 级并行；一个 Node 进程里的多个 async 流共享调度。若需要多核并行，NOCTIS 目前不提供；这属于边界而不是承诺。

## 用户态协程

~~~js
const trace = [];
function* ticker(tag, n) {
  for (let i = 1; i <= n; i++) {
    trace.push(tag + i);
    if (i === 2) yield os.coro.sleep(2);  // yield thenable → 进入 waiting，由调度器 await
    else yield 0;                          // 普通值 → 放回队尾，立即让出
  }
  return tag + ' done';
}

const cs = [os.coro.spawn(ticker, 'A', 3), os.coro.spawn(ticker, 'B', 3), os.coro.spawn(ticker, 'C', 3)];
print(await Promise.all(cs.map((c) => c.join())));
await os.coro.waitAll();                  // 等待本进程所有活跃协程
print(trace.join(' → '));                 // A1 → B1 → C1 → A2 → B2 → C2 → A3 → B3 → C3
~~~

- `os.coro.spawn(genFn, ...args)` → `{ cid, name, join() }`。必须是生成器函数；传普通函数会抛 `TypeError`。名称默认取函数名，否则 `coro-<cid>`。
- 调度器用 `setImmediate` 每轮只走**一步**，普通 `yield` 的值会原样成为下一次 `next(value)` 的返回值，并重新排到队尾（round-robin）。
- 若 `yield` 的是 thenable（Promise 等）：状态变 `waiting`；resolve 后以值恢复；reject 时按生成器语义把错误抛入 `yield` 处。`os.coro.sleep(ms)` 返回可用于 `yield` 的 Promise。
- `os.coro.waitAll()` 等本进程所有活跃协程清零。注意它会等待**当前**已存在以及期间新增的活跃协程直到集合为空；不要在协程无限自增时无条件等待。
- `os.coro.join(cid)` 取结果并在失败时拒绝。`os.coro.list()` / `os.coro.stats()` 给出 CID、PID、TID（创建所在线程）、状态、步数、让出次数；`coros` 显示最近记录。
- 协程不是线程：它们不通过内核线程池；全部步骤在当前线程的调度回合里串行执行。协程不跨进程，调用 `os.coro.waitAll` 只等本 PID 的协程。

## 三者如何组合

`/home/guest/demos/concurrency.js` 一次展示全部：

1. 3 个协程轮流 `yield` 并返回结果；
2. 4 个线程在 `await os.sleep` 上重叠，结束时共享计数 `sharedTotal = 4`；
3. `os.proc.spawn` 启动另两个独立 VM 上下文的子进程（`alpha`、`beta`），各自以不同睡眠时长并发运行并通过 `wait()` 回收。

真实输出摘录：

~~~text
coroutines  A1 → B1 → C1 → A2 → B2 → C2 → A3 → B3 → C3
threads     sharedTotal=4  results=[1,2,3,4]
processes   alpha pid=4 code=0 | beta pid=5 code=0
~~~

## 状态与观测速查

| 看什么 | Shell | 内核对象 | `os` API |
|---|---|---|---|
| 进程 | `ps` | `kernel.processes.list()` | `os.proc.list()` |
| 线程 | `threads [pid]` | `kernel.threads.list(pid)` | `os.thread.list()` |
| 协程 | `coros [pid]` | `kernel.coros.list(pid)` | `os.coro.list()` / `stats()` |
| 一致快照 | `sysinfo` / `uptime` | `kernel.snapshot()` | `os.system.info()` |

`kernel.snapshot().counts` 的 `processes/threads/coroutines` 是**累计记录数**，`activeProcesses/activeThreads/activeCoroutines` 是当前活跃数。记录永不在运行期删除（有上限截断历史显示）；进程表、线程表、协程表都在内存中，重启即清空。

## 已知边界

- 没有抢占、没有 CPU 多核并行、没有优先级反转保护、没有实时调度。
- `os.proc.kill` 不能打断纯同步死循环；它会等该 JS 栈返回后才有机会到达退出检查。
- 进程环境隔离基于 `node:vm`，**不是安全沙箱**。仅运行你信任的脚本。
- `os.coro.waitAll` 是 per-process 的；退出时未完成的协程会被取消，结果不再可靠。
- 具体错误码/栈信息是文本，没有结构化异常表；`kill` 固定使用信号名 `SIGTERM` 与退出码 137。
