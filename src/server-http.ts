#!/usr/bin/env node
/** HTTP MCP server. Auth via OAuth Bearer, then x-api-token, then ?key=. */

import 'dotenv/config';
import { createServer } from 'node:http';
import { createMcpServer, configSchema } from './mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import {
  corsHeaders,
  isPublicMcpPath,
  mcpPublicOrigin,
  protectedResourceMetadata,
  wwwAuthenticateHeader,
} from './oauth-metadata.js';
import { getApiKeyFromRequest, stripKeyFromUrl } from './request-auth.js';

const port = parseInt(process.env.PORT ?? '8080', 10);
const baseUrl = process.env.YTSM_BASE_URL ?? 'https://www.youtubetranscript.dev';
const timeoutMs = parseInt(process.env.YTSM_TIMEOUT_MS ?? '30000', 10);

function json(
  res: import('node:http').ServerResponse,
  status: number,
  body: unknown,
  extra: Record<string, string> = {},
  cors: Record<string, string> = {}
) {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    ...cors,
    ...extra,
  });
  res.end(JSON.stringify(body));
}

// Big enough for any MCP JSON-RPC message; anything larger is refused rather
// than buffered in memory.
const MAX_BODY_BYTES = 1024 * 1024;
const ALLOWED_METHODS = new Set(['GET', 'HEAD', 'POST', 'DELETE']);
const FORWARDED_TRANSPORT_HEADERS = new Set([
  'accept',
  'content-type',
  'mcp-protocol-version',
  'mcp-session-id',
  'last-event-id',
  'user-agent',
]);

const DEFAULT_ALLOWED_ORIGINS = new Set([
  'https://mcp.youtubetranscript.dev',
  'https://www.youtubetranscript.dev',
  'https://youtubetranscript.dev',
  'https://creatorresearch.dev',
  'https://www.creatorresearch.dev',
  'https://chatgpt.com',
  'https://chat.openai.com',
  'https://claude.ai',
]);

function isLocalHostname(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || hostname === '::1';
}

function isAllowedOrigin(originHeader: string, publicOrigin: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(originHeader);
  } catch {
    return false;
  }
  if (parsed.origin === publicOrigin) return true;
  if (DEFAULT_ALLOWED_ORIGINS.has(parsed.origin)) return true;
  if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && isLocalHostname(parsed.hostname)) {
    return true;
  }
  const extra = (process.env.MCP_ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return extra.includes(parsed.origin);
}

function isAllowedHost(hostHeader: string | undefined, publicOrigin: string): boolean {
  if (!hostHeader) return true;
  const hostname = hostHeader.trim().toLowerCase().replace(/:\d+$/, '');
  if (!hostname) return false;
  try {
    if (hostname === new URL(publicOrigin).hostname.toLowerCase()) return true;
  } catch {
    // ignore
  }
  if (isLocalHostname(hostname)) return true;
  if (hostname.endsWith('.onrender.com')) return true;
  const extra = (process.env.MCP_ALLOWED_HOSTS ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  return extra.includes(hostname);
}

function mcpCorsHeaders(originHeader: string | undefined, publicOrigin: string): Record<string, string> {
  if (!originHeader || !isAllowedOrigin(originHeader, publicOrigin)) {
    return { Vary: 'Origin' };
  }
  return {
    ...corsHeaders(),
    'Access-Control-Allow-Origin': originHeader,
    Vary: 'Origin',
  };
}

class BodyTooLargeError extends Error {}

async function readBody(nodeReq: import('node:http').IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of nodeReq) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) throw new BodyTooLargeError();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

// Every request goes through here. The handler is async, and a rejection that
// escaped it (a client hanging up mid-body, an odd method) would be unhandled
// and stop the whole process for every user.
const httpServer = createServer((nodeReq, nodeRes) => {
  handleRequest(nodeReq, nodeRes).catch((err) => {
    console.error('Request failed:', err);
    if (!nodeRes.headersSent) {
      nodeRes.writeHead(500, { 'Content-Type': 'text/plain', Vary: 'Origin' });
      nodeRes.end('Internal Server Error');
    } else {
      nodeRes.destroy();
    }
  });
});

httpServer.headersTimeout = 15_000;
httpServer.requestTimeout = 60_000;
httpServer.keepAliveTimeout = 65_000;

