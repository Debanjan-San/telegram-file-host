import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { z } from 'zod';
import { loadConfig, type AppConfig } from './config.js';
import { detectMime } from './mime.js';
import {
  clientIp,
  getExtension,
  hashIp,
  hashValue,
  isBlockedExtension,
  isSafeInlineMime,
  randomPublicId,
  randomToken,
  safeCompare,
  sanitizeFilename,
} from './security.js';
import { createStore } from './store.js';
import {
  createTelegramService,
  TelegramNotConfiguredError,
  type TelegramService,
} from './telegram.js';
import type { FileRecord, StagingRecord, Store } from './types.js';

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly headers?: Record<string, string>,
    // Internal detail kept out of API responses (see onError), but recorded
    // on staging records so failures are diagnosable after the fact.
    readonly detail?: string,
  ) {
    super(message);
  }
}

function errorDetail(error: unknown): string {
  if (error instanceof HttpError && error.detail) return error.detail;
  return error instanceof Error ? error.message : String(error);
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1_000_000).toFixed(2)} MB`;
}

export interface AppDeps {
  config?: AppConfig;
  store?: Store;
  telegram?: TelegramService;
}

const initUploadSchema = z.object({
  filename: z.string().min(1).max(255),
  size: z.number().int().positive(),
  mime_type: z.string().max(100).optional(),
  mime: z.string().max(100).optional(),
});

const deleteFileSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{4,64}$/),
  delete_token: z.string().min(8).max(200),
});

interface ValidatedUpload {
  filename: string;
  mimeType: string;
  size: number;
  extension: string;
}

interface ProcessUploadArgs {
  data: ArrayBuffer;
  filename: string;
  declaredMimeType?: string;
  uploaderIpHash: string;
  countTowardRateLimit?: boolean;
  reserved?: { publicId: string; deleteTokenHash: string };
}

interface ProcessUploadResult {
  record: FileRecord;
  urlPath: string;
  deleteToken?: string;
}

export function createApp(deps: AppDeps = {}) {
  const config = deps.config ?? loadConfig();
  const store = deps.store ?? createStore(config);
  const telegram = deps.telegram ?? createTelegramService(config, store);

  let initError: string | null = null;
  const ready: Promise<void> = (async () => {
    try {
      await store.init();
      await telegram.init();
    } catch (error) {
      initError = error instanceof Error ? error.message : String(error);
      console.error('[init] dependency initialisation failed:', initError);
    }
  })();

  const app = new Hono();

  app.use('*', cors({
    origin: config.corsOrigin,
    allowMethods: ['GET', 'POST', 'PUT', 'OPTIONS'],
    exposeHeaders: ['Content-Length', 'Content-Range', 'Accept-Ranges'],
  }));

  app.use('*', async (_c, next) => {
    await ready;
    await next();
  });

  function publicBase(c: { req: { url: string; raw: Request } }): string {
    if (config.publicBaseUrl) return config.publicBaseUrl;
    const url = new URL(c.req.url);
    const forwardedProto = c.req.raw.headers.get('x-forwarded-proto')?.split(',')[0]?.trim();
    const forwardedHost = c.req.raw.headers.get('x-forwarded-host')?.trim();
    const proto = forwardedProto || url.protocol.replace(':', '');
    const host = forwardedHost || url.host;
    return `${proto}://${host}`;
  }

  function fileUrl(c: { req: { url: string; raw: Request } }, file: Pick<FileRecord, 'public_id' | 'original_name'>): string {
    return `${publicBase(c)}/f/${file.public_id}/${encodeURIComponent(file.original_name)}`;
  }

  function previewUrl(c: { req: { url: string; raw: Request } }, publicId: string): string {
    return `${publicBase(c)}/p/${publicId}`;
  }

  async function enforceRateLimit(ipHash: string, bytesReserved = 0): Promise<void> {
    const now = new Date();
    const hourStart = new Date(now);
    hourStart.setMinutes(0, 0, 0);
    const dayStart = new Date(now);
    dayStart.setHours(0, 0, 0, 0);
    const hourExpiry = new Date(hourStart.getTime() + 61 * 60 * 1000);
    const dayExpiry = new Date(dayStart.getTime() + 25 * 60 * 60 * 1000);
    const retryAfter = Math.max(1, Math.ceil((hourExpiry.getTime() - now.getTime()) / 1000));

    const hourCount = await store.incrementCounter(`up:${ipHash}:${hourStart.toISOString()}`, hourExpiry);
    if (hourCount > config.rateUploadsPerHour) {
      throw new HttpError(429, 'rate_limited', 'Upload rate limit exceeded for this hour. Please try again later.', {
        'Retry-After': String(retryAfter),
      });
    }
    const dayCount = await store.incrementCounter(`up:${ipHash}:${dayStart.toISOString()}`, dayExpiry);
    if (dayCount > config.rateUploadsPerDay) {
      throw new HttpError(429, 'rate_limited', 'Daily upload limit exceeded for this IP. Please try again tomorrow.', {
        'Retry-After': String(retryAfter),
      });
    }
    if (bytesReserved > 0) {
      const byteTotal = await store.incrementCounter(`bytes:${ipHash}:${dayStart.toISOString()}`, dayExpiry, bytesReserved);
      if (byteTotal > config.rateBytesPerDay) {
        throw new HttpError(429, 'rate_limited', 'Daily upload byte limit exceeded for this IP. Please try again tomorrow.', {
          'Retry-After': String(retryAfter),
        });
      }
    }
  }

  function validateUpload(filename: string, data: ArrayBuffer, declaredMimeType?: string): ValidatedUpload {
    const size = data.byteLength;
    if (size === 0) throw new HttpError(400, 'empty_file', 'The uploaded file is empty.');
    if (size > config.maxFileSizeBytes) {
      throw new HttpError(413, 'file_too_large', `File exceeds the maximum size of ${Math.round(config.maxFileSizeBytes / 1_000_000)} MB.`);
    }
    const rawExtension = getExtension(filename);
    if (isBlockedExtension(rawExtension)) {
      throw new HttpError(415, 'blocked_file_type', 'This file type is not allowed.');
    }

    const bytes = new Uint8Array(data);
    const detected = detectMime(bytes);
    if (detected && isBlockedExtension(detected.extension)) {
      throw new HttpError(415, 'blocked_file_type', 'This file type is not allowed.');
    }

    // Detected (magic-byte) type wins over the browser-declared type:
    // browsers label ".ts" (TypeScript source) as video/mp2ts, so trusting the
    // declared type would serve text files as video. Only for plain text do we
    // allow a more specific subtype implied by the extension (csv/json/...).
    const TEXT_EXTENSION_MIMES: Record<string, string> = {
      csv: 'text/csv',
      md: 'text/markdown',
      markdown: 'text/markdown',
      json: 'application/json',
      xml: 'application/xml',
      txt: 'text/plain',
      log: 'text/plain',
    };
    let mimeType = 'application/octet-stream';
    if (detected && detected.mime !== 'text/plain') {
      mimeType = detected.mime;
    } else if (detected) {
      mimeType = TEXT_EXTENSION_MIMES[rawExtension] ?? 'text/plain';
    } else if (declaredMimeType && /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i.test(declaredMimeType)) {
      mimeType = declaredMimeType.toLowerCase();
    }

    const safeName = sanitizeFilename(filename, detected?.extension ?? rawExtension);
    return {
      filename: safeName,
      mimeType,
      size,
      extension: getExtension(safeName) || detected?.extension || '',
    };
  }

  async function processUpload(args: ProcessUploadArgs): Promise<ProcessUploadResult> {
    const validated = validateUpload(args.filename, args.data, args.declaredMimeType);
    if (args.countTowardRateLimit ?? true) {
      await enforceRateLimit(args.uploaderIpHash, validated.size);
    }

    const deleteToken = args.reserved ? undefined : randomToken(32);
    const deleteTokenHash = args.reserved?.deleteTokenHash ?? hashValue(deleteToken ?? '');
    const publicId = args.reserved?.publicId ?? randomPublicId(10);

    let uploaded;
    try {
      uploaded = await telegram.upload({
        data: args.data,
        filename: validated.filename,
        mimeType: validated.mimeType,
      });
    } catch (error) {
      if (error instanceof TelegramNotConfiguredError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      console.error('[telegram] upload failed:', message);
      throw new HttpError(502, 'telegram_upload_failed', 'Telegram rejected the upload. Please try again.', undefined, message);
    }

    const record: FileRecord = {
      public_id: publicId,
      original_name: validated.filename,
      mime_type: validated.mimeType,
      size_bytes: validated.size,
      extension: validated.extension,
      bot_ref: uploaded.bot_ref,
      channel_id: uploaded.channel_id,
      telegram_file_id: uploaded.file_id,
      telegram_message_id: uploaded.message_id,
      delete_token_hash: deleteTokenHash,
      uploader_ip_hash: args.uploaderIpHash,
      status: 'active',
      views: 0,
      created_at: new Date(),
      deleted_at: null,
    };

    try {
      await store.createFile(record);
    } catch (error) {
      console.error('[store] creating file record failed, cleaning up Telegram message:', error);
      await telegram.deleteMessage(uploaded.bot_ref, uploaded.channel_id, uploaded.message_id).catch(() => false);
      throw new HttpError(500, 'upload_failed', 'The upload could not be saved. Please try again.');
    }

    return {
      record,
      urlPath: `/f/${record.public_id}/${encodeURIComponent(record.original_name)}`,
      deleteToken,
    };
  }

  function verifyStagingSecret(staging: StagingRecord, secret: string | undefined): void {
    if (!secret || !safeCompare(hashValue(secret), staging.staging_secret_hash)) {
      throw new HttpError(403, 'invalid_upload_secret', 'Invalid or missing upload secret.');
    }
  }

  app.get('/', (c) => c.json({ name: 'telegram-file-host', api: '/api/v1/health' }));
  app.get('/api/v1/health', (c) =>
    c.json({
      ok: !initError,
      store: store.kind,
      telegram: telegram.kind,
      bots: telegram.botCount(),
      maxFileSizeBytes: config.maxFileSizeBytes,
      directUploadLimitBytes: config.directUploadLimitBytes,
      ...(initError ? { initError } : {}),
    }),
  );

  // --- Direct upload (small files) -----------------------------------------
  const directUpload = async (c: any, compat: boolean) => {
    const contentLength = Number(c.req.header('content-length') ?? '0');
    if (contentLength > config.maxFileSizeBytes + 1024 * 1024) {
      throw new HttpError(413, 'file_too_large', `File exceeds the maximum size of ${Math.round(config.maxFileSizeBytes / 1_000_000)} MB.`);
    }

    let form: FormData;
    try {
      form = await c.req.formData();
    } catch {
      throw new HttpError(400, 'invalid_multipart', 'Expected a multipart form upload.');
    }

    const reqtype = form.get('reqtype');
    const fileValue = form.get('file') ?? form.get('fileToUpload');
    if (!(fileValue instanceof File)) {
      if (typeof reqtype === 'string' && reqtype === 'urlupload') {
        throw new HttpError(501, 'urlupload_not_supported', 'URL upload is not supported by this deployment.');
      }
      throw new HttpError(400, 'missing_file', 'No file was provided. Send it as the "file" form field.');
    }

    const data = await fileValue.arrayBuffer();
    const ipHash = hashIp(clientIp(c.req.raw.headers), config.ipSalt);
    const result = await processUpload({
      data,
      filename: fileValue.name || 'file',
      declaredMimeType: fileValue.type || undefined,
      uploaderIpHash: ipHash,
    });

    const url = fileUrl(c, result.record);
    if (compat || reqtype === 'fileupload') {
      return c.text(url);
    }
    return c.json({
      success: true,
      url,
      preview_url: previewUrl(c, result.record.public_id),
      id: result.record.public_id,
      filename: result.record.original_name,
      size: result.record.size_bytes,
      mime_type: result.record.mime_type,
      delete_token: result.deleteToken,
    });
  };

  app.post('/api/v1/upload', (c) => directUpload(c, false));
  app.post('/api/upload', (c) => directUpload(c, true));

  // --- Two-step staging (large files) --------------------------------------
  app.post('/api/v1/upload/init', async (c) => {
    const body = initUploadSchema.parse(await c.req.json().catch(() => {
      throw new HttpError(400, 'invalid_request', 'JSON body with filename and size is required.');
    }));
    const extension = getExtension(body.filename);
    if (isBlockedExtension(extension)) {
      throw new HttpError(415, 'blocked_file_type', 'This file type is not allowed.');
    }
    if (body.size > config.maxFileSizeBytes) {
      throw new HttpError(413, 'file_too_large', `File exceeds the maximum size of ${Math.round(config.maxFileSizeBytes / 1_000_000)} MB.`);
    }

    if (body.size <= config.directUploadLimitBytes) {
      return c.json({ mode: 'direct', message: 'Upload this file directly with POST /api/v1/upload (multipart field: file).' });
    }

    const ipHash = hashIp(clientIp(c.req.raw.headers), config.ipSalt);
    await enforceRateLimit(ipHash, body.size);

    const uploadId = randomToken(18);
    const stagingSecret = randomToken(32);
    const publicId = randomPublicId(10);
    const deleteToken = randomToken(32);
    const safeName = sanitizeFilename(body.filename, extension);
    const blobPathname = `uploads/${publicId}/${safeName}`;
    const now = new Date();
    const staging: StagingRecord = {
      upload_id: uploadId,
      staging_secret_hash: hashValue(stagingSecret),
      public_id: publicId,
      delete_token_hash: hashValue(deleteToken),
      filename: safeName,
      mime_type: body.mime_type ?? body.mime ?? 'application/octet-stream',
      size_bytes: body.size,
      uploader_ip_hash: ipHash,
      status: 'pending',
      blob_url: null,
      blob_pathname: config.blobToken ? blobPathname : null,
      error: null,
      created_at: now,
      expires_at: new Date(now.getTime() + 60 * 60 * 1000),
    };
    await store.createStaging(staging);

    const base: Record<string, unknown> = {
      mode: config.blobToken ? 'blob' : 'staging',
      upload_id: uploadId,
      staging_secret: stagingSecret,
      public_id: publicId,
      delete_token: deleteToken,
      filename: safeName,
      size: body.size,
      expires_at: staging.expires_at.toISOString(),
    };
    if (config.blobToken) {
      base.blob_pathname = blobPathname;
      base.handle_upload_url = `${publicBase(c)}/api/v1/blob/callback`;
    } else {
      base.upload_url = `${publicBase(c)}/api/v1/upload/staging/${uploadId}`;
    }
    return c.json(base, 201);
  });

  app.put('/api/v1/upload/staging/:uploadId', async (c) => {
    const uploadId = c.req.param('uploadId');
    const staging = await store.getStaging(uploadId);
    if (!staging) throw new HttpError(404, 'staging_not_found', 'Upload session not found.');
    verifyStagingSecret(staging, c.req.header('x-upload-secret') ?? undefined);
    if (staging.expires_at.getTime() < Date.now() && staging.status === 'pending') {
      await store.updateStaging(uploadId, { status: 'failed', error: 'Upload session expired.' });
      throw new HttpError(410, 'staging_expired', 'This upload session has expired. Please start again.');
    }
    if (staging.status === 'completed') {
      const file = await store.getFile(staging.public_id);
      if (file) return c.json({ success: true, status: 'completed', url: fileUrl(c, file), preview_url: previewUrl(c, file.public_id), id: file.public_id, filename: file.original_name, size: file.size_bytes, mime_type: file.mime_type });
    }
    if (staging.status === 'processing') {
      throw new HttpError(409, 'upload_in_progress', 'This upload is already being processed.');
    }

    const data = await c.req.raw.arrayBuffer();
    await store.updateStaging(uploadId, { status: 'processing', error: null });
    try {
      const result = await processUpload({
        data,
        filename: staging.filename,
        declaredMimeType: staging.mime_type,
        uploaderIpHash: staging.uploader_ip_hash,
        countTowardRateLimit: false,
        reserved: { publicId: staging.public_id, deleteTokenHash: staging.delete_token_hash },
      });
      await store.updateStaging(uploadId, { status: 'completed', error: null });
      return c.json({
        success: true,
        status: 'completed',
        url: fileUrl(c, result.record),
        preview_url: previewUrl(c, result.record.public_id),
        id: result.record.public_id,
        filename: result.record.original_name,
        size: result.record.size_bytes,
        mime_type: result.record.mime_type,
      });
    } catch (error) {
      const message = errorDetail(error);
      await store.updateStaging(uploadId, { status: 'failed', error: message.slice(0, 300) }).catch(() => undefined);
      throw error;
    }
  });

  app.get('/api/v1/upload/status/:uploadId', async (c) => {
    const staging = await store.getStaging(c.req.param('uploadId'));
    if (!staging) throw new HttpError(404, 'staging_not_found', 'Upload session not found.');
    verifyStagingSecret(staging, c.req.header('x-upload-secret') ?? c.req.query('secret'));
    const base: Record<string, unknown> = {
      status: staging.status,
      upload_id: staging.upload_id,
      filename: staging.filename,
      size: staging.size_bytes,
    };
    if (staging.status === 'completed') {
      const file = await store.getFile(staging.public_id);
      if (file) {
        base.url = fileUrl(c, file);
        base.preview_url = previewUrl(c, file.public_id);
        base.id = file.public_id;
        base.mime_type = file.mime_type;
      }
    }
    if (staging.error) base.error = staging.error;
    return c.json(base);
  });

  app.post('/api/v1/blob/callback', async (c) => {
    if (!config.blobToken) {
      throw new HttpError(503, 'blob_not_configured', 'Vercel Blob staging is not configured (BLOB_READ_WRITE_TOKEN missing).');
    }
    const [{ handleUpload }, { del }] = await Promise.all([
      import('@vercel/blob/client'),
      import('@vercel/blob'),
    ]);
    const body = (await c.req.json()) as Parameters<typeof handleUpload>[0]['body'];

    const result = await handleUpload({
      request: c.req.raw,
      body,
      onBeforeGenerateToken: async (pathname, clientPayload) => {
        const payload = JSON.parse(clientPayload ?? '{}') as { uploadId?: string; secret?: string };
        if (!payload.uploadId) throw new Error('Missing uploadId');
        const staging = await store.getStaging(payload.uploadId);
        if (!staging) throw new Error('Upload session not found');
        verifyStagingSecret(staging, payload.secret);
        if (pathname !== staging.blob_pathname) throw new Error('Unexpected upload path');
        return {
          tokenPayload: JSON.stringify({ uploadId: payload.uploadId }),
          addRandomSuffix: false,
          maximumSizeInBytes: staging.size_bytes,
        };
      },
      onUploadCompleted: async ({ blob, tokenPayload }) => {
        const payload = JSON.parse(tokenPayload ?? '{}') as { uploadId?: string };
        if (!payload.uploadId) throw new Error('Missing uploadId in tokenPayload');
        const staging = await store.getStaging(payload.uploadId);
        if (!staging) throw new Error('Upload session not found');
        if (staging.status === 'completed') return;
        await store.updateStaging(payload.uploadId, { status: 'processing', blob_url: blob.url, error: null });
        try {
          const response = await fetch(blob.url, { signal: AbortSignal.timeout(30_000) });
          if (!response.ok) throw new Error(`Blob download failed with HTTP ${response.status}`);
          const data = await response.arrayBuffer();
          await processUpload({
            data,
            filename: staging.filename,
            declaredMimeType: staging.mime_type,
            uploaderIpHash: staging.uploader_ip_hash,
            countTowardRateLimit: false,
            reserved: { publicId: staging.public_id, deleteTokenHash: staging.delete_token_hash },
          });
          await store.updateStaging(payload.uploadId, { status: 'completed', error: null });
          await del(blob.url).catch(() => undefined);
        } catch (error) {
          const message = errorDetail(error);
          await store.updateStaging(payload.uploadId, { status: 'failed', error: message.slice(0, 300) }).catch(() => undefined);
          throw error;
        }
      },
    });
    return c.json(result);
  });

  // --- File info / delete ----------------------------------------------------
  app.get('/api/v1/info/:id', async (c) => {
    const file = await store.getFile(c.req.param('id'));
    if (!file || file.status === 'deleted') throw new HttpError(404, 'not_found', 'File not found.');
    return c.json({
      success: true,
      id: file.public_id,
      filename: file.original_name,
      size: file.size_bytes,
      mime_type: file.mime_type,
      url: fileUrl(c, file),
      preview_url: previewUrl(c, file.public_id),
      views: file.views,
      created_at: file.created_at.toISOString(),
    });
  });

  app.post('/api/v1/delete', async (c) => {
    const body = deleteFileSchema.parse(await c.req.json().catch(() => {
      throw new HttpError(400, 'invalid_request', 'JSON body with id and delete_token is required.');
    }));
    const file = await store.getFile(body.id);
    if (!file) throw new HttpError(404, 'not_found', 'File not found.');
    if (!safeCompare(hashValue(body.delete_token), file.delete_token_hash)) {
      throw new HttpError(403, 'invalid_delete_token', 'Invalid delete token.');
    }
    if (file.status !== 'deleted') {
      await store.markFileDeleted(file.public_id);
      await telegram.deleteMessage(file.bot_ref, file.channel_id, file.telegram_message_id).catch(() => false);
    }
    return c.json({ success: true, id: file.public_id, deleted: true });
  });

  // --- Download ---------------------------------------------------------------
  const serveFile = async (c: any) => {
    const id = String(c.req.param('id') ?? '');
    if (!/^[A-Za-z0-9_-]{4,64}$/.test(id)) throw new HttpError(404, 'not_found', 'File not found.');
    const file = await store.getFile(id);
    if (!file || file.status === 'deleted') throw new HttpError(404, 'not_found', 'File not found.');

    const headers: Record<string, string> = {
      'Content-Type': file.mime_type,
      'Content-Disposition': `${isSafeInlineMime(file.mime_type) ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(file.original_name)}`,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'public, max-age=300',
      'Accept-Ranges': 'bytes',
    };

    // HEAD (used by link preview bots and health checks): answer from stored
    // metadata only. No Telegram fetch, no body, and no view counted.
    if (c.req.method === 'HEAD') {
      headers['Content-Length'] = String(file.size_bytes);
      return c.body(null, 200, headers);
    }

    const downloaded = await telegram.download(file.bot_ref, file.telegram_file_id, c.req.header('range') ?? null);
    await store.incrementViews(file.public_id).catch(() => undefined);

    if (downloaded.status === 206 && downloaded.contentRange) {
      headers['Content-Range'] = downloaded.contentRange;
      if (downloaded.contentLength) headers['Content-Length'] = downloaded.contentLength;
    } else {
      headers['Content-Length'] = String(file.size_bytes);
    }
    return c.body(downloaded.data, downloaded.status as never, headers);
  };

  app.get('/f/:id', serveFile);
  app.get('/f/:id/:filename', serveFile);
  app.get('/api/f/:id', serveFile);
  app.get('/api/v1/files/:id/download', serveFile);

  // --- Preview page -----------------------------------------------------------
  // Server-rendered on purpose: the meta tags are in the first response, so
  // Discord/Telegram/X unfurlers show a rich preview without running JS.
  const servePreview = async (c: any) => {
    const id = String(c.req.param('id') ?? '');
    const pageShell = (title: string, body: string, metaTags = ''): string =>
        `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
          `<meta name="robots" content="noindex"><title>${escapeHtml(title)} · FileDrop</title>${metaTags}` +
          `<style>body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#f7f8fa;color:#111827;margin:0}` +
          `.wrap{max-width:880px;margin:0 auto;padding:28px 18px 40px}.card{background:#fff;border:1px solid #e2e8f0;border-radius:16px;padding:24px;box-shadow:0 1px 2px rgba(15,23,42,.04)}` +
          `h1{font-size:21px;word-break:break-all;margin:0 0 6px;letter-spacing:-.01em}.meta{color:#64748b;font-size:14px}` +
          `img.preview,video.preview{max-width:100%;width:100%;height:auto;border-radius:10px;background:#000}` +
          `audio.preview{width:100%}iframe.pdf{width:100%;height:75vh;border:1px solid #e2e8f0;border-radius:10px;background:#fff}` +
          `pre.text{background:#f8fafc;border:1px solid #e2e8f0;color:#1e293b;border-radius:10px;padding:14px;overflow:auto;max-height:60vh;white-space:pre-wrap;word-break:break-word;font-size:13px;line-height:1.55}` +
          `.btn{display:inline-block;padding:11px 18px;border-radius:10px;background:#1f7aec;color:#fff;text-decoration:none;font-weight:600;border:0;cursor:pointer;font-size:15px}` +
          `.btn:hover{background:#1a68c9}.btn.secondary{background:#fff;border:1px solid #cbd5e1;color:#334155}` +
          `.row{display:flex;gap:10px;flex-wrap:wrap;margin-top:16px}code{word-break:break-all}` +
          `textarea{width:100%;background:#f8fafc;color:#334155;border:1px solid #e2e8f0;border-radius:10px;padding:10px;font-size:12.5px}` +
          `details{margin-top:12px}summary{cursor:pointer;color:#1f7aec;font-weight:600}.big{font-size:52px;text-align:center;padding:16px 0 4px}` +
          `.preview-footer{text-align:center;color:#94a3b8;font-size:13px;margin-top:18px}.preview-footer a{color:#1f7aec}</style></head>` +
          `<body><div class="wrap">${body}<p class="preview-footer">Hosted with <a href="/">FileDrop</a>. <a href="https://github.com/Debanjan-San/telegram-file-host" target="_blank" rel="noopener">Run your own instance on GitHub</a></p></div></body></html>`;

    if (!/^[A-Za-z0-9_-]{4,64}$/.test(id)) {
      return c.html(pageShell('Not found', '<div class="card"><h1>File not found</h1><p class="meta">This link does not exist or was removed.</p></div>'), 404);
    }
    const file = await store.getFile(id);
    if (!file || file.status === 'deleted') {
      return c.html(pageShell('Not found', '<div class="card"><h1>File not found</h1><p class="meta">This file was deleted or never existed.</p></div>'), 404);
    }

    const direct = fileUrl(c, file);
    const name = file.original_name;
    const mime = file.mime_type;
    const isImage = mime.startsWith('image/');
    const isVideo = mime.startsWith('video/');
    const isAudio = mime.startsWith('audio/');
    const isPdf = mime === 'application/pdf';
    const isText = mime.startsWith('text/') || mime === 'application/json' || mime === 'application/xml';
    const uploaded = file.created_at.toLocaleString('en-GB', { timeZone: 'UTC', dateStyle: 'medium', timeStyle: 'short' });

    let mediaHtml: string;
    if (isImage) {
      mediaHtml = `<img class="preview" src="${escapeHtml(direct)}" alt="${escapeHtml(name)}">`;
    } else if (isVideo) {
      mediaHtml = `<video class="preview" controls preload="metadata" playsinline src="${escapeHtml(direct)}"></video>`;
    } else if (isAudio) {
      mediaHtml = `<audio class="preview" controls preload="metadata" src="${escapeHtml(direct)}"></audio>`;
    } else if (isPdf) {
      mediaHtml = `<iframe class="pdf" src="${escapeHtml(direct)}" title="${escapeHtml(name)}"></iframe>`;
    } else if (isText) {
      mediaHtml = `<pre class="text" id="text-preview" data-url="${escapeHtml(direct)}">Loading preview…</pre>`;
    } else {
      mediaHtml = `<div class="big">📦</div><p class="meta" style="text-align:center">Preview is not available for this file type. Download it to view.</p>`;
    }

    const embedHtml = isImage
      ? `<img src="${direct}" alt="${escapeHtml(name)}">`
      : isVideo
        ? `<video controls src="${direct}"></video>`
        : isAudio
          ? `<audio controls src="${direct}"></audio>`
          : direct;
    const markdown = isImage ? `![${name}](${direct})` : `[${name}](${direct})`;
    const bbcode = isImage ? `[img]${direct}[/img]` : isVideo ? `[video]${direct}[/video]` : direct;

    const metaTags =
      `<meta property="og:title" content="${escapeHtml(name)}">` +
      `<meta property="og:description" content="${escapeHtml(`${formatBytes(file.size_bytes)} · ${mime} · via FileDrop`)}">` +
      `<meta property="og:type" content="${isVideo ? 'video.other' : 'website'}">` +
      (isImage ? `<meta property="og:image" content="${escapeHtml(direct)}"><meta name="twitter:card" content="summary_large_image">` : '') +
      (isVideo ? `<meta property="og:video" content="${escapeHtml(direct)}"><meta property="og:video:type" content="${escapeHtml(mime)}">` : '');

    const extraScript = `
      <script>
        var copyBtn = document.getElementById('copy-btn');
        if (copyBtn) copyBtn.addEventListener('click', function () {
          navigator.clipboard && navigator.clipboard.writeText(${JSON.stringify(direct)});
          copyBtn.textContent = 'Copied!';
          setTimeout(function () { copyBtn.textContent = 'Copy direct link'; }, 2000);
        });
        var textEl = document.getElementById('text-preview');
        if (textEl) fetch(textEl.dataset.url).then(function (r) { return r.text(); }).then(function (t) {
          textEl.textContent = t.length > 200000 ? t.slice(0, 200000) + '\\n… (truncated. Download to view the full file)' : t;
        }).catch(function () { textEl.textContent = 'Could not load preview.'; });
      </script>`;

    const body =
      `<div class="card">` +
      `<h1>${escapeHtml(name)}</h1>` +
      `<p class="meta">${escapeHtml(formatBytes(file.size_bytes))} · ${escapeHtml(mime)} · uploaded ${escapeHtml(uploaded)} UTC</p>` +
      mediaHtml +
      `<div class="row">` +
      `<a class="btn" href="${escapeHtml(direct)}" download>Download</a>` +
      `<a class="btn secondary" href="${escapeHtml(direct)}" target="_blank" rel="noopener">Open direct file</a>` +
      `<button class="btn secondary" id="copy-btn" type="button">Copy direct link</button>` +
      `</div>` +
      `<details><summary>Embed codes</summary>` +
      `<p class="meta">Direct link</p><textarea readonly rows="2">${escapeHtml(direct)}</textarea>` +
      `<p class="meta">HTML embed</p><textarea readonly rows="2">${escapeHtml(embedHtml)}</textarea>` +
      `<p class="meta">Markdown</p><textarea readonly rows="2">${escapeHtml(markdown)}</textarea>` +
      `<p class="meta">BBCode</p><textarea readonly rows="2">${escapeHtml(bbcode)}</textarea>` +
      `</details></div>` +
      extraScript;

    return c.html(pageShell(name, body, metaTags), 200);
  };

  app.get('/p/:id', servePreview);
  app.get('/api/p/:id', servePreview);

  app.notFound((c) => c.json({ success: false, error: 'not_found', message: 'Route not found.' }, 404));

  app.onError((err, c) => {
    if (err instanceof HttpError) {
      return c.json({ success: false, error: err.code, message: err.message }, err.status as never, err.headers);
    }
    if (err instanceof TelegramNotConfiguredError) {
      return c.json({ success: false, error: 'telegram_not_configured', message: err.message }, 503);
    }
    if (err instanceof z.ZodError) {
      return c.json({ success: false, error: 'validation_error', message: 'Invalid request.', issues: err.issues }, 400);
    }
    console.error('[api] unhandled error:', err);
    return c.json({ success: false, error: 'internal_error', message: 'Internal server error.' }, 500);
  });

  return app;
}
