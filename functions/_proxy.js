/**
 * Shared CORS + HLS Proxy Handler for Cloudflare Pages Functions & Worker.
 * - Rewrites HLS (.m3u8) playlists so relative/HTTP/CORS-blocked sub-playlists, keys, and segments stay proxied.
 * - Forwards explicit `ua` / `ref` overrides safely without leaking Jio credentials to third-party streams.
 * - Strips Origin/Referer/Accept on JioTV key endpoints to prevent 403 WAF rejections.
 */

const BLOCKED_FORWARD_HEADERS = new Set([
  'host', 'origin', 'referer', 'sec-ch-ua', 'sec-ch-ua-mobile',
  'sec-ch-ua-platform', 'sec-ch-ua-model', 'sec-fetch-dest',
  'sec-fetch-mode', 'sec-fetch-site', 'sec-fetch-user',
  'accept', 'accept-encoding', 'accept-language', 'priority',
  'cf-connecting-ip', 'cf-ipcountry', 'cf-ray', 'cf-visitor',
  'x-forwarded-for', 'x-forwarded-proto', 'x-real-ip', 'cdn-loop',
  'x-proxy-ua', 'x-proxy-referer'
]);

const JIO_UA = 'plaYtv/7.1.8 (Linux;Android 13) ExoPlayerLib/1.3.1';
const DEFAULT_BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const MAX_PLAYLIST_BYTES = 2 * 1024 * 1024;
const MAX_HEADER_BYTES = 64 * 1024;
const URI_TAG_RE = /^#EXT-X-(?:KEY|MAP|MEDIA|I-FRAME-STREAM-INF|SESSION-KEY|SESSION-DATA|PART|PRELOAD-HINT|RENDITION-REPORT):/i;
let cachedSocketConnect;

async function getCloudflareConnect() {
  if (cachedSocketConnect !== undefined) return cachedSocketConnect;
  try {
    const mod = await import('cloudflare:sockets');
    cachedSocketConnect = typeof mod?.connect === 'function' ? mod.connect : null;
  } catch {
    cachedSocketConnect = null;
  }
  return cachedSocketConnect;
}

function isIpv4Literal(host) {
  const parts = host.split('.');
  if (parts.length !== 4) return false;
  return parts.every(p => /^\d{1,3}$/.test(p) && Number(p) <= 255);
}

// SHA-256 of the normalized variant URLs, including the query. Only the
// three catalogued cricket redirects may start a socket request at a DNS name.
// An upstream URL change fails closed to the normal fetch transport.
const CRICKET_VARIANTS = new Set([
  'ee988efb4e050e6c1264bae9818ca9861372d9657359700aea431c7f4f51b5bb', // Willow Cricket
  '3a2d1e2f196087c4f85f7a2d7a1952bba11ccb71ba44db739499db350199beab', // Willow Cricket 2
  'a3bddd54eadca43b25142794bd8e1862b3fefe8e00bbee84f507249cd6a6a8b2', // Sky Sports Cricket
]);

async function isCricketVariant(url) {
  if (url.protocol !== 'http:' || url.port || url.username || url.password || url.hash ||
      url.href.length > 512) return false;
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(url.href));
  const digest = Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('');
  return CRICKET_VARIANTS.has(digest);
}

function jsonError(payload, status, corsHeaders) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json', ...corsHeaders },
  });
}

function isForbiddenHost(rawHost) {
  const host = rawHost.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host === '0.0.0.0' ||
    host === '::' ||
    host === '::1' ||
    host === '169.254.169.254' ||
    host.startsWith('0.') ||
    host.startsWith('127.') ||
    host.startsWith('10.') ||
    host.startsWith('192.168.') ||
    host.startsWith('169.254.') ||
    /^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    /^(?:22[4-9]|2[3-5]\d)\./.test(host) ||
    /^f[cd][0-9a-f]{2}:/i.test(host) ||
    /^fe[89ab][0-9a-f]:/i.test(host) ||
    host.startsWith('::ffff:')
  ) {
    return true;
  }
  return false;
}

function sanitizeHeaderValue(val) {
  return (val || '').replace(/[\r\n\0]+/g, '').trim();
}

function concatBytes(a, b) {
  if (!a.byteLength) return b;
  if (!b.byteLength) return a;
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a, 0);
  out.set(b, a.byteLength);
  return out;
}

