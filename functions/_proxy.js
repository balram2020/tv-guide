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
const URI_TAG_RE = /^#EXT-X-(?:KEY|MAP|MEDIA|I-FRAME-STREAM-INF|SESSION-KEY|SESSION-DATA|PART|PRELOAD-HINT|RENDITION-REPORT):/i;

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
    host.startsWith('127.') ||
    host.startsWith('10.') ||
    host.startsWith('192.168.') ||
    host.startsWith('169.254.') ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    /^f[cd][0-9a-f]{2}:/i.test(host) ||
    /^fe[89ab][0-9a-f]:/i.test(host) ||
    host.startsWith('::ffff:')
  ) {
    return true;
  }
  return false;
}

function sanitizeHeaderValue(val) {
  return (val || '').replace(/[\r\n]+/g, '').trim();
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
  try {
    upstream = await fetch(targetUrl, fwdInit);
  } catch (e) {
    const code = e.cause?.code;
    const detail = /^[A-Z0-9_]+$/.test(code || '') ? code : e.message;
    return jsonError({ error: 'Upstream fetch failed', detail }, 502, corsHeaders);
  }

  const finalUrl = upstream.url || targetUrl;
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
