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

// Exercise a real ReadableStream and emulate Workers' byte-count enforcement.
async function segmentResponse(headers, chunks, fixed = true) {
  const sizes = [];
  let closed = 0;
  class FixedLengthStream extends TransformStream {
    constructor(length) {
      sizes.push(length);
      let received = 0;
      super({
        transform(chunk, controller) {
          received += chunk.byteLength;
          controller.enqueue(chunk);
        },
        flush() {
          if (received !== length) throw new Error('Length mismatch');
        }
      });
    }
  }
  const connect = () => ({
    writable: new WritableStream(),
    readable: new ReadableStream({start(controller) {
      const head = 'HTTP/1.1 200 OK\r\nContent-Type: video/mp2t\r\n' + headers + '\r\n\r\n';
      for (const part of [head + chunks[0], ...chunks.slice(1)]) {
        controller.enqueue(new TextEncoder().encode(part));
      }
      controller.close();
    }}),
    close() { closed++; }
  });
  const code = source.replace(/^export /gm,'') + '\ncachedSocketConnect = connect; handleProxyRequest';
  const handle = runInNewContext(code, {
    connect, URL, Headers, Request, Response, TextEncoder, TextDecoder, Uint8Array,
    ReadableStream, FixedLengthStream:fixed ? FixedLengthStream : undefined, setTimeout, clearTimeout
  });
  const response = await handle(new Request(guide + '?url=' + encodeURIComponent(new URL('sample.ts', media).href)));
  return {response, sizes, closed:()=>closed};
}

test('streaming a segment preserves the first bytes read with the HTTP headers and checks total length',async()=>{
  for (const chunks of [['ab','c','def'],['','abcdef'],['abcdef']]) {
    const {response,sizes,closed} = await segmentResponse('Content-Length: 6',chunks);
    assert.equal(await response.text(),'abcdef');
    assert.deepEqual(sizes,[6]);
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(closed(),1);
  }
});

test('a socket closing early fails playback requests even when the upstream returned 200',async()=>{
  for (const fixed of [true,false]) {
    const {response,sizes,closed} = await segmentResponse('Content-Length: 6',['ab','c'],fixed);
    assert.equal(response.status,200);
    await assert.rejects(response.text(),fixed ? /Length mismatch/ : /Incomplete upstream/);
    assert.deepEqual(sizes,fixed?[6]:[]);
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(closed(),1);
  }
});

test('chunked transfers must include the final zero chunk',async()=>{
  for (const last of ['0\r\n\r\n','','1\r\n','2\r\nx','1\r\nx']) {
    const {response,sizes} = await segmentResponse('Transfer-Encoding: chunked',['3\r\nabc\r\n',last]);
    assert.deepEqual(sizes,[]);
    if (last.startsWith('0')) assert.equal(await response.text(),'abc');
    else await assert.rejects(response.text(),/Incomplete/);
  }
});