function findHeaderEnd(buf) {
  for (let i = 0; i + 3 < buf.byteLength; i++) {
    if (buf[i] === 13 && buf[i + 1] === 10 && buf[i + 2] === 13 && buf[i + 3] === 10) {
      return [i, 4];
    }
  }
  for (let i = 0; i + 1 < buf.byteLength; i++) {
    if (buf[i] === 10 && buf[i + 1] === 10) return [i, 2];
  }
  return null;
}

function findCrlf(buf, start = 0) {
  for (let i = start; i + 1 < buf.byteLength; i++) {
    if (buf[i] === 13 && buf[i + 1] === 10) return i;
  }
  return -1;
}

function parseHttpHead(headText) {
  const lines = headText.split(/\r?\n/);
  const statusLine = lines.shift() || '';
  const match = /^HTTP\/\d(?:\.\d)?\s+(\d{3})(?:\s+(.*))?$/i.exec(statusLine);
  if (!match) throw new Error('Invalid HTTP status line from origin');
  const headers = new Headers();
  for (const line of lines) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const name = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    if (/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name)) {
      try { headers.append(name, value); } catch {}
    }
  }
  return { status: Number(match[1]), statusText: (match[2] || '').trim(), headers };
}

function buildSocketBodyStream(reader, initial, { chunked, contentLength, closeSocket }) {
  let buf = initial;
  let remaining = contentLength;
  let chunkNeed = null;
  let skipChunkCrlf = 0;
  let finished = false;
  const finish = () => {
    finished = true;
    closeSocket();
  };
  return new ReadableStream({
    async pull(controller) {
      try {
        while (!finished) {
          if (chunked) {
            if (skipChunkCrlf > 0) {
              if (buf.byteLength < skipChunkCrlf) {
                const { done, value } = await reader.read();
                if (done || !value) throw new Error('Incomplete HTTP chunk');
                buf = concatBytes(buf, value);
                continue;
              }
              buf = buf.subarray(skipChunkCrlf);
              skipChunkCrlf = 0;
            }
            if (chunkNeed === null) {
              const eol = findCrlf(buf);
              if (eol === -1) {
                if (buf.byteLength > 4096) throw new Error('Malformed HTTP chunk header');
                const { done, value } = await reader.read();
                if (done || !value) throw new Error('Incomplete HTTP chunk');
                buf = concatBytes(buf, value);
                continue;
              }
              const sizeStr = new TextDecoder().decode(buf.subarray(0, eol)).split(';')[0].trim();
              const parsed = parseInt(sizeStr, 16);
              if (!Number.isFinite(parsed) || parsed < 0) throw new Error('Invalid chunk size');
              buf = buf.subarray(eol + 2);
              if (parsed === 0) { finish(); controller.close(); return; }
              chunkNeed = parsed;
            }
            if (buf.byteLength > 0) {
              const take = Math.min(chunkNeed, buf.byteLength);
              controller.enqueue(buf.slice(0, take));
              buf = buf.subarray(take);
              chunkNeed -= take;
              if (chunkNeed === 0) {
                chunkNeed = null;
                skipChunkCrlf = 2;
              }
              return;
            }
          } else {
            if (remaining === 0) { finish(); controller.close(); return; }
            if (buf.byteLength > 0) {
              const take = remaining === null ? buf.byteLength : Math.min(remaining, buf.byteLength);
              controller.enqueue(buf.slice(0, take));
              buf = buf.subarray(take);
              if (remaining !== null) {
                remaining -= take;
                if (remaining === 0) { finish(); controller.close(); return; }
              }
              return;
            }
          }
          const { done, value } = await reader.read();
          if (done || !value) {
            if (remaining > 0 || chunked) throw new Error('Incomplete upstream response');
            finish(); controller.close(); return;
          }
          buf = concatBytes(buf, value);
        }
      } catch (err) {
        finish();
        controller.error(err);
      }
    },
    cancel(reason) {
      finished = true;
      closeSocket();
      return reader.cancel(reason).catch(() => {});
    },
  });
}

