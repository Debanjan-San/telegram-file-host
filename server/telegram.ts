import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import type { AppConfig } from './config.js';
import type { Store } from './types.js';

export interface TelegramUploadInput {
  data: ArrayBuffer;
  filename: string;
  mimeType: string;
}

export interface TelegramUploadResult {
  bot_ref: string;
  channel_id: string;
  file_id: string;
  message_id: number;
}

export interface TelegramDownload {
  body: ReadableStream<Uint8Array>;
  status: number;
  contentLength?: string | null;
  contentType?: string | null;
  contentRange?: string | null;
}

export interface TelegramService {
  readonly kind: 'real' | 'mock' | 'unconfigured';
  botCount(): number;
  init(): Promise<void>;
  upload(input: TelegramUploadInput): Promise<TelegramUploadResult>;
  download(botRef: string, fileId: string, rangeHeader?: string | null): Promise<TelegramDownload>;
  deleteMessage(botRef: string, channelId: string, messageId: number): Promise<boolean>;
}

export class TelegramNotConfiguredError extends Error {
  readonly status = 503;
  constructor() {
    super('Telegram storage is not configured. Set TELEGRAM_BOT_TOKENS and TELEGRAM_CHANNEL_IDS, or TELEGRAM_MOCK=1 for local development.');
  }
}

export function botRefForToken(token: string): string {
  return `bot_${createHash('sha256').update(token).digest('hex').slice(0, 12)}`;
}

const TELEGRAM_API = 'https://api.telegram.org';

interface BotRuntime {
  ref: string;
  token: string;
  inFlight: number;
  lastUsedAt: number;
  totalUploads: number;
  cooldownUntil: number;
  disabled: boolean;
}

interface TelegramApiResponse<T> {
  ok: boolean;
  description?: string;
  parameters?: { retry_after?: number };
  result?: T;
}

export interface TelegramMessageResult {
  message_id: number;
  document?: { file_id?: string };
  video?: { file_id?: string };
  animation?: { file_id?: string };
  audio?: { file_id?: string };
  voice?: { file_id?: string };
  sticker?: { file_id?: string };
  video_note?: { file_id?: string };
}

/**
 * Telegram classifies some uploads by content: e.g. a real MP4 with an audio
 * track sent via sendDocument comes back as a Message with a `video`
 * attachment and NO `document` field. Accept any attachment shape.
 */
export function extractAttachmentFileId(result: TelegramMessageResult): string | undefined {
  const fields = ['document', 'video', 'animation', 'audio', 'voice', 'sticker', 'video_note'] as const;
  for (const field of fields) {
    const attachment = result[field];
    if (attachment && typeof attachment.file_id === 'string' && attachment.file_id.length > 0) {
      return attachment.file_id;
    }
  }
  return undefined;
}

export class TelegramPool implements TelegramService {
  readonly kind = 'real' as const;
  private bots: BotRuntime[];
  private channels: string[];
  private store?: Store;
  private channelCursor = 0;
  private loaded = false;

  constructor(tokens: string[], channels: string[], store?: Store) {
    this.bots = tokens.map((token) => ({
      ref: botRefForToken(token),
      token,
      inFlight: 0,
      lastUsedAt: 0,
      totalUploads: 0,
      cooldownUntil: 0,
      disabled: false,
    }));
    this.channels = channels;
    this.store = store;
  }

  botCount(): number {
    return this.bots.filter((bot) => !bot.disabled).length;
  }

  async init(): Promise<void> {
    if (this.loaded || !this.store) return;
    this.loaded = true;
    try {
      const states = await this.store.listBotStates();
      const stateByRef = new Map(states.map((state) => [state.bot_ref, state]));
      for (const bot of this.bots) {
        const state = stateByRef.get(bot.ref);
        if (!state) continue;
        bot.totalUploads = state.total_uploads;
        if (state.status === 'disabled') bot.disabled = true;
        if (state.cooldown_until && state.cooldown_until.getTime() > Date.now()) {
          bot.cooldownUntil = state.cooldown_until.getTime();
        }
      }
    } catch {
      // Bot-state persistence is best-effort; in-memory pool still works.
    }
  }

