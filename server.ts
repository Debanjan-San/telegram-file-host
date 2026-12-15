import { getRequestListener } from '@hono/node-server';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './server/app.js';

const rootDir = join(fileURLToPath(new URL('.', import.meta.url)));
try {
  process.loadEnvFile(join(rootDir, '.env'));
} catch {
  // No local .env file — platform environment variables (Vercel) are used as-is.
}
const isProduction = process.env.NODE_ENV === 'production';
const port = Number.parseInt(process.env.PORT ?? '3000', 10);

const app = createApp();
const apiListener = getRequestListener(app.fetch);

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

function serveStaticFile(res: import('node:http').ServerResponse, filePath: string): boolean {
  if (!existsSync(filePath) || !statSync(filePath).isFile()) return false;
  const type = MIME_TYPES[extname(filePath).toLowerCase()] ?? 'application/octet-stream';
  res.writeHead(200, { 'Content-Type': type });
  createReadStream(filePath).pipe(res);
  return true;
}

async function main() {
  let handleFrontend: (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void;

  if (isProduction) {
    const distDir = join(rootDir, 'dist');
    handleFrontend = (req, res) => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const pathname = decodeURIComponent(url.pathname);
      const distFile = normalize(join(distDir, `.${pathname}`));
      if (distFile.startsWith(distDir) && serveStaticFile(res, distFile)) return;
      if (serveStaticFile(res, join(distDir, 'index.html'))) return;
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not found. Run `pnpm build` first.');
    };
  } else {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true, port },
      appType: 'spa',
    });
    handleFrontend = (req, res) => {
      vite.middlewares(req, res, async () => {
        res.writeHead(404);
        res.end('Not found');
      });
    };
  }

  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    if (pathname.startsWith('/api/') || pathname.startsWith('/f/') || pathname.startsWith('/p/')) {
      apiListener(req, res);
      return;
    }
    handleFrontend(req, res);
  });

  server.listen(port, () => {
    console.log(`FileDrop dev server listening on http://localhost:${port} (${isProduction ? 'production static' : 'vite middleware'})`);
  });
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
