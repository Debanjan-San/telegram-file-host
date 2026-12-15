import { getRequestListener } from '@hono/node-server';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createApp } from '../server/app.js';

// Single Vercel Node function for the whole API.
// vercel.json rewrites /api/* (and /f/*) here with ?__path=<original sub-path>;
// restore the real pathname before handing off to Hono.
const app = createApp();
const listener = getRequestListener(app.fetch);

export default function handler(req: IncomingMessage, res: ServerResponse) {
  try {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const path = url.searchParams.get('__path');
    if (path !== null) {
      url.pathname = `/api/${path.replace(/^\/+/, '')}`;
      url.searchParams.delete('__path');
      req.url = `${url.pathname}${url.search}`;
    }
  } catch {
    // Fall through with the original URL.
  }
  listener(req, res);
}
