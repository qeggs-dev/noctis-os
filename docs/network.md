# 网络：DNS、HTTP(S)、TCP 与可选的 Control Room

网络是 NOCTIS 的一等子系统。你可以从 `os.net`（JS 进程）、Shell `net` 命令和可选的 Control Room 三个入口使用它。

## 分层与诚实边界

- **宿主原语**：Node.js 内置 `node:dns`、`node:net`、`node:http`、`node:https` 与 `node:zlib` 负责真实 socket、TLS 与 DNS 查询。NOCTIS 不重新实现 TCP/IP 或 TLS，也不是原始包级别的网络栈。
- **NOCTIS 负责**：协议策略与生命周期（HTTP 客户端重定向/解压/chunked/超时/字节上限/AbortSignal，HTTP 服务端与统一响应归一化，TCP 监听与连接处理）、监听器/请求/字节指标、事件、统一快照与 `closeAll`，以及把这些能力暴露成 `os.net` 与 `net` 命令。
- 没有 WebSocket/UDP/RAW socket API；HTTP/1.1 为主（由 Node `http` 处理），HTTPS 通过 `https` 完成 TLS。
- 默认只监听回环 `127.0.0.1`。`serve --host 0.0.0.0` 或 `net serve … --host` 可以绑定其它地址，但控制台没有鉴权，只在可信网络使用（见[边界](boundaries.md)）。

## JS 系统调用：`os.net`

~~~js
// DNS
const dns = await os.net.dns('example.com');
// { host, addresses:[{address,family}], elapsedMs }

// HTTP(S) 客户端
const res = await os.net.fetch('https://example.com', { timeoutMs: 15000 });
console.log(res.status, res.statusText, res.bytes, res.elapsedMs);
console.log(res.headers['content-type']);
console.log(res.bodyText.slice(0, 40));
const data = res.json();            // 若 body 是 JSON，等价于 JSON.parse(res.bodyText)

// 启动自己的 HTTP 服务（返回式 handler）
const server = await os.net.serve(async (req) => {
  if (req.path === '/hello') {
    return { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ok: true }) };
  }
  return { status: 404, headers: { 'content-type': 'text/plain' }, body: 'not found' };
}, { host: '127.0.0.1', port: 0, name: 'my-service' });

console.log(server.url);            // http://127.0.0.1:<ephemeral-port>
const local = await os.net.fetch(server.url + '/hello');
await server.close();
~~~

### `os.net.fetch(url, options)`

- 参数：`method`（默认 GET）、`headers`（键值对象；Authorization/Cookie 等敏感头在跨源重定向时被剥除）、`body`（string/Buffer）、`timeoutMs`（默认 15000）、`maxRedirects`（默认 5）、`maxBytes`（默认 2,000,000）、`signal`（AbortSignal，`kill` 时会中止在途请求）。
- 返回：`{ ok, status, statusText, headers, url, redirects, body, bodyText, bytes, elapsedMs, json() }`。`body` 是解压后的 Buffer，`bodyText` 是 UTF-8 文本。
- HTTP 非 2xx 会正常 resolve，`ok:false`；传输失败/超时/超限/重定向超限才 reject（Error 带 `code`，例如 `ERR_HTTP_TIMEOUT`、`ERR_TOO_MANY_REDIRECTS`）。默认 User-Agent 是 `NOCTIS/0.1`。
- 支持 gzip / deflate / br 解压、chunked、Content-Length、相对重定向、301/302/303/307/308（303 及 POST 的 301/302 会转 GET，307/308 保留 body 与方法）；`maxRedirects: 0` 返回原始 3xx。
- `maxBytes` 限制针对解压后的响应体；默认还带超时清理，避免悬挂 socket。

### `os.net.serve(handler, options)`

- `handler(req)` 收到 `{ method, url, path, query, headers, body, remoteAddress }`；`body` 是读完的 Buffer；返回 `{ status, headers, body }`（`status` 默认 200，`body` 可 string/Buffer）。
- `options`：`port`（0 表示系统分配）、`host`（默认 loopback）、`name`（监听器标签）。
- 返回 `{ id, host, port, url, close() }`。监听器在进程结束后仍存在（它归内核 NetworkSubsystem）；可显式 `close()`，或在 `kernel.shutdown()` 时全部关闭。未捕获 handler 异常 → 500 JSON；请求体过大 → 413；畸形 HTTP → 400。
- 每次 HTTP 请求结束后记录进 `snapshot().requests`（最近 50 条），包含 `id, at, method, url, direction, state, status, elapsedMs, bytes`（尚有未完成字段时省略）。

## 底层：`NetworkSubsystem`

`src/kernel/net.js` 导出 `NetworkSubsystem`。它也可以不经过 VM 直接由 Node/验证脚本使用。

