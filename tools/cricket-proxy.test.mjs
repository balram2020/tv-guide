import assert from 'node:assert/strict';
import { createHash, webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../functions/_proxy.js', import.meta.url), 'utf8');
const variant = 'http://media.example.test/live/redirect?channel=1';
const pin = createHash('sha256').update(variant).digest('hex');
const media = 'http://8.8.8.8/live/channel/index.m3u8';
const guide = 'https://guide.example.test/proxy/';

function fixture(location = media) {
  const connections = [], requests = [], fetches = [];
  function connect({hostname, port}) {
    connections.push([hostname,port]);
    const response = connections.length === 1
      ? 'HTTP/1.1 302 Found\r\nLocation: ' + location + '\r\n\r\n'
      : 'HTTP/1.1 200 OK\r\nContent-Type: application/vnd.apple.mpegurl\r\n\r\n#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\nsegment.ts\n';
    return {
      writable:new WritableStream({write:bytes => requests.push(new TextDecoder().decode(bytes))}),
      readable:new ReadableStream({start(controller) {
        controller.enqueue(new TextEncoder().encode(response));
        controller.close();
      }}),
      close() {}
    };
  }
  // Swap the production pins for a synthetic redirect. No sockets or DNS leave this test.
  const code = source.replace(/^export /gm,'') +
    '\nCRICKET_VARIANTS.clear(); CRICKET_VARIANTS.add(pin); cachedSocketConnect = connect; handleProxyRequest';
  const handle = runInNewContext(code, {
    crypto:webcrypto, connect, pin, URL, Headers, Request, Response, TextEncoder, TextDecoder,
    Uint8Array, ReadableStream, setTimeout, clearTimeout,
    fetch:async url => {fetches.push(url);return new Response('ordinary fetch');}
  });
  const run = (target = variant, options = {}) => handle(new Request(guide + '?url=' + encodeURIComponent(target), options));
  return {run,connections,requests,fetches};
}

test('a pinned cricket variant follows its IPv4 redirect and rewrites segments relative to the final URL', async () => {
  const {run,connections,requests,fetches} = fixture();
  const response = await run(variant, {headers:{'User-Agent':'TV Guide test','X-Test-Private':'omit',Cookie:'omit'}});
  assert.equal(response.status, 200);
  assert.deepEqual(connections,[['media.example.test',80],['8.8.8.8',80]]);
  assert.deepEqual(fetches,[]);
  for (const request of requests) {
    assert.match(request,/User-Agent: TV Guide test/i);
    assert.doesNotMatch(request,/omit|cookie:|x-test-private/i);
  }
  const segment = new URL((await response.text()).trim().split('\n').at(-1));
  assert.equal(segment.origin + segment.pathname, guide);
  assert.equal(segment.searchParams.get('url'),new URL('segment.ts',media).href);
});

test('a changed query, unexpected hostname or different port never starts a named socket', async () => {
  const {run,connections,fetches} = fixture();
  const targets = [variant + '2',variant.replace('media.', 'other.'),variant.replace('/live/',':8000/live/')];
  for (const target of targets) assert.equal((await run(target)).status,200);
  assert.deepEqual(fetches, targets);
  assert.deepEqual(connections, []);
});

test('the cricket redirect cannot switch to a private address, DNS name, other protocol or port', async () => {
  for (const target of ['http://127.0.0.1/', 'http://10.0.0.2/', 'http://169.254.169.254/', 'http://[::1]/',
    'http://other.example.test/', 'https://8.8.8.8/live', 'http://8.8.8.8:8080/live']) {
    const {run,connections,fetches} = fixture(target);
    assert.equal((await run()).status,502);
    assert.deepEqual(connections,[['media.example.test',80]]);
    assert.deepEqual(fetches,[]);
  }
});
