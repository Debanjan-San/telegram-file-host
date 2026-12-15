export interface AppConfig {
  maxFileSizeBytes: number;
  directUploadLimitBytes: number;
  rateUploadsPerHour: number;
  rateUploadsPerDay: number;
  rateBytesPerDay: number;
  mongoUri?: string;
  mongoDb: string;
  ipSalt: string;
  telegramBotTokens: string[];
  telegramChannelIds: string[];
  allowMockTelegram: boolean;
  mockDir: string;
  blobToken?: string;
  publicBaseUrl?: string;
  corsOrigin: string;
}

const MB = 1_000_000;

function parsePositiveFloat(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parsePositiveInt(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseList(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
}

export function loadConfig(env: Record<string, string | undefined> = process.env): AppConfig {
  const maxFileMb = parsePositiveFloat(env.MAX_FILE_MB, 20);
  const directMb = parsePositiveFloat(env.DIRECT_UPLOAD_LIMIT_MB, 4);
  return {
    maxFileSizeBytes: Math.floor(maxFileMb * MB),
    directUploadLimitBytes: Math.floor(directMb * MB),
    rateUploadsPerHour: parsePositiveInt(env.RATE_UPLOADS_PER_HOUR, 20),
    rateUploadsPerDay: parsePositiveInt(env.RATE_UPLOADS_PER_DAY, 200),
    rateBytesPerDay: parsePositiveInt(env.RATE_BYTES_PER_DAY, 500) * MB,
    mongoUri: env.MONGODB_URI?.trim() || undefined,
    mongoDb: env.MONGODB_DB?.trim() || 'telegram_file_host',
    ipSalt: env.IP_SALT?.trim() || 'dev-only-change-ip-salt',
    telegramBotTokens: parseList(env.TELEGRAM_BOT_TOKENS),
    telegramChannelIds: parseList(env.TELEGRAM_CHANNEL_IDS),
    allowMockTelegram: env.TELEGRAM_MOCK === '1',
    mockDir: env.MOCK_DIR?.trim() || '.data/mock-telegram',
    blobToken: env.BLOB_READ_WRITE_TOKEN?.trim() || undefined,
    publicBaseUrl: env.PUBLIC_BASE_URL?.trim().replace(/\/$/, '') || undefined,
    corsOrigin: env.CORS_ORIGIN?.trim() || '*',
  };
}
