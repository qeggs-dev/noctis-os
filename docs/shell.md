# NOCTIS Shell（nsh）

`nsh` 是 NOCTIS 的交互式/脚本命令行。它本身就是 JavaScript 模块，不是宿主 shell 的包装。通过 `node bin/noctis.js` 进入；提示符形如 `guest@noctis:/home/guest$ `。

## 启动方式速览

~~~bash
node bin/noctis.js                          # 交互式；stdin 可被管道喂入
node bin/noctis.js --fresh                  # 忽略持久盘，从种子启动
node bin/noctis.js --cmd "uname -a" --cmd "ps"   # 批处理，执行完退出
echo "ls" | node bin/noctis.js --quiet      # 非 TTY stdin 也按行执行
~~~

全局选项需写在 `run` / `demo` 的文件参数**之前**。`--disk`、`--seed`、`--fresh`、`--quiet`、`--no-color` 见 `--help`。持久盘默认 `./.noctis/disk.noxfs`（相对于启动时的 cwd）。

## 语法

- **词**：空白分隔；单引号 `'…'`、双引号 `"…"` 内保留空格与操作符；`\` 转义下一个字符；相邻引号段拼接；空引号产生空参数。
- **注释**：`#` 在词首时到行尾为注释。
- **列表连接**：`|` 管道；`&&` 成功才继续；`||` 失败才继续；`;` 顺序连接。单个末尾 `;` 允许。
- **重定向**：`<`、`>`、`>>`、`2>`、`2>>`，可带任意数字 fd 前缀（`0`–`2` 有语义）；可出现在简单命令任意位置，按从左到右生效。
- **变量展开**：`$NAME`、`${NAME}`、`$?`（最近一次列表的退出码）；词首的 `~` 展开为 `$HOME`。没有展开的单引号内容也会参与展开（解析器不保留引号元数据）——这是 nsh 与 POSIX shell 的已知差异。
- **没有**：通配符展开（`*` 原样传参）、命令替换 `$(…)`、算术展开、here-doc、后台 `&`、作业控制、函数、别名、可执行权限检查。后台运行用 `spawn` 内建命令。
- 管道的中间结果是**内存中的文本**（整段收集后再传给下一个命令），不是流式字节管道；二进制请用 `--save` 或 JS API。

### 执行与退出码

- 顺序执行列表，按连接符决定是否跳过；`$?` 会在每个列表执行后更新。
- 退出码：`0` 成功；`1` 一般错误；`2` 语法错误；`127` 找不到命令。`kill` 退出码 137。`--cmd` 模式的进程退出码取最后一条命令的退出码（除非 `exit N` 指定）；交互式 `exit N` 退出 Shell。
- 重定向相对路径按当前 cwd 解析；`>` 截断写入，`>>` 追加。即使命令失败，输出重定向目标仍会被创建/截断。
- 命令查找顺序：内建命令 → 若名字含 `/` 则直接作为 VFS 路径 → 依次在当前 cwd 与 `$PATH`（默认 `/system/bin:/home/guest/bin`）找 `name` 与 `name.js`。
- 直接可执行：`./demos/hello.js arg1`（经 `findExecutable` 判定为 VFS 文件后走进程装载器）。

## 示例

~~~text
$ pwd
/home/guest
$ ls -l demos
MODE       SIZE  MODIFIED          NAME
-rw-r--r--  188  2026-12-18 00:00  child.js
...
$ echo hello | wc -c
6
$ false || echo recovered
recovered
$ echo first > notes/a.txt && echo second >> notes/a.txt && cat notes/a.txt
first
second
$ ls missing-dir 2> err.txt; cat err.txt
ls: cannot access missing-dir: ENOENT: no such file or directory
$ export NAME=NOCTIS; echo hello-$NAME
hello-NOCTIS
$ run demos/concurrency.js
...
$ net fetch https://example.com
...
~~~

## 内建命令

### 文件与文本

| 命令 | 说明 |
|---|---|
| `pwd`、`cd [path|-]` | 显示/切换 cwd；`cd -` 回 OLDPWD |
| `ls [-l] [-a] [path...]` | 短格式为彩色/名字列表；`-l` 为 MODE/SIZE/MODIFIED/NAME 表格；目录追加 `/` |
| `cat [file...]` | 拼接文件；无参数读 stdin |
| `mkdir [-p] dir...`、`touch file...` | 创建目录/空文件或更新时间 |
| `rm [-r|-f] path...` | 删除文件/目录；需要 `-r` 才能递归删目录 |
| `cp [-r] src dst`、`mv src dst` | 若目标是现存目录，就放到该目录内同名位置；否则精确路径 |
| `tree [path]` | 带分支符号的目录树（最多 2000 项，超出会标 truncated） |
| `head [-n N] [file]`、`tail [-n N] [file]`、`wc [-l] [-w] [-c] [file...]` | 文本切片与统计 |
| `grep [-n] [-i] [-c] pattern [file...]` | JS 正则；无文件读 stdin；`-c` 只输出匹配行数 |
| `find [path] [wildcard]` | 递归找名字（`*`/`?` 通配，最多 2000 个匹配） |
| `which name` | 显示内建或可执行 JS 路径 |