  private nextChannel(): string {
    const channel = this.channels[this.channelCursor % this.channels.length];
    this.channelCursor += 1;
    return channel ?? '';
  }

  private chooseBot(exclude: Set<string>): BotRuntime | null {
    const now = Date.now();
    const candidates = this.bots
      .filter((bot) => !bot.disabled && !exclude.has(bot.ref) && bot.cooldownUntil <= now)
      .sort((a, b) => a.inFlight - b.inFlight || a.lastUsedAt - b.lastUsedAt || a.totalUploads - b.totalUploads);
    return candidates[0] ?? null;
  }

  private async persistBot(bot: BotRuntime, patch: Parameters<Store['upsertBotState']>[1]): Promise<void> {
    if (!this.store) return;
    try {
      await this.store.upsertBotState(bot.ref, patch);
    } catch {
      // best-effort
    }
  }

  async upload(input: TelegramUploadInput): Promise<TelegramUploadResult> {
    await this.init();
    const tried = new Set<string>();
    let lastError: Error | null = null;

    for (let attempt = 0; attempt < this.bots.length; attempt += 1) {
      const bot = this.chooseBot(tried);
      if (!bot) break;
      tried.add(bot.ref);
      const channelId = this.nextChannel();
      bot.inFlight += 1;
      bot.lastUsedAt = Date.now();
      try {
        const form = new FormData();
        form.append('chat_id', channelId);
        form.append('document', new Blob([input.data], { type: input.mimeType }), input.filename);
        form.append('caption', input.filename);

        const response = await fetch(`${TELEGRAM_API}/bot${bot.token}/sendDocument`, {
          method: 'POST',
          body: form,
          signal: AbortSignal.timeout(55_000),
        });
        const payload = (await response.json().catch(() => null)) as TelegramApiResponse<TelegramMessageResult> | null;

        if (!payload?.ok || !payload.result) {
          const description = payload?.description ?? `Telegram sendDocument failed with HTTP ${response.status}`;
          lastError = new Error(description);
          if (response.status === 429) {
            const retryAfter = payload?.parameters?.retry_after ?? 5;
            bot.cooldownUntil = Date.now() + (retryAfter + 1) * 1000;
            await this.persistBot(bot, {
              status: 'cooldown',
              cooldown_until: new Date(bot.cooldownUntil),
              last_error: description,
            });
            continue;
          }
          if (response.status === 401 || /bot token|unauthorized/i.test(description)) {
            bot.disabled = true;
            await this.persistBot(bot, { status: 'disabled', last_error: description });
            continue;
          }
          // Channel/chat errors usually affect every bot the same way; retrying is still cheap and bounded.
          continue;
        }

        const attachmentFileId = extractAttachmentFileId(payload.result);
        if (!attachmentFileId) {
          // Telegram accepted the upload but returned no recognised attachment.
          // Do not retry: re-sending would duplicate the file in the channel.
          lastError = new Error('Telegram returned no file_id for the uploaded document');
          break;
        }

        bot.totalUploads += 1;
        await this.persistBot(bot, {
          status: 'active',
          cooldown_until: null,
          last_error: null,
          incrementUploads: true,
        });
        return {
          bot_ref: bot.ref,
          channel_id: channelId,
          file_id: attachmentFileId,
          message_id: payload.result.message_id,
        };
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
      } finally {
        bot.inFlight = Math.max(0, bot.inFlight - 1);
      }
    }

    throw lastError ?? new Error('No healthy Telegram bot available');
  }

  private botByRef(ref: string): BotRuntime {
    const bot = this.bots.find((candidate) => candidate.ref === ref);
    if (!bot) throw new Error('The bot that uploaded this file is no longer configured');
    return bot;
  }

