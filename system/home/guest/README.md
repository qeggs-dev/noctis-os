# Welcome to NOCTIS / 夜序

This is your home inside a JavaScript-native operating system.

- `demos/hello.js` — smallest runnable program
- `demos/concurrency.js` — processes, kernel threads, and coroutines in one run
- `demos/net-tour.js` — DNS, HTTPS, and a live loopback HTTP server
- `notes/scratchpad.md` — a blank page for notes

Everything you run here is a JavaScript file in this VFS. Each program gets a fresh
`os` object (filesystem, processes, threads, coroutines, network) inside its own VM context.

## Try

```
run demos/concurrency.js
run demos/net-tour.js
ls -l demos
cat notes/scratchpad.md
```

Use `help` for the complete command list. The docs/ directory of the source tree
explains how it works. Have a good night.
