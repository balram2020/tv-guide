// Local static server and HLS proxy. Listen only on the loopback interface.
import { createServer } from 'node:http';
import { createReadStream, readFileSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { dirname, extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const proxySource = readFileSync(resolve(root, 'functions/_proxy.js'), 'utf8');
const { handleProxyRequest } = await import('data:text/javascript;base64,' + Buffer.from(proxySource).toString('base64'));
const port = Number(process.env.TV_GUIDE_PORT || 8765);
const host = '127.0.0.1';
const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.m3u': 'audio/x-mpegurl; charset=utf-8', '.m3u8': 'application/vnd.apple.mpegurl; charset=utf-8', '.json': 'application/json; charset=utf-8', '.md': 'text/markdown; charset=utf-8' };
const publicFiles = new Set(['index.html', 'channels_data.js', 'sportzx_data.js', 'sportzx_raw_data.js',
  'sportzx_proxy.js', 'sportzx_sources.js', 'sportzx-links.html', 'sportzx-check.html',
  'vendor/hls.min.js', 'vendor/hls.LICENSE.txt']);

const server = createServer(async (incoming, outgoing) => {
  try {
    const address = `http://${host}:${port}${incoming.url}`;
    const url = new URL(address);
    if (url.pathname === '/proxy' || url.pathname.startsWith('/proxy/')) {
      const request = new Request(address, { method: incoming.method, headers: incoming.headers, body: ['GET', 'HEAD'].includes(incoming.method) ? undefined : incoming, duplex: 'half' });
      const response = await handleProxyRequest(request);
      outgoing.writeHead(response.status, Object.fromEntries(response.headers));
      if (response.body) await pipeline(Readable.fromWeb(response.body), outgoing);
      else outgoing.end();
      return;
    }
    if (incoming.method !== 'GET' && incoming.method !== 'HEAD') { outgoing.writeHead(405); outgoing.end(); return; }
    const pathname = decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname);
    const relative = pathname.slice(1);
    if (!publicFiles.has(relative) && !/^extracted\/sportzx-[a-z-]+\.m3u$/.test(relative)) { outgoing.writeHead(404); outgoing.end('Not found'); return; }
    const filename = resolve(root, '.' + pathname);
    if (filename !== root && !filename.startsWith(root + sep)) { outgoing.writeHead(403); outgoing.end(); return; }
    const info = await stat(filename).catch(() => null);
    if (!info?.isFile()) { outgoing.writeHead(404); outgoing.end('Not found'); return; }
    outgoing.writeHead(200, { 'Content-Type': mime[extname(filename).toLowerCase()] || 'application/octet-stream', 'Content-Length': info.size, 'Cache-Control': 'no-store' });
    if (incoming.method === 'HEAD') { outgoing.end(); return; }
    await pipeline(createReadStream(filename), outgoing);
  } catch (error) {
    if (!outgoing.headersSent) outgoing.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    if (!outgoing.destroyed) outgoing.end('Local server error: ' + error.message);
  }
});

server.listen(port, host, () => {
  console.log(`TV Guide: http://${host}:${port}/index.html`);
  console.log(`SportzX links: http://${host}:${port}/sportzx-links.html`);
  console.log(`Verification: http://${host}:${port}/sportzx-check.html`);
});
