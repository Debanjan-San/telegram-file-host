export type FileStatus = 'active' | 'deleted' | 'reported';
export type StagingStatus = 'pending' | 'processing' | 'completed' | 'failed';

export interface FileRecord {
  public_id: string;
  original_name: string;
  mime_type: string;
  size_bytes: number;
  extension: string;
  bot_ref: string;
  channel_id: string;
  telegram_file_id: string;
  telegram_message_id: number;
  delete_token_hash: string;
  uploader_ip_hash: string;
  status: FileStatus;
  views: number;
  created_at: Date;
  deleted_at?: Date | null;
}

export interface StagingRecord {
  upload_id: string;
  staging_secret_hash: string;
  public_id: string;
  delete_token_hash: string;
  filename: string;
  mime_type: string;
  size_bytes: number;
  uploader_ip_hash: string;
  status: StagingStatus;
  blob_url?: string | null;
  blob_pathname?: string | null;
  error?: string | null;
  created_at: Date;
  expires_at: Date;
}

export interface BotStateRecord {
  bot_ref: string;
  status: 'active' | 'cooldown' | 'disabled';
  cooldown_until?: Date | null;
  total_uploads: number;
  last_error?: string | null;
  updated_at: Date;
}

export interface BotStatePatch {
  status?: BotStateRecord['status'];
  cooldown_until?: Date | null;
  last_error?: string | null;
  incrementUploads?: boolean;
}

export interface Store {
  readonly kind: 'mongo' | 'memory';
  init(): Promise<void>;
  createFile(file: FileRecord): Promise<void>;
  getFile(publicId: string): Promise<FileRecord | null>;
  incrementViews(publicId: string): Promise<void>;
  markFileDeleted(publicId: string): Promise<void>;
  createStaging(staging: StagingRecord): Promise<void>;
  getStaging(uploadId: string): Promise<StagingRecord | null>;
  updateStaging(uploadId: string, patch: Partial<StagingRecord>): Promise<void>;
  incrementCounter(key: string, expiresAt: Date, amount?: number): Promise<number>;
  upsertBotState(botRef: string, patch: BotStatePatch): Promise<void>;
  listBotStates(): Promise<BotStateRecord[]>;
}
