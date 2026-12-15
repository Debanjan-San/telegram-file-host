import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig, type AppConfig } from '../server/config.js';
import { MemoryStore } from '../server/store.js';
import { MockTelegramService } from '../server/telegram.js';

const PNG_BYTES: Uint8Array<ArrayBuffer> = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5, 6, 7, 8,
]);

interface UploadBody {
  success: boolean;
  url: string;
  preview_url: string;
  id: string;
  filename: string;
  size: number;
  mime_type: string;
  delete_token: string;
}

async function makeApp(overrides: Partial<AppConfig> = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'telegram-host-test-'));
  const config: AppConfig = {
    ...loadConfig({
      TELEGRAM_MOCK: '1',
      MOCK_DIR: dir,
      IP_SALT: 'test-salt',
    }),
    maxFileSizeBytes: 100_000,
    directUploadLimitBytes: 10,
    rateUploadsPerHour: 20,
    rateUploadsPerDay: 200,
    rateBytesPerDay: 10_000_000,
    ...overrides,
  };
  const app = createApp({
    config,
    store: new MemoryStore(),
    telegram: new MockTelegramService(dir),
  });
  return app;
}

function uploadForm(bytes: Uint8Array<ArrayBuffer>, filename: string, mime = 'image/png') {
  const form = new FormData();
  form.append('file', new Blob([bytes], { type: mime }), filename);
  return form;
}