async function handleRequest(
  nodeReq: import('node:http').IncomingMessage,
  nodeRes: import('node:http').ServerResponse
): Promise<void> {
  const origin = mcpPublicOrigin();
  const reqUrl = nodeReq.url ?? '/';
  const rawOriginHeader = nodeReq.headers.origin;
  const reqOrigin = Array.isArray(rawOriginHeader) ? rawOriginHeader[0] : rawOriginHeader;
  const rawHostHeader = nodeReq.headers.host;
  const reqHost = Array.isArray(rawHostHeader) ? rawHostHeader[0] : rawHostHeader;

  if (!isAllowedHost(reqHost, origin)) {
    json(nodeRes, 403, { error: 'Invalid Host header' });
    return;
  }

  if (isPublicMcpPath(reqUrl)) {
    if (nodeReq.method === 'OPTIONS') {
      nodeRes.writeHead(204, corsHeaders());
      nodeRes.end();
      return;
    }
    const pathname = new URL(reqUrl, 'http://localhost').pathname;
    if (pathname === '/.well-known/oauth-protected-resource') {
      json(nodeRes, 200, protectedResourceMetadata(origin), {}, corsHeaders());
      return;
    }
    // RFC 9728: clients that connect to <origin>/mcp look for metadata here,
    // and expect `resource` to be the exact URL they connected to.
    if (pathname === '/.well-known/oauth-protected-resource/mcp') {
      json(nodeRes, 200, protectedResourceMetadata(`${origin}/mcp`), {}, corsHeaders());
      return;
    }
    if (pathname === '/.well-known/oauth-authorization-server') {
      nodeRes.writeHead(302, {
        Location: 'https://www.youtubetranscript.dev/.well-known/oauth-authorization-server',
        ...corsHeaders(),
      });
      nodeRes.end();
      return;
    }
    json(nodeRes, 404, { error: 'Not found' }, {}, corsHeaders());
    return;
  }

  // Per MCP Streamable HTTP spec, reject requests from untrusted browser Origins (DNS rebinding / CSRF defense).
  if (reqOrigin && !isAllowedOrigin(reqOrigin, origin)) {
    json(nodeRes, 403, { error: 'Origin not allowed' }, { Vary: 'Origin' });
    return;
  }

  const responseCors = mcpCorsHeaders(reqOrigin, origin);

  if (nodeReq.method === 'OPTIONS') {
    nodeRes.writeHead(204, responseCors);
    nodeRes.end();
    return;
  }

  const apiKey = getApiKeyFromRequest(nodeReq);
  if (!apiKey) {
    json(
      nodeRes,
      401,
      {
        error:
          'Authorization required. Use OAuth, Authorization: Bearer <API key>, or add ?key=<API key> to the server URL.',
      },
      {
        // Point /mcp callers at the /mcp metadata so `resource` matches their URL.
        'WWW-Authenticate': wwwAuthenticateHeader(
          new URL(reqUrl, 'http://localhost').pathname.replace(/\/+$/, '') === '/mcp' ? `${origin}/mcp` : origin
        ),
        'Access-Control-Expose-Headers': 'WWW-Authenticate',
      },
      responseCors
    );
    return;
  }

  const method = nodeReq.method ?? 'GET';
  if (!ALLOWED_METHODS.has(method)) {
    json(nodeRes, 405, { error: 'Method not allowed' }, { Allow: 'GET, HEAD, POST, DELETE, OPTIONS' }, responseCors);
    return;
  }

  let body: Buffer | undefined;
  if (method !== 'GET' && method !== 'HEAD') {
    try {
      body = await readBody(nodeReq);
    } catch (err) {
      if (err instanceof BodyTooLargeError) {
        json(nodeRes, 413, { error: 'Request body too large' }, {}, responseCors);
        nodeReq.resume();
        return;
      }
      throw err;
    }
  }

  const config = configSchema.parse({
    baseUrl,
    apiKey,
    timeoutMs,
    debug: process.env.DEBUG === 'true',
  });

  const { server } = createMcpServer(config);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
  });
  await server.connect(transport);

  const cleanPath = stripKeyFromUrl(nodeReq.url ?? '/');
  const url = `${origin}${cleanPath.startsWith('/') ? cleanPath : `/${cleanPath}`}`;

  const headers = new Headers();
  for (const [k, v] of Object.entries(nodeReq.headers)) {
    if (v && FORWARDED_TRANSPORT_HEADERS.has(k.toLowerCase())) {
      headers.set(k, Array.isArray(v) ? v.join(', ') : v);
    }
  }
  const request = new Request(url, {
    method,
    headers,
    body: body?.byteLength ? body : undefined,
  } as RequestInit);

  try {
    const response = await transport.handleRequest(request);
    const res = response ?? new Response('Not Found', { status: 404 });
    const resHeaders: Record<string, string> = { ...responseCors };
    res.headers.forEach((v, k) => {
      resHeaders[k] = v;
    });
    nodeRes.writeHead(res.status, resHeaders);
    if (res.body) {
      const reader = res.body.getReader();
      // A client that hangs up must not leave the stream, and this request's
      // MCP server, open forever.
      nodeRes.on('close', () => {
        reader.cancel().catch(() => {});
      });
      for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
        if (nodeRes.destroyed) break;
        nodeRes.write(chunk.value);
      }
    }
    nodeRes.end();
  } catch (err) {
    console.error('Server error:', err);
    if (!nodeRes.headersSent) {
      nodeRes.writeHead(500, { 'Content-Type': 'text/plain', ...responseCors });
      nodeRes.end('Internal Server Error');
    } else {
      nodeRes.destroy();
    }
  } finally {
    await server.close();
  }
}

httpServer.listen(port, () => {
  console.log(`MCP HTTP server on port ${port}`);
});
