// PID 1: the first JavaScript process started by the kernel.
print('[init] NOCTIS userland online; PID ' + os.proc.pid);
os.log('init complete — system is ready');
// Remain resident as the reaper/init process until shutdown sends SIGTERM.
await os.sleep(2147483647);