// Keep large, fixed-length TS responses on the Workers stream path. A
// socket closing early must fail the transfer instead of completing a 200
// with partial video. Do not buffer the whole fragment in Worker memory.
function streamFixedSegment(socket, reader, initial, length, closeSocket) {
  const { readable, writable } = new FixedLengthStream(length);
  reader.releaseLock();
  const pump = async () => {
    if (initial.byteLength) {
      const writer = writable.getWriter();
      try { await writer.write(initial); } finally { writer.releaseLock(); }
    }
    await socket.readable.pipeTo(writable);
  };
  pump().catch(() => writable.abort().catch(() => {})).finally(closeSocket);
  return readable;
}

export async function fetchHttpOverSocket(targetUrl, { method = 'GET', headers = new Headers() } = {}, connectFn, redirectsLeft = 4) {
  let currentUrl = targetUrl;
  const first = new URL(targetUrl);
  const cricket = (method === 'GET' || method === 'HEAD') &&
    !isIpv4Literal(first.hostname) && await isCricketVariant(first);
  if (cricket) {
    const clean = new Headers();
    for (const name of ['User-Agent', 'Range']) {
      if (headers.has(name)) clean.set(name, headers.get(name));
    }
    headers = clean;
  }
  for (let hop = 0; hop <= redirectsLeft; hop++) {
    const parsed = new URL(currentUrl);
    if (cricket) {
      // The origin redirects to a public IPv4 media host on the standard port.
      if (hop && (parsed.protocol !== 'http:' || parsed.port || parsed.username ||
          parsed.password || !isIpv4Literal(parsed.hostname) || isForbiddenHost(parsed.hostname))) {
        throw new Error('Unexpected video redirect');
      }
    } else if (parsed.protocol !== 'http:' || !isIpv4Literal(parsed.hostname)) {
      const upstream = await fetch(currentUrl, { method, headers, redirect: 'follow' });
      return { upstream, finalUrl: upstream.url || currentUrl };
    }
    const hostLower = parsed.hostname.toLowerCase();
    if (isForbiddenHost(hostLower)) {
      throw new Error(`Forbidden target host: ${hostLower}`);
    }
    const port = parsed.port ? Number(parsed.port) : 80;
    if (!Number.isInteger(port) || port < 1 || port > 65535 || port === 25) {
      throw new Error(`Disallowed target port: ${port}`);
    }

    const socket = connectFn({ hostname: parsed.hostname, port });
    const closeSocket = () => {
      if (timeout) clearTimeout(timeout);
      try { Promise.resolve(socket.close()).catch(() => {}); } catch {}
    };
    // A media socket can hang even after the last byte if the origin
    // ignores Connection: close. Bound its lifetime beyond the player timeout.
    const timeoutMs = cricket ? 12000 : /\.ts$/i.test(parsed.pathname) ? 25000 : 0;
    const timeout = timeoutMs ? setTimeout(closeSocket, timeoutMs) : null;
    const writer = socket.writable.getWriter();
    const reqMethod = method.toUpperCase() === 'HEAD' ? 'HEAD' : 'GET';
    const pathAndQuery = (parsed.pathname || '/') + parsed.search;
    const reqLines = [
      `${reqMethod} ${pathAndQuery} HTTP/1.1`,
      `Host: ${parsed.host}`,
      'Connection: close',
      'Accept-Encoding: identity',
    ];
    for (const [k, v] of headers.entries()) {
      const lower = k.toLowerCase();
      if (['host', 'connection', 'accept-encoding', 'content-length'].includes(lower)) continue;
      if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(k)) continue;
      reqLines.push(`${k}: ${sanitizeHeaderValue(v)}`);
    }
    reqLines.push('', '');
    await writer.write(new TextEncoder().encode(reqLines.join('\r\n')));
    try { writer.releaseLock(); } catch {}

    const reader = socket.readable.getReader();
    let buf = new Uint8Array(0);
    let headerEnd = null;
    while (!headerEnd) {
      const { done, value } = await reader.read();
      if (value) buf = concatBytes(buf, value);
      headerEnd = findHeaderEnd(buf);
      if (!headerEnd && buf.byteLength > MAX_HEADER_BYTES) {
        closeSocket();
        throw new Error('Upstream response headers too large');
      }
      if (!headerEnd && done) {
        closeSocket();
        throw new Error('Upstream closed before sending HTTP headers');
      }
    }

    const [sepIdx, sepLen] = headerEnd;
    const headText = new TextDecoder().decode(buf.subarray(0, sepIdx));
    const initialBody = buf.subarray(sepIdx + sepLen);
    const { status, statusText, headers: respHeaders } = parseHttpHead(headText);

    if ([301, 302, 303, 307, 308].includes(status) && respHeaders.get('location')) {
      if (hop >= redirectsLeft) {
        closeSocket();
        await reader.cancel().catch(() => {});
        throw new Error('Too many redirects');
      }
      const nextUrl = new URL(respHeaders.get('location'), currentUrl).href;
      closeSocket();
      await reader.cancel().catch(() => {});
      const nextParsed = new URL(nextUrl);
      if (nextParsed.protocol !== 'http:' && nextParsed.protocol !== 'https:') {
        throw new Error('Unsupported redirect protocol');
      }
      if (isForbiddenHost(nextParsed.hostname.toLowerCase())) {
        throw new Error(`Forbidden redirect host: ${nextParsed.hostname}`);
      }
      currentUrl = nextUrl;
      continue;
    }

    if (reqMethod === 'HEAD' || status === 204 || status === 304) {
      closeSocket();
      await reader.cancel().catch(() => {});
      return { upstream: new Response(null, { status, statusText, headers: respHeaders }), finalUrl: currentUrl };
    }

    const te = (respHeaders.get('transfer-encoding') || '').toLowerCase();
    const chunked = te.includes('chunked');
    const clRaw = respHeaders.get('content-length');
    const contentLength = !chunked && clRaw !== null && /^\d+$/.test(clRaw.trim()) ? Number(clRaw.trim()) : null;
    const fixedSegment = typeof FixedLengthStream !== 'undefined' && status === 200 &&
      contentLength > 0 && Number.isSafeInteger(contentLength) && /\.ts$/i.test(parsed.pathname) &&
      !respHeaders.has('content-encoding');
    const bodyStream = fixedSegment
      ? streamFixedSegment(socket, reader, initialBody, contentLength, closeSocket)
      : buildSocketBodyStream(reader, initialBody, { chunked, contentLength, closeSocket });
    return { upstream: new Response(bodyStream, { status, statusText, headers: respHeaders }), finalUrl: currentUrl };
  }
  throw new Error('Too many redirects');
}

