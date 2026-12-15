import { afterEach, describe, expect, it, vi } from 'vitest';
import { extractAttachmentFileId, TelegramPool } from '../server/telegram.js';

describe('extractAttachmentFileId', () => {
  it('reads document attachments', () => {
    expect(extractAttachmentFileId({ message_id: 1, document: { file_id: 'doc-1' } })).toBe('doc-1');
  });

  it('reads video attachments (real MP4s with audio come back as video, not document)', () => {
    expect(extractAttachmentFileId({ message_id: 2, video: { file_id: 'vid-1' } })).toBe('vid-1');
  });

  it('reads animation/audio attachments and prefers document when several exist', () => {
    expect(extractAttachmentFileId({ message_id: 3, animation: { file_id: 'anim-1' } })).toBe('anim-1');
    expect(extractAttachmentFileId({ message_id: 4, audio: { file_id: 'aud-1' } })).toBe('aud-1');
    expect(
      extractAttachmentFileId({ message_id: 5, document: { file_id: 'doc-x' }, video: { file_id: 'vid-x' } }),
    ).toBe('doc-x');
  });

  it('returns undefined when no attachment is present', () => {
    expect(extractAttachmentFileId({ message_id: 6 })).toBeUndefined();
    expect(extractAttachmentFileId({ message_id: 7, video: {} })).toBeUndefined();
  });
});

describe('TelegramPool with a video-shaped sendDocument response', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('extracts file_id from the video field and uploads exactly once', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({ ok: true, result: { message_id: 42, video: { file_id: 'video-file-123' } } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    const pool = new TelegramPool(['123456:fake-token'], ['-1001234567890']);
    const result = await pool.upload({
      data: new TextEncoder().encode('fake-mp4-bytes').buffer as ArrayBuffer,
      filename: 'clip.mp4',
      mimeType: 'video/mp4',
    });

    expect(result.file_id).toBe('video-file-123');
    expect(result.message_id).toBe(42);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
