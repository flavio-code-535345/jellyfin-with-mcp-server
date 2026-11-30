// HTTP endpoint: MCP over Streamable HTTP at /mcp, plus / (info) and /healthz.
//
// The endpoint is stateless: each POST gets a fresh MCP server and transport, so restarts
// and several clients need no session bookkeeping. Responses stream as SSE, with keep-alives,
// so long tool calls (backups, plugin installs, scans) are not cut off by proxies.

import { createHash, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { Config } from './config.ts';
import type { JellyfinContext } from './context.ts';
import { errorMessage, log } from './log.ts';

const MCP_PATHS = new Set(['/mcp', '/mcp/']);
const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

class HttpError extends Error {
  readonly status: number;
  readonly code: number;

  constructor(status: number, code: number, message: string) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
  }
}

export function isLoopback(address: string | undefined): boolean {
  if (!address) return false;
  return address === '::1' || address.startsWith('127.') || address.startsWith('::ffff:127.');
}

function isLocalHostHeader(host: string | undefined): boolean {
  if (!host) return false;
  try {
    return LOCAL_HOSTNAMES.has(new URL(`http://${host}`).hostname.toLowerCase());
  } catch {
    return false;
  }
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

/** Constant-time comparison of "Authorization: Bearer <token>" against the configured token. */
export function bearerMatches(header: string | undefined, token: string): boolean {
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header ?? '');
  if (!match?.[1]) return false;
  return timingSafeEqual(digest(match[1]), digest(token));
}

export type AuthDecision = { ok: true } | { ok: false; message: string };

export function authorize(config: Config, req: Pick<http.IncomingMessage, 'headers' | 'socket'>): AuthDecision {
  if (config.authToken) {
    return bearerMatches(req.headers.authorization, config.authToken)
      ? { ok: true }
      : { ok: false, message: 'Missing or wrong bearer token: send "Authorization: Bearer <MCP_AUTH_TOKEN>".' };
  }
  if (config.allowUnauthenticated) return { ok: true };
  // Without a token only local clients may connect. The Host check stops DNS-rebinding pages.
  if (isLoopback(req.socket.remoteAddress) && isLocalHostHeader(req.headers.host)) return { ok: true };
  return {
    ok: false,
    message:
      'MCP_AUTH_TOKEN is not set, so only clients on this machine (localhost) may connect. Set MCP_AUTH_TOKEN, or ' +
      'MCP_ALLOW_UNAUTHENTICATED=true on a network you trust.',
  };
}

export function originAllowed(config: Config, origin: string | undefined): boolean {
  if (origin === undefined) return true;
  const normalized = origin.trim().replace(/\/+$/, '');
  return config.allowedOrigins.includes('*') || config.allowedOrigins.includes(normalized);
}

function sendJson(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
}

function sendRpcError(res: http.ServerResponse, status: number, code: number, message: string, headers: Record<string, string> = {}): void {
  sendJson(res, status, { jsonrpc: '2.0', error: { code, message }, id: null }, headers);
}

async function readBody(req: http.IncomingMessage, limit: number): Promise<string> {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > limit) throw new HttpError(413, -32600, `Request body is larger than ${limit} bytes`);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer);
    size += buffer.length;
    if (size > limit) throw new HttpError(413, -32600, `Request body is larger than ${limit} bytes`);
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function setCorsHeaders(res: http.ServerResponse, origin: string): void {
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'POST, GET, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID');
  res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id, Mcp-Protocol-Version, WWW-Authenticate');
  res.setHeader('Access-Control-Max-Age', '600');
}

function authDescription(config: Config): string {
  if (config.authToken) return 'bearer token (MCP_AUTH_TOKEN)';
  return config.allowUnauthenticated ? 'none (MCP_ALLOW_UNAUTHENTICATED)' : 'none, localhost clients only';
}

export function createRequestHandler(
  ctx: JellyfinContext,
  createServer: () => McpServer,
): (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void> {
  const { config } = ctx;

  async function handleMcp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const origin = req.headers.origin;
    if (!originAllowed(config, origin)) {
      sendRpcError(res, 403, -32000, `Origin ${origin} is not allowed; add it to MCP_ALLOWED_ORIGINS to use this endpoint from a browser.`);
      return;
    }
    if (origin !== undefined) setCorsHeaders(res, origin);
    if (req.method === 'OPTIONS') {
      res.writeHead(204).end();
      return;
    }
    if (req.method !== 'POST') {
      sendRpcError(res, 405, -32000, 'Method not allowed: this endpoint is stateless; send JSON-RPC messages with POST.', { Allow: 'POST, OPTIONS' });
      return;
    }
    const decision = authorize(config, req);
    if (!decision.ok) {
      log.warn('Rejected MCP request', { from: req.socket.remoteAddress, reason: decision.message.slice(0, 60) });
      sendRpcError(res, 401, -32001, decision.message, { 'WWW-Authenticate': 'Bearer realm="jellyfin-mcp"' });
      return;
    }

    const text = await readBody(req, config.maxBodyBytes);
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      throw new HttpError(400, -32700, 'Parse error');
    }

    const server = createServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => {
      void transport.close().catch(() => undefined);
      void server.close().catch(() => undefined);
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  }

  return async (req, res) => {
    const started = Date.now();
    const path = (req.url ?? '/').split('?')[0] ?? '/';
    try {
      if (MCP_PATHS.has(path)) {
        await handleMcp(req, res);
      } else if (path === '/healthz' || path === '/health') {
        const detailed = isLoopback(req.socket.remoteAddress) || (config.authToken !== undefined && bearerMatches(req.headers.authorization, config.authToken));
        sendJson(res, 200, detailed ? { status: 'ok', ...ctx.status() } : { status: 'ok' });
      } else if (path === '/' && (req.method === 'GET' || req.method === 'HEAD')) {
        sendJson(res, 200, {
          name: 'jellyfin-mcp',
          version: config.version,
          mcp: { endpoint: '/mcp', transport: 'streamable-http', auth: authDescription(config) },
          health: '/healthz',
        });
      } else {
        sendJson(res, 404, { error: 'not found', mcpEndpoint: '/mcp' });
      }
    } catch (error) {
      if (error instanceof HttpError) {
        sendRpcError(res, error.status, error.code, error.message, error.status === 413 ? { Connection: 'close' } : {});
      } else {
        log.error('MCP request failed', { path, error: errorMessage(error) });
        sendRpcError(res, 500, -32603, 'Internal server error');
      }
    } finally {
      log.debug('http', { method: req.method, path, status: res.statusCode, ms: Date.now() - started });
    }
  };
}

export async function startHttpServer(ctx: JellyfinContext, createServer: () => McpServer): Promise<http.Server> {
  const { config } = ctx;
  const handler = createRequestHandler(ctx, createServer);
  const server = http.createServer((req, res) => {
    void handler(req, res);
  });
  server.headersTimeout = 60_000;
  server.keepAliveTimeout = 65_000;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  log.info(`MCP endpoint listening on http://${config.host}:${config.port}/mcp (auth: ${authDescription(config)})`);
  if (!config.authToken && config.allowUnauthenticated) {
    log.warn('MCP_ALLOW_UNAUTHENTICATED is on: anyone who can reach this port can administer Jellyfin');
  }
  return server;
}