function extractTargetUrl(url) {
  let targetUrl = url.searchParams.get('url') || url.searchParams.get('u');
  if (targetUrl) return targetUrl;

  let pathname = url.pathname;
  if (pathname.startsWith('/proxy/')) pathname = pathname.slice(7);
  else if (pathname.startsWith('/proxy')) pathname = pathname.slice(6);
  else if (pathname.startsWith('/')) pathname = pathname.slice(1);

  if (pathname.startsWith('https:/') && !pathname.startsWith('https://')) {
    pathname = 'https://' + pathname.slice(7);
  } else if (pathname.startsWith('http:/') && !pathname.startsWith('http://')) {
    pathname = 'http://' + pathname.slice(6);
  }
  if (pathname.startsWith('http://') || pathname.startsWith('https://')) {
    return pathname + url.search;
  }
  return '';
}

function extractStreamToken(urlStr) {
  const m = /[?&](__hdnea__=[^&]+)/.exec(urlStr) || /[?&](hdnts=[^&]+)/.exec(urlStr);
  return m ? m[1] : '';
}

function appendToken(urlStr, token) {
  if (!token || !urlStr) return urlStr;
  const key = token.split('=')[0];
  if (urlStr.includes(key + '=')) return urlStr;
  return urlStr + (urlStr.includes('?') ? '&' : '?') + token;
}

function startsWithExtM3u(bytes) {
  let i = 0;
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) i = 3;
  while (i < bytes.length && (bytes[i] === 0x20 || bytes[i] === 0x09 || bytes[i] === 0x0a || bytes[i] === 0x0d)) {
    i++;
  }
  // "#EXTM3U"
  return (
    i + 7 <= bytes.length &&
    bytes[i] === 0x23 &&
    bytes[i + 1] === 0x45 &&
    bytes[i + 2] === 0x58 &&
    bytes[i + 3] === 0x54 &&
    bytes[i + 4] === 0x4d &&
    bytes[i + 5] === 0x33 &&
    bytes[i + 6] === 0x55
  );
}