### 进程 / 调度

| 命令 | 说明 |
|---|---|
| `ps` | PID、PPID、STATE、THREADS、CODE、NAME 表（含已结束进程） |
| `threads [pid]` / `coros [pid]` | 线程表（TID/PID/STATE/KIND/NAME）/ 协程表（CID/PID/TID/STATE/STEPS/YIELDS/NAME） |
| `run file.js [args...]` | 新进程前台运行并等待；失败时把错误首行写到 stderr |
| `spawn file.js [args...]` | 后台启动并立即打印 `[pid] name started in background` |
| `wait <pid>` | 等待并打印 `[pid] name: state code=N` |
| `kill <pid>` | 协作式 SIGTERM；不存在/已终止返回 1 |
| `js <code…>` | 用一段内联 JavaScript 源码新建进程执行（`print(...)`、顶层 `await` 可用） |

### 网络

| 命令 | 说明 |
|---|---|
| `net dns <host>` | 打印地址列表与耗时 |
| `net fetch [--head] [--json] [--save path] <url>` | 请求并打印 HTTP 状态、常见响应头、字节数、耗时、正文预览；`--save` 写入 VFS |
| `net serve [port] [root] [--host addr]` | 在 VFS 目录起静态 HTTP 服务；默认 `8080 /www 127.0.0.1`；`port 0` 自动分配 |
| `net stop <listener-id>` | 关闭本 Shell（同一内核）通过 `net serve` 启动的监听器 |
| `net status` / `netstat` | 网络统计、监听器表、最近请求表 |
| `net tcp <host> <port> [message]` | 发一段数据并打印响应（默认 `hello from NOCTIS`） |

网络细节、统计口径与安全说明见 [network.md](network.md)。

### 系统与 Shell

| 命令 | 说明 |
|---|---|
| `sysinfo` | 一行行系统摘要：host、kernel、uptime、计数、文件、网络、内存 |
| `uptime` | uptime + 活跃进程/线程/协程 |
| `uname [-a]`、`hostname`、`whoami`、`date`、`df`、`mount` | 系统身份/时间/存储 |
| `dmesg [-n N]` | 最近 N 条内核事件（默认 30） |
| `env`、`export [NAME=value...]`、`unset NAME...` | 环境变量；变量仅在当前 Shell 会话中 |
| `history [--clear]` | 当前会话历史；命令去重连续重复 |
| `sleep seconds` | 宿主计时器等待（秒，可小数） |
| `echo [-n] [text...]`、`true`、`false` | 回声/退出码工具 |
| `clear` | 仅 TTY 时输出清屏控制序列 |
| `help [command]` / `man [command]` | 总览或单条用法 |
| `exit [code]` | 退出交互会话（不退出系统；CLI 会随后落盘并关闭网络） |

## JS 程序

- `run` / `spawn` 只接受 **VFS 中的文件**；`./demos/hello.js` 等直接执行同样如此。
- `node bin/noctis.js run <file.js>` 既接受 VFS 路径（按 `/home/guest` 解析），也为了方便开发者接受宿主上的 JS 文件（读入内存后在同一个 VM 沙箱里执行，不会暴露宿主 `require`/`process`）。
- 每个程序在自己的 `node:vm` 上下文运行，参数是 `args` 数组；`print`、`console.log`、`os.*` 可用；顶层 `await` 可用。详见 [api.md](api.md) 与 [concurrency.md](concurrency.md)。
- 进程 stdout/stderr 由内核捕获（各保留最后 64 KiB），前台 `run` 时同步显示；`spawn` 在交互终端里经 `liveWrite` 异步打印，可能出现在提示符后。

## 交互细节

- `node bin/noctis.js` 的 TTY 模式使用 readline：Enter 提交，`Ctrl+C` / `Ctrl+D` 退出并落盘。非 TTY stdin 按行执行后退出。
- `history` 在进程内保存；不写磁盘。`--cmd` 模式不会打印提示符。
- `--quiet` 只隐藏引导横幅（banner/trace/motd）；命令输出不受影响。
- 颜色只在 TTY 且未设 `NO_COLOR`、未传 `--no-color` 时启用。
