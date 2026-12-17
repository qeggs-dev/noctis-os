// NOCTIS network tour: DNS → HTTPS request → local HTTP server.
const target = args[0] || 'https://example.com';
print('NOCTIS network tour');
try {
  const host = new URL(target).hostname;
  const dns = await os.net.dns(host);
  print('dns         ' + host + ' → ' + dns.addresses.map((a) => a.address + ' (v' + a.family + ')').join(', '));
  print('            ' + dns.elapsedMs + ' ms');
  const res = await os.net.fetch(target, { timeoutMs: 15000 });
  const title = (res.bodyText.match(/<title[^>]*>([^<]*)<\/title>/i) || [])[1] || '(no title)';
  print('fetch       HTTP ' + res.status + ' ' + res.statusText + '  ' + res.bytes + ' bytes  ' + res.elapsedMs + ' ms');
  print('            title: ' + title.trim());
} catch (error) {
  print('external    unavailable right now: ' + (error.message || error));
}
print('');
const server = await os.net.serve(async (req) => {
  if (req.path === '/hello') {
    return { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ hello: 'NOCTIS', pid: os.proc.pid }) };
  }
  return { status: 404, headers: { 'content-type': 'text/plain' }, body: 'not found' };
}, { port: 0, name: 'net-tour' });
print('local       serving ' + server.url);
const local = await os.net.fetch(server.url + '/hello');
print('loopback    HTTP ' + local.status + ': ' + local.bodyText);
await server.close();
print('local       server closed');