describe('telegram file host API', () => {
  it('reports health', async () => {
    const app = await makeApp();
    const response = await app.request('/api/v1/health');
    expect(response.status).toBe(200);
    const body = (await response.json()) as { ok: boolean; telegram: string };
    expect(body.ok).toBe(true);
    expect(body.telegram).toBe('mock');
  });

  it('uploads, downloads, reports info, and deletes a file', async () => {
    const app = await makeApp();

    const uploadResponse = await app.request('/api/v1/upload', {
      method: 'POST',
      body: uploadForm(PNG_BYTES, 'pic.png'),
    });
    expect(uploadResponse.status).toBe(200);
    const uploaded = (await uploadResponse.json()) as UploadBody;
    expect(uploaded.success).toBe(true);
    expect(uploaded.id).toMatch(/^[A-Za-z0-9]{10}$/);
    expect(uploaded.delete_token.length).toBeGreaterThan(10);
    expect(uploaded.url).toContain(`/f/${uploaded.id}/pic.png`);

    const infoResponse = await app.request(`/api/v1/info/${uploaded.id}`);
    expect(infoResponse.status).toBe(200);
    const info = (await infoResponse.json()) as { filename: string; size: number };
    expect(info.filename).toBe('pic.png');
    expect(info.size).toBe(PNG_BYTES.length);

    const downloadResponse = await app.request(`/f/${uploaded.id}/pic.png`);
    expect(downloadResponse.status).toBe(200);
    expect(downloadResponse.headers.get('content-type')).toContain('image/png');
    const downloaded = new Uint8Array(await downloadResponse.arrayBuffer());
    expect(downloaded).toEqual(PNG_BYTES);

    const wrongDelete = await app.request('/api/v1/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: uploaded.id, delete_token: 'wrong-token-value' }),
    });
    expect(wrongDelete.status).toBe(403);

    const deleteResponse = await app.request('/api/v1/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: uploaded.id, delete_token: uploaded.delete_token }),
    });
    expect(deleteResponse.status).toBe(200);

    const afterDelete = await app.request(`/f/${uploaded.id}/pic.png`);
    expect(afterDelete.status).toBe(404);
  });

  it('answers HEAD requests from metadata without a body', async () => {
    const app = await makeApp();
    const uploadResponse = await app.request('/api/v1/upload', {
      method: 'POST',
      body: uploadForm(PNG_BYTES, 'pic.png'),
    });
    const uploaded = (await uploadResponse.json()) as UploadBody;

    const head = await app.request(`/f/${uploaded.id}/pic.png`, { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(head.headers.get('content-type')).toContain('image/png');
    expect(head.headers.get('content-length')).toBe(String(PNG_BYTES.length));
    expect(await head.text()).toBe('');
  });

  it('supports the Catbox-compatible plain-text upload endpoint', async () => {
    const app = await makeApp();
    const form = uploadForm(PNG_BYTES, 'cat.png');
    form.append('reqtype', 'fileupload');
    form.append('fileToUpload', new Blob([PNG_BYTES], { type: 'image/png' }), 'cat.png');
    const response = await app.request('/api/upload', { method: 'POST', body: form });
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).toMatch(/\/f\/[A-Za-z0-9]{10}\/cat\.png$/);
  });

  it('does not trust a video MIME label for text files (.ts extension collision)', async () => {
    const app = await makeApp();
    // Browsers report TypeScript sources (.ts) as video/mp2ts. Magic-byte
    // sniffing must win so the file is stored/served as the text it is.
    const source = new TextEncoder().encode('import type { Packet } from "engine.io-parser";\nexport declare const x: 1;\n');
    const response = await app.request('/api/v1/upload', {
      method: 'POST',
      body: uploadForm(source, 'websocket.node.d.ts', 'video/mp2ts'),
    });
    expect(response.status).toBe(200);
    const uploaded = (await response.json()) as UploadBody;
    expect(uploaded.mime_type).toBe('text/plain');

    const download = await app.request(`/f/${uploaded.id}/websocket.node.d.ts`);
    expect(download.headers.get('content-type')).toContain('text/plain');
    expect(download.headers.get('content-disposition')).toContain('inline');
  });

  it('keeps specific text subtypes from the extension (csv)', async () => {
    const app = await makeApp();
    const csv = new TextEncoder().encode('a,b,c\n1,2,3\n');
    const response = await app.request('/api/v1/upload', {
      method: 'POST',
      body: uploadForm(csv, 'data.csv', 'text/csv'),
    });
    expect(response.status).toBe(200);
    const uploaded = (await response.json()) as UploadBody;
    expect(uploaded.mime_type).toBe('text/csv');
  });

  it('rejects blocked file types and oversized files', async () => {
    const app = await makeApp({ maxFileSizeBytes: 10 });

    const exeResponse = await app.request('/api/v1/upload', {
      method: 'POST',
      body: uploadForm(new Uint8Array([0x4d, 0x5a, 1, 2, 3]), 'evil.exe', 'application/octet-stream'),
    });
    expect(exeResponse.status).toBe(415);

    const bigResponse = await app.request('/api/v1/upload', {
      method: 'POST',
      body: uploadForm(new Uint8Array(64).fill(7), 'big.bin', 'application/octet-stream'),
    });
    expect(bigResponse.status).toBe(413);
  });

  it('enforces per-IP rate limits', async () => {
    const app = await makeApp({ rateUploadsPerHour: 1 });
    const headers = { 'x-forwarded-for': '203.0.113.7' };

    const first = await app.request('/api/v1/upload', { method: 'POST', headers, body: uploadForm(PNG_BYTES, 'a.png') });
    expect(first.status).toBe(200);

    const second = await app.request('/api/v1/upload', { method: 'POST', headers, body: uploadForm(PNG_BYTES, 'b.png') });
    expect(second.status).toBe(429);
    expect(second.headers.get('retry-after')).toBeTruthy();
  });

  it('serves a preview page with player, meta tags, and embed codes', async () => {
    const app = await makeApp();
    const uploadResponse = await app.request('/api/v1/upload', {
      method: 'POST',
      body: uploadForm(PNG_BYTES, 'pic.png'),
    });
    const uploaded = (await uploadResponse.json()) as UploadBody;
    expect(uploaded.preview_url).toContain(`/p/${uploaded.id}`);

    const preview = await app.request(`/p/${uploaded.id}`);
    expect(preview.status).toBe(200);
    expect(preview.headers.get('content-type')).toContain('text/html');
    const html = await preview.text();
    expect(html).toContain(`og:image" content="http://localhost/f/${uploaded.id}/pic.png`);
    expect(html).toContain('<img class="preview"');
    expect(html).toContain('Embed codes');
    expect(html).toContain('pic.png');
  });

  it('renders video, text, and generic previews by type', async () => {
    const app = await makeApp();

    const mp4Header = new Uint8Array(64);
    mp4Header.set([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
    const videoUpload = (await (await app.request('/api/v1/upload', {
      method: 'POST',
      body: uploadForm(mp4Header, 'clip.mp4', 'video/mp4'),
    })).json()) as UploadBody;
    const videoPreview = await (await app.request(`/p/${videoUpload.id}`)).text();
    expect(videoPreview).toContain('<video class="preview" controls');
    expect(videoPreview).toContain('og:video');

    const textUpload = (await (await app.request('/api/v1/upload', {
      method: 'POST',
      body: uploadForm(new TextEncoder().encode('hello preview\n'), 'note.txt', 'text/plain'),
    })).json()) as UploadBody;
    const textPreview = await (await app.request(`/p/${textUpload.id}`)).text();
    expect(textPreview).toContain('id="text-preview"');

    const zipUpload = (await (await app.request('/api/v1/upload', {
      method: 'POST',
      body: uploadForm(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 9, 9, 9, 9]), 'archive.zip', 'application/zip'),
    })).json()) as UploadBody;
    const zipPreview = await (await app.request(`/p/${zipUpload.id}`)).text();
    expect(zipPreview).toContain('Preview is not available for this file type');
  });

  it('escapes filenames in preview pages and 404s unknown ids', async () => {
    const app = await makeApp();
    const uploadResponse = await app.request('/api/v1/upload', {
      method: 'POST',
      body: uploadForm(new TextEncoder().encode('x'), 'a<b>.txt', 'text/plain'),
    });
    const uploaded = (await uploadResponse.json()) as UploadBody;
    const html = await (await app.request(`/p/${uploaded.id}`)).text();
    expect(html).toContain('a&lt;b&gt;.txt');
    expect(html).not.toContain('<h1>a<b>');

    const missing = await app.request('/p/ZzZzZzZzZz');
    expect(missing.status).toBe(404);
    expect(await missing.text()).toContain('File not found');
  });

  it('completes the two-step staging flow for larger files', async () => {
    const app = await makeApp({ directUploadLimitBytes: 4, maxFileSizeBytes: 100_000 });

    const initResponse = await app.request('/api/v1/upload/init', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filename: 'pic.png', size: PNG_BYTES.length, mime_type: 'image/png' }),
    });
    expect(initResponse.status).toBe(201);
    const init = (await initResponse.json()) as {
      mode: string;
      upload_id: string;
      staging_secret: string;
      upload_url: string;
      public_id: string;
    };
    expect(init.mode).toBe('staging');

    const putResponse = await app.request(`/api/v1/upload/staging/${init.upload_id}`, {
      method: 'PUT',
      headers: { 'x-upload-secret': init.staging_secret },
      body: PNG_BYTES,
    });
    expect(putResponse.status).toBe(200);
    const put = (await putResponse.json()) as { status: string; id: string };
    expect(put.status).toBe('completed');
    expect(put.id).toBe(init.public_id);

    const statusResponse = await app.request(`/api/v1/upload/status/${init.upload_id}`, {
      headers: { 'x-upload-secret': init.staging_secret },
    });
    expect(statusResponse.status).toBe(200);
    const status = (await statusResponse.json()) as { status: string; url?: string };
    expect(status.status).toBe('completed');
    expect(status.url).toContain(`/f/${init.public_id}/`);

    const download = await app.request(`/f/${init.public_id}/pic.png`);
    expect(download.status).toBe(200);
    expect(new Uint8Array(await download.arrayBuffer())).toEqual(PNG_BYTES);
  });
});
