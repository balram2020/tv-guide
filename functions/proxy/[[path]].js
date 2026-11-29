/**
 * Cloudflare Pages Function: /proxy/*
 * Delegates to the shared CORS + HLS proxy handler in ../_proxy.js.
 */
import { handleProxyRequest } from '../_proxy.js';

export async function onRequest(context) {
  return handleProxyRequest(context.request);
}