export function rewriteM3u8Playlist(text, baseUrl, proxyBase, { customUa, customRef, preserveJioToken } = {}) {
  const token = preserveJioToken ? extractStreamToken(baseUrl) : '';
  const suffix =
    (customUa ? '&ua=' + encodeURIComponent(customUa) : '') +
    (customRef ? '&ref=' + encodeURIComponent(customRef) : '');

  const wrapUri = (rawUri) => {
    const trimmed = rawUri.trim();
    if (!trimmed || /^(?:data|blob|skd):/i.test(trimmed)) return rawUri;
    let resolved;
    try {
      resolved = new URL(trimmed, baseUrl).href;
    } catch {
      return rawUri;
    }
    if (resolved.startsWith(proxyBase)) return resolved;
    if (token) resolved = appendToken(resolved, token);
    return `${proxyBase}?url=${encodeURIComponent(resolved)}${suffix}`;
  };

  const lines = text.split(/\r?\n/);
  const out = lines.map((line) => {
    const trimmed = line.trim();
    if (!trimmed) return line;
    if (!trimmed.startsWith('#')) {
      return wrapUri(trimmed);
    }
    if (URI_TAG_RE.test(trimmed) && /URI="([^"]+)"/i.test(trimmed)) {
      return line.replace(/URI="([^"]+)"/gi, (_, uri) => `URI="${wrapUri(uri)}"`);
    }
    return line;
  });
  return out.join('\n');
}

async function readStreamWithLimit(firstChunk, reader, maxBytes) {
  const chunks = firstChunk ? [firstChunk] : [];
  let total = firstChunk ? firstChunk.byteLength : 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done || !value) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return merged;
}

