#!/usr/bin/env node
// Entry point: loads the configuration, connects to Jellyfin in the background and serves
// MCP over HTTP (default, for the Docker container) or stdio (--stdio, for local clients).

import type { Server } from 'node:http';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { type Config, ConfigError, loadConfig } from './config.ts';
import { JellyfinContext } from './context.ts';
import { startHttpServer } from './http.ts';
import { errorMessage, log, setLogLevel } from './log.ts';
import { createMcpServer } from './server.ts';

function readConfig(): Config {
  try {
    return loadConfig();
  } catch (error) {
    if (error instanceof ConfigError) {
      log.error(`Configuration error: ${error.message}`);
      process.exit(2);
    }
    throw error;
  }
}

async function main(): Promise<void> {
  const config = readConfig();
  setLogLevel(config.logLevel);
  log.info(`Jellyfin MCP ${config.version} starting (transport: ${config.transport}, Jellyfin: ${config.jellyfinUrl})`);

  const ctx = new JellyfinContext(config);
  await ctx.init();
  ctx.start();

  let httpServer: Server | undefined;
  let closeStdio: (() => Promise<void>) | undefined;

  if (config.transport === 'stdio') {
    const server = createMcpServer(ctx);
    await server.connect(new StdioServerTransport());
    closeStdio = () => server.close();
    log.info('MCP server ready on stdio');
  } else {
    httpServer = await startHttpServer(ctx, () => createMcpServer(ctx));
  }

  let stopping = false;
  const shutdown = (signal: string): void => {
    if (stopping) return;
    stopping = true;
    log.info(`Shutting down (${signal})`);
    ctx.stop();
    setTimeout(() => process.exit(0), 5000).unref();
    void (async () => {
      await closeStdio?.().catch(() => undefined);
      if (httpServer) {
        httpServer.close();
        httpServer.closeAllConnections();
      }
      process.exit(0);
    })();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  if (config.transport === 'stdio') process.stdin.on('end', () => shutdown('stdin closed'));
}

main().catch((error: unknown) => {
  log.error(`Fatal: ${errorMessage(error)}`);
  process.exit(1);
});