  async download(botRef: string, fileId: string, rangeHeader?: string | null): Promise<TelegramDownload> {
    await this.init();
    const bot = this.botByRef(botRef);
    const getFileUrl = `${TELEGRAM_API}/bot${bot.token}/getFile?file_id=${encodeURIComponent(fileId)}`;
    const metaResponse = await fetch(getFileUrl, { signal: AbortSignal.timeout(15_000) });
    const payload = (await metaResponse.json().catch(() => null)) as TelegramApiResponse<{ file_path: string }> | null;
    if (!payload?.ok || !payload.result?.file_path) {
      throw new Error(payload?.description ?? `Telegram getFile failed with HTTP ${metaResponse.status}`);
    }

    const filePath = payload.result.file_path.replace(/^\/+/, '');
    const fileUrl = `${TELEGRAM_API}/file/bot${bot.token}/${filePath}`;
    const response = await fetch(fileUrl, {
      headers: rangeHeader ? { Range: rangeHeader } : undefined,
      signal: AbortSignal.timeout(120_000),
    });
    if (!response.ok && response.status !== 206) {
      throw new Error(`Telegram file download failed with HTTP ${response.status}`);
    }
    if (!response.body) throw new Error('Telegram returned an empty file body');
    return {
      body: response.body,
      status: response.status,
      contentLength: response.headers.get('content-length'),
      contentType: response.headers.get('content-type'),
      contentRange: response.headers.get('content-range'),
    };
  }

  async deleteMessage(botRef: string, channelId: string, messageId: number): Promise<boolean> {
    try {
      const bot = this.botByRef(botRef);
      const response = await fetch(`${TELEGRAM_API}/bot${bot.token}/deleteMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: channelId, message_id: messageId }),
        signal: AbortSignal.timeout(15_000),
      });
      const payload = (await response.json().catch(() => null)) as TelegramApiResponse<boolean> | null;
      return Boolean(payload?.ok);
    } catch {
      return false;
    }
  }
}

export class MockTelegramService implements TelegramService {
  readonly kind = 'mock' as const;
  constructor(private dir: string) {}

  botCount(): number {
    return 1;
  }

  async init(): Promise<void> {
    await mkdir(this.dir, { recursive: true });
  }

  private pathFor(fileId: string): string {
    const id = fileId.replace(/^mock:/, '').replace(/[^a-zA-Z0-9-]/g, '');
    return join(this.dir, `${id}.bin`);
  }

  async upload(input: TelegramUploadInput): Promise<TelegramUploadResult> {
    await this.init();
    const id = randomUUID();
    await writeFile(this.pathFor(`mock:${id}`), Buffer.from(input.data));
    return {
      bot_ref: 'mock-bot',
      channel_id: 'mock-channel',
      file_id: `mock:${id}`,
      message_id: Math.floor(Math.random() * 2_147_483_647),
    };
  }

  async download(_botRef: string, fileId: string): Promise<TelegramDownload> {
    const stream = createReadStream(this.pathFor(fileId));
    await new Promise<void>((resolve, reject) => {
      stream.once('open', resolve);
      stream.once('error', reject);
    });
    return {
      body: Readable.toWeb(stream) as ReadableStream<Uint8Array>,
      status: 200,
    };
  }

  async deleteMessage(_botRef: string, _channelId: string, _messageId: number): Promise<boolean> {
    return true;
  }
}

export class UnconfiguredTelegramService implements TelegramService {
  readonly kind = 'unconfigured' as const;
  botCount(): number {
    return 0;
  }
  async init(): Promise<void> {}
  async upload(_input: TelegramUploadInput): Promise<TelegramUploadResult> {
    throw new TelegramNotConfiguredError();
  }
  async download(_botRef: string, _fileId: string): Promise<TelegramDownload> {
    throw new TelegramNotConfiguredError();
  }
  async deleteMessage(): Promise<boolean> {
    return false;
  }
}

export function createTelegramService(config: AppConfig, store: Store): TelegramService {
  if (config.telegramBotTokens.length > 0 && config.telegramChannelIds.length > 0) {
    return new TelegramPool(config.telegramBotTokens, config.telegramChannelIds, store);
  }
  if (config.allowMockTelegram) {
    return new MockTelegramService(config.mockDir);
  }
  return new UnconfiguredTelegramService();
}
