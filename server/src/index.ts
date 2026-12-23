import { loadConfig } from './config.js';
import { startServer } from './server.js';

try {
  process.loadEnvFile('.env'); // Node 20.12+; in production, env comes from the platform's secrets
} catch {
  /* no .env file */
}

async function main() {
  const config = loadConfig();
  const running = await startServer(config);

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[server] ${signal} received, shutting down`);
    // Releasing the leader lock lets another instance take over the simulator immediately.
    const force = setTimeout(() => process.exit(1), 10_000).unref();
    await running.close().catch((e) => console.error(e));
    clearTimeout(force);
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((err) => {
  console.error('[server] failed to start:', err.message ?? err);
  process.exit(1);
});
