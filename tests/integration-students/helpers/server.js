/**
 * Spawns the real server entry point (`node src/server.js`, as `npm start` does) on a
 * free local port for end-to-end tests. Server stderr is captured but never printed.
 */
import { spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

export async function freePort() {
  const srv = net.createServer();
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  await new Promise((r) => srv.close(r));
  return port;
}

export async function startServer(port) {
  const origin = `http://127.0.0.1:${port}`;
  const env = {
    ...process.env,
    NODE_ENV: 'development',
    PORT: String(port),
    LOG_LEVEL: 'error',
    AUTH_ALLOWED_ORIGINS: origin,
    SESSION_COOKIE_INSECURE_DEV: 'true',
  };
  const proc = spawn(process.execPath, ['src/server.js'], { cwd: root, env, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderrBytes = 0;
  proc.stderr.on('data', (d) => { stderrBytes += d.length; });
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) throw new Error(`server exited early (code ${proc.exitCode})`);
    try {
      const r = await fetch(`${origin}/api/v1/health`);
      if (r.ok) return proc;
    } catch { /* not listening yet */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  proc.kill('SIGKILL');
  throw new Error(`server did not become healthy (${stderrBytes} bytes of stderr withheld)`);
}

export async function stopServer(proc, signal = 'SIGTERM') {
  if (!proc || proc.exitCode !== null) return;
  const exited = new Promise((r) => proc.once('exit', r));
  proc.kill(signal);
  await exited;
}