export async function handleProxyRequest(request) {
  const url = new URL(request.url);
  const requestOrigin = request.headers.get('Origin') || '*';
  const corsHeaders = {
    'Access-Control-Allow-Origin': requestOrigin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': '*',
    'Access-Control-Expose-Headers': '*',
    'Access-Control-Max-Age': '86400',
  };
  if (request.headers.get('Access-Control-Request-Private-Network') === 'true') {
    corsHeaders['Access-Control-Allow-Private-Network'] = 'true';
  }

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  if (url.searchParams.has('health')) {
    return new Response('TV_GUIDE_PROXY_OK', {
      status: 200,
      headers: { 'Content-Type': 'text/plain; charset=utf-8', ...corsHeaders },
    });
  }

  const targetUrl = extractTargetUrl(url);
  if (!targetUrl) {
    return jsonError({ error: 'Usage: /proxy?url=<target_url>' }, 400, corsHeaders);
  }

  let parsedTarget;
  try {
    parsedTarget = new URL(targetUrl);
  } catch {
    return jsonError({ error: 'Invalid target URL: ' + targetUrl }, 400, corsHeaders);
  }

  if (parsedTarget.protocol !== 'http:' && parsedTarget.protocol !== 'https:') {
    return jsonError({ error: 'Only HTTP/HTTPS URLs are supported' }, 400, corsHeaders);
  }

  const targetHost = parsedTarget.hostname.toLowerCase();
  if (isForbiddenHost(targetHost)) {
    return jsonError({ error: `Forbidden target host: ${targetHost}` }, 403, corsHeaders);
  }

  const customUa = sanitizeHeaderValue(
    (url.searchParams.get('ua') || request.headers.get('x-proxy-ua') || '').replace(/^#EXTVLCOPT:http-user-agent=/i, '')
  );
  const customRefRaw = sanitizeHeaderValue(url.searchParams.get('ref') || request.headers.get('x-proxy-referer') || '');
  let parsedCustomRef = null;
  if (customRefRaw) {
    try {
      const refUrl = new URL(customRefRaw);
      if (refUrl.protocol === 'http:' || refUrl.protocol === 'https:') {
        parsedCustomRef = refUrl;
      }
    } catch {
      // Ignore malformed custom referer
    }
  }

  const isJioHost =
    targetHost === 'jio.com' ||
    targetHost.endsWith('.jio.com') ||
    targetHost.endsWith('.jio.in') ||
    targetHost.includes('jiotv') ||
    targetHost.includes('jiolivestreaming');
  const hasJioAuth = Boolean(request.headers.get('ssotoken')) || Boolean(request.headers.get('accesstoken'));
  const isJioTarget = isJioHost || hasJioAuth;

  const cleanPath = parsedTarget.pathname.toLowerCase();
  const isKey =
    cleanPath.endsWith('.key') ||
    cleanPath.endsWith('.pkey') ||
    cleanPath.includes('/getkey') ||
    cleanPath.includes('/key/') ||
    cleanPath.endsWith('/key');

  const fwdHeaders = new Headers();
  for (const [k, v] of request.headers.entries()) {
    const lower = k.toLowerCase();
    if (!BLOCKED_FORWARD_HEADERS.has(lower) && !lower.startsWith('sec-') && !lower.startsWith('cf-')) {
      fwdHeaders.set(k, v);
    }
  }

  if (customUa) {
    fwdHeaders.set('User-Agent', customUa);
  } else if (isJioTarget) {
    fwdHeaders.set('User-Agent', JIO_UA);
  } else if (!fwdHeaders.get('user-agent')) {
    fwdHeaders.set('User-Agent', DEFAULT_BROWSER_UA);
  }

  // For Jio key decryption endpoints, strip Referer/Origin/Accept to avoid 403 WAF rejections
  if (isKey && isJioTarget) {
    fwdHeaders.delete('referer');
    fwdHeaders.delete('origin');
    fwdHeaders.delete('accept');
    fwdHeaders.delete('accept-encoding');
    fwdHeaders.delete('accept-language');
  } else if (parsedCustomRef) {
    fwdHeaders.set('Referer', parsedCustomRef.href);
    if (!isKey) fwdHeaders.set('Origin', parsedCustomRef.origin);
  } else if (targetHost.includes('n18syndication') || targetHost.includes('cnbc')) {
    if (!fwdHeaders.has('referer')) fwdHeaders.set('Referer', 'https://www.cnbctv18.com/');
  } else if (targetHost.includes('jiolivestreaming')) {
    if (!fwdHeaders.has('referer')) fwdHeaders.set('Referer', 'https://jiotv.com/');
  }

  const searchParams = parsedTarget.searchParams;
  const urlChannelId = searchParams.get('channelid') || searchParams.get('channel_id') || searchParams.get('channelId');
  const urlSrno = searchParams.get('srno');
  const hdneaVal = searchParams.get('__hdnea__') || searchParams.get('hdnea');

  const existingCookie = fwdHeaders.get('cookie') || '';
  const cookiePairs = existingCookie ? existingCookie.split(';').map(s => s.trim()).filter(Boolean) : [];
  const cookieMap = new Map();
  for (const pair of cookiePairs) {
    const eqIdx = pair.indexOf('=');
    if (eqIdx !== -1) cookieMap.set(pair.slice(0, eqIdx).trim(), pair.slice(eqIdx + 1).trim());
  }

  if (hdneaVal && !cookieMap.has('__hdnea__')) {
    cookieMap.set('__hdnea__', hdneaVal);
  }

  if (isJioTarget) {
    for (const [pk, pv] of searchParams.entries()) {
      if (!cookieMap.has(pk)) cookieMap.set(pk, pv);
    }
    if (urlSrno && !fwdHeaders.get('srno')) fwdHeaders.set('srno', urlSrno);
    else if (!fwdHeaders.get('srno')) fwdHeaders.set('srno', '230203144000');

    if (urlChannelId && !fwdHeaders.get('channelid')) {
      fwdHeaders.set('channelid', urlChannelId);
      fwdHeaders.set('channelId', urlChannelId);
      fwdHeaders.set('channel_id', urlChannelId);
    }
    if (fwdHeaders.get('channelid') && !fwdHeaders.get('channel_id')) {
      fwdHeaders.set('channel_id', fwdHeaders.get('channelid'));
    }
    if (fwdHeaders.get('channel_id') && !fwdHeaders.get('channelid')) {
      fwdHeaders.set('channelid', fwdHeaders.get('channel_id'));
    }
    if (!fwdHeaders.get('appkey')) fwdHeaders.set('appkey', 'NzNiMDhlYzQyNjJm');
    if (!fwdHeaders.get('devicetype')) fwdHeaders.set('devicetype', 'phone');
    if (!fwdHeaders.get('os')) fwdHeaders.set('os', 'android');
    if (!fwdHeaders.get('osVersion')) fwdHeaders.set('osVersion', '13');
    if (!fwdHeaders.get('usergroup')) fwdHeaders.set('usergroup', 'tvYR7NSNn7rymo3F');
    if (!fwdHeaders.get('versionCode') && !fwdHeaders.get('versioncode')) fwdHeaders.set('versionCode', '424');
    if (!fwdHeaders.get('lbcookie')) fwdHeaders.set('lbcookie', '1');

    const sso = fwdHeaders.get('ssotoken');
    if (sso && !cookieMap.has('ssotoken')) cookieMap.set('ssotoken', sso);
    const auth = fwdHeaders.get('accesstoken');
    if (auth && !cookieMap.has('accesstoken')) cookieMap.set('accesstoken', auth);
    const lb = fwdHeaders.get('lbcookie');
    if (lb && !cookieMap.has('lbcookie')) cookieMap.set('lbcookie', lb);
    const uid = fwdHeaders.get('uniqueid') || fwdHeaders.get('uniqueId');
    if (uid && !cookieMap.has('uniqueId')) cookieMap.set('uniqueId', uid);
    const cid = fwdHeaders.get('channelid') || fwdHeaders.get('channel_id');
    if (cid && !cookieMap.has('channelid')) cookieMap.set('channelid', cid);
    const sr = fwdHeaders.get('srno');
    if (sr && !cookieMap.has('srno')) cookieMap.set('srno', sr);
  }

  if (cookieMap.size > 0) {
    fwdHeaders.set('Cookie', Array.from(cookieMap.entries()).map(([k, v]) => `${k}=${v}`).join('; '));
  }

  const fwdInit = {
    method: request.method,
    headers: fwdHeaders,
    body: request.method !== 'GET' && request.method !== 'HEAD' ? request.body : null,
    redirect: 'follow',
  };

  let upstream;
  let finalUrl = targetUrl;
  try {
    // Only public IPv4 and the pinned redirectors use sockets. Other
    // hosts keep the normal fetch transport and its final playlist URL.
    const socketConnect = parsedTarget.protocol === 'http:' &&
      (request.method === 'GET' || request.method === 'HEAD') ? await getCloudflareConnect() : null;
    if (socketConnect) {
      ({ upstream, finalUrl } = await fetchHttpOverSocket(targetUrl, fwdInit, socketConnect));
    } else {
      upstream = await fetch(targetUrl, fwdInit);
      finalUrl = upstream.url || targetUrl;
    }
  } catch (e) {
    const code = e.cause?.code;
    const detail = /^[A-Z0-9_]+$/.test(code || '') ? code : e.message;
    return jsonError({ error: 'Upstream fetch failed', detail }, 502, corsHeaders);
  }

  const finalPath = finalUrl.split('?')[0].toLowerCase();
  const upstreamType = (upstream.headers.get('content-type') || '').toLowerCase();
  const contentLength = Number(upstream.headers.get('content-length') || 0);
  const proxyBase = url.pathname.startsWith('/proxy') ? `${url.origin}/proxy/` : `${url.origin}/`;

  const respHeaders = new Headers();
  Object.entries(corsHeaders).forEach(([k, v]) => respHeaders.set(k, v));

  if (upstream.status === 204 || upstream.status === 304) {
    return new Response(null, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: respHeaders,
    });
  }

  // Some CDNs serve playlists as audio/x-mpegurl. Classify those before audio
  // so their relative playlists, maps and segments stay on the proxy route.
  const isExplicitPlaylist =
    upstream.ok &&
    !isKey &&
    (upstreamType.includes('mpegurl') ||
      upstreamType.includes('m3u') ||
      finalPath.endsWith('.m3u8') ||
      finalPath.endsWith('.m3u') ||
      (!/^(?:audio|video)\//.test(upstreamType) && /\.m3u8?$/.test(cleanPath)));
  const isMediaSegment = !isExplicitPlaylist && (
    upstreamType.startsWith('video/') || upstreamType.startsWith('audio/') ||
    upstreamType.includes('mp2t') || /\.(ts|m4s|mp4|aac)$/.test(finalPath)
  );
  if (!isExplicitPlaylist) {
    for (const name of ['Content-Range', 'Accept-Ranges']) {
      const value = upstream.headers.get(name);
      if (value) respHeaders.set(name, value);
    }
  }

  // Key responses are small (<= 4KB); buffer to inspect 16-byte key size and set binary content-type
  if (isKey && upstream.ok && contentLength <= 65536) {
    const bodyBuf = await upstream.arrayBuffer();
    if (bodyBuf.byteLength === 16 || bodyBuf.byteLength === 24 || bodyBuf.byteLength === 32) {
      respHeaders.set('Content-Type', 'application/octet-stream');
    } else if (upstreamType) {
      respHeaders.set('Content-Type', upstreamType);
    }
    respHeaders.set('Content-Length', String(bodyBuf.byteLength));
    respHeaders.set('Cache-Control', 'no-cache, no-store, must-revalidate');
    return new Response(bodyBuf, { status: upstream.status, statusText: upstream.statusText, headers: respHeaders });
  }

  // Peek first chunk on ambiguous non-segment 200 responses so extensionless .m3u8 redirects are also rewritten
  if (upstream.ok && !isMediaSegment && (isExplicitPlaylist || !contentLength || contentLength <= MAX_PLAYLIST_BYTES) && upstream.body) {
    const reader = upstream.body.getReader();
    const { done, value } = await reader.read();
    if (done || !value) {
      respHeaders.set('Content-Length', '0');
      if (upstreamType) respHeaders.set('Content-Type', upstreamType);
      return new Response(new Uint8Array(0), { status: upstream.status, statusText: upstream.statusText, headers: respHeaders });
    }

    if (isExplicitPlaylist || startsWithExtM3u(value)) {
      const fullBytes = await readStreamWithLimit(value, reader, MAX_PLAYLIST_BYTES);
      if (fullBytes && startsWithExtM3u(fullBytes)) {
        const rawText = new TextDecoder().decode(fullBytes);
        // A channel catalogue is an M3U file, but its URLs are independent streams.
        // Leave them untouched so each channel's #EXTVLCOPT headers still apply.
        if (/#EXTINF:/i.test(rawText) && !/#EXT-X-(?:TARGETDURATION|STREAM-INF|MEDIA-SEQUENCE)/i.test(rawText)) {
          respHeaders.set('Content-Type', 'audio/x-mpegurl; charset=utf-8');
          respHeaders.set('Cache-Control', 'no-cache, no-store, must-revalidate');
          return new Response(rawText, { status: upstream.status, statusText: upstream.statusText, headers: respHeaders });
        }
        const rewritten = rewriteM3u8Playlist(rawText, finalUrl, proxyBase, {
          customUa,
          customRef: parsedCustomRef ? parsedCustomRef.href : '',
          preserveJioToken: isJioTarget,
        });
        respHeaders.set('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
        respHeaders.set('Cache-Control', 'no-cache, no-store, must-revalidate');
        return new Response(rewritten, { status: upstream.status, statusText: upstream.statusText, headers: respHeaders });
      }
      if (fullBytes) {
        if (upstreamType) respHeaders.set('Content-Type', upstreamType);
        respHeaders.set('Content-Length', String(fullBytes.byteLength));
        respHeaders.set('Cache-Control', 'no-cache, no-store, must-revalidate');
        return new Response(fullBytes, { status: upstream.status, statusText: upstream.statusText, headers: respHeaders });
      }
      // Exceeded playlist limit — stream error or abort cleanly
      return jsonError({ error: 'Upstream response exceeded playlist buffer limit' }, 502, corsHeaders);
    }

    // Not an HLS playlist: stream first chunk + remainder without buffering
    const passthrough = new ReadableStream({
      start(controller) {
        controller.enqueue(value);
      },
      async pull(controller) {
        const next = await reader.read();
        if (next.done) controller.close();
        else controller.enqueue(next.value);
      },
      cancel(reason) {
        return reader.cancel(reason);
      },
    });
    if (upstreamType) respHeaders.set('Content-Type', upstreamType);
    respHeaders.set('Cache-Control', isMediaSegment ? 'public, max-age=30' : 'no-cache');
    return new Response(passthrough, { status: upstream.status, statusText: upstream.statusText, headers: respHeaders });
  }

  // Stream media segments and error responses directly without buffering in Worker memory
  if (upstreamType) respHeaders.set('Content-Type', upstreamType);
  respHeaders.set('Cache-Control', isMediaSegment ? 'public, max-age=30' : 'no-cache, no-store, must-revalidate');
  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: respHeaders,
  });
}