### 主要方法

| 方法 | 作用 |
|---|---|
| `dnsLookup(host)` | 解析并返回 `{host, addresses:[{address,family}], elapsedMs}` |
| `httpRequest(url, opts)` | `http(s)` 请求与重定向/解压，返回上述 `res` 形状 |
| `listenHttp(handler, {host,port,label})` | 启动 HTTP 监听，返回 `{id, host, port, url, close()}`；handler 可用返回式或 Node 风格 `(req,res)` |
| `listenTcp({host,port,onConnection,label})` | 启动 TCP 服务，`onConnection(socket)` 收到 Node Socket；返回 handle |
| `tcpExchange({host,port,data,timeoutMs})` | 连接、发送、半关闭写端、收完响应；返回 `{data:Buffer, elapsedMs, bytes}` |
| `snapshot()` | `{stats, listeners, requests, recent}`，JSON 安全 |
| `onEvent(fn)` | 订阅 `dns` / `http` / `listen` / `error` 事件；返回取消函数 |
| `closeAll()` | 幂等、并发安全地关闭所有 HTTP/TCP 监听器与空闲连接 |

- 所有 socket/server 都挂有 `error` 监听器；对端断开不会让宿主进程崩溃。
- `http.js` 另提供纯函数工具：`MIME_TYPES`、`mimeFor`、`parseQuery`、`parseRequestTarget`、`json/text/html/redirect/problem`、`normalizeResponse` 与 `Router`（`get/post/put/delete/…`、`:param`、`*` 通配）。

### 统计口径（与 UI 对齐）

| 字段 | 含义 |
|---|---|
| `stats.requests` | 全部 HTTP 记录数：出站 `httpRequest` + 入站 `listenHttp` |
| `stats.dnsLookups` | DNS 查询次数 |
| `stats.connectionsOpened` | 打开过的 TCP 连接 / 接受的连接 + 打开的客户端 socket（按实现计数） |
| `stats.bytesSent / bytesReceived` | HTTP/TCP **负载**字节（HTTP 头不计） |
| `stats.activeRequests` | 当前尚未完成的 HTTP 请求数 |
| `stats.errors` | 传输、超时、超限、DNS、handler 抛错等；普通 4xx/5xx 响应不计 |
| `listeners[].requests` | 该监听器累计的入站 HTTP 请求数 / TCP 接受数 |
| `requests[].direction` | `outbound`（客户端）或 `inbound`（服务端） |

## Shell `net` 命令

~~~text
net dns <host>                                     解析地址
net fetch [--head] [--json] [--save path] <url>    HTTP(S) 请求（默认打印状态/头部/前 1600 字符）
net serve [port] [root] [--host addr]              以 VFS 目录为根托管静态站点（默认 8080、/www、127.0.0.1）
net stop <listener-id>                             关闭由 net serve 启动的监听器（id 形如 http-1）
net status                                         查看网络统计、监听器、最近请求
net tcp <host> <port> [message]                    一次 TCP 交换
netstat                                            同 net status
~~~

- `net serve 0 /www` 可让系统分配临时端口；输出里有完整 URL 和 listener id。
- `--save path` 把响应体 Buffer 写入 VFS（路径相对当前 cwd，支持绝对路径）；写入文件后仍打印元信息。
- 静态服务会做 `..` 路径穿越保护（规范化后必须仍在 root 内），按扩展名设置 Content-Type，目录寻找 `index.html`，域名绑定默认 loopback。

## 实测（本仓库验证记录）

- `run /home/guest/demos/net-tour.js`：`example.com → 4 个地址 → HTTP 200 OK 577 bytes → loopback HTTP 200 {"hello":"NOCTIS","pid":2} → server closed`，exit code 0。
- `node tools/ui-verify.mjs` 在真实浏览器里从控制台 Shell 执行 `net fetch https://example.com`；页面输出 `HTTP 200 OK / Example Domain`，无 console error。
- 单元/集成测试覆盖：重定向剥离敏感头、gzip/br/chunked、`maxBytes`、超时、拒绝连接、`listenTcp` + `tcpExchange` 回显、handler 抛错、并发 `closeAll`、等进行中 handler 后再关闭等。

## 安全与失败处理

- 控制台与 `net serve` 都**没有鉴权**；默认仅 `127.0.0.1`。暴露到局域网/公网前请自行加认证或只用于隔离的实验环境。
- `httpRequest` 不自动校验目标是否私网，也不提供 DNS rebinding 防护；这是教学原型，不应当作多租户代理。
- 响应大小超过 `maxBytes`、超时、未完成响应或重定向上限都会以错误结束并释放 socket。
- DNS 或外网不可达不影响本地 `127.0.0.1` 服务、控制台与测试（除了显式外网验证）。
