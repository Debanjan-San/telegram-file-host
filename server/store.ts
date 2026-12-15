import { MongoClient, type Db } from 'mongodb';
import type {
  BotStatePatch,
  BotStateRecord,
  FileRecord,
  StagingRecord,
  Store,
} from './types.js';
import type { AppConfig } from './config.js';

function cloneFile(file: FileRecord): FileRecord {
  return { ...file, created_at: new Date(file.created_at), deleted_at: file.deleted_at ? new Date(file.deleted_at) : file.deleted_at };
}

function cloneStaging(staging: StagingRecord): StagingRecord {
  return {
    ...staging,
    created_at: new Date(staging.created_at),
    expires_at: new Date(staging.expires_at),
  };
}

export class MemoryStore implements Store {
  readonly kind = 'memory' as const;
  private files = new Map<string, FileRecord>();
  private staging = new Map<string, StagingRecord>();
  private counters = new Map<string, { count: number; expiresAt: Date }>();
  private bots = new Map<string, BotStateRecord>();

  async init(): Promise<void> {}

  async createFile(file: FileRecord): Promise<void> {
    if (this.files.has(file.public_id)) throw new Error('duplicate public_id');
    this.files.set(file.public_id, cloneFile(file));
  }

  async getFile(publicId: string): Promise<FileRecord | null> {
    const file = this.files.get(publicId);
    return file ? cloneFile(file) : null;
  }

  async incrementViews(publicId: string): Promise<void> {
    const file = this.files.get(publicId);
    if (file) file.views += 1;
  }

  async markFileDeleted(publicId: string): Promise<void> {
    const file = this.files.get(publicId);
    if (file) {
      file.status = 'deleted';
      file.deleted_at = new Date();
    }
  }

  async createStaging(staging: StagingRecord): Promise<void> {
    if (this.staging.has(staging.upload_id)) throw new Error('duplicate upload_id');
    this.staging.set(staging.upload_id, cloneStaging(staging));
  }

  async getStaging(uploadId: string): Promise<StagingRecord | null> {
    const staging = this.staging.get(uploadId);
    return staging ? cloneStaging(staging) : null;
  }

  async updateStaging(uploadId: string, patch: Partial<StagingRecord>): Promise<void> {
    const staging = this.staging.get(uploadId);
    if (staging) Object.assign(staging, patch);
  }

  async incrementCounter(key: string, expiresAt: Date, amount = 1): Promise<number> {
    const now = new Date();
    let entry = this.counters.get(key);
    if (!entry || entry.expiresAt.getTime() <= now.getTime()) {
      entry = { count: 0, expiresAt };
      this.counters.set(key, entry);
    }
    entry.count += amount;
    return entry.count;
  }

  async upsertBotState(botRef: string, patch: BotStatePatch): Promise<void> {
    const existing = this.bots.get(botRef);
    const next: BotStateRecord = {
      bot_ref: botRef,
      status: patch.status ?? existing?.status ?? 'active',
      cooldown_until: patch.cooldown_until !== undefined ? patch.cooldown_until : existing?.cooldown_until ?? null,
      total_uploads: (existing?.total_uploads ?? 0) + (patch.incrementUploads ? 1 : 0),
      last_error: patch.last_error !== undefined ? patch.last_error : existing?.last_error ?? null,
      updated_at: new Date(),
    };
    this.bots.set(botRef, next);
  }

  async listBotStates(): Promise<BotStateRecord[]> {
    return [...this.bots.values()].map((bot) => ({ ...bot }));
  }
}

export class MongoStore implements Store {
  readonly kind = 'mongo' as const;
  private client: MongoClient;
  private db: Db;
  private ready: Promise<void> | null = null;

  constructor(config: AppConfig) {
    if (!config.mongoUri) throw new Error('MONGODB_URI is required for MongoStore');
    this.client = new MongoClient(config.mongoUri, {
      maxPoolSize: 5,
      minPoolSize: 0,
      serverSelectionTimeoutMS: 8_000,
    });
    this.db = this.client.db(config.mongoDb);
  }

  async init(): Promise<void> {
    if (!this.ready) {
      this.ready = (async () => {
        await this.client.connect();
        await Promise.all([
          this.db.collection('files').createIndex({ public_id: 1 }, { unique: true }),
          this.db.collection('files').createIndex({ created_at: -1 }),
          this.db.collection('staging_uploads').createIndex({ upload_id: 1 }, { unique: true }),
          this.db.collection('staging_uploads').createIndex({ expires_at: 1 }, { expireAfterSeconds: 0 }),
          this.db.collection('rate_limits').createIndex({ expires_at: 1 }, { expireAfterSeconds: 0 }),
          this.db.collection('bots').createIndex({ bot_ref: 1 }, { unique: true }),
        ]);
      })();
    }
    await this.ready;
  }

  async createFile(file: FileRecord): Promise<void> {
    await this.init();
    await this.db.collection<FileRecord>('files').insertOne(file);
  }

  async getFile(publicId: string): Promise<FileRecord | null> {
    await this.init();
    return this.db.collection<FileRecord>('files').findOne({ public_id: publicId });
  }

  async incrementViews(publicId: string): Promise<void> {
    await this.init();
    await this.db.collection('files').updateOne({ public_id: publicId }, { $inc: { views: 1 } });
  }

  async markFileDeleted(publicId: string): Promise<void> {
    await this.init();
    await this.db
      .collection('files')
      .updateOne({ public_id: publicId }, { $set: { status: 'deleted', deleted_at: new Date() } });
  }

  async createStaging(staging: StagingRecord): Promise<void> {
    await this.init();
    await this.db.collection<StagingRecord>('staging_uploads').insertOne(staging);
  }

  async getStaging(uploadId: string): Promise<StagingRecord | null> {
    await this.init();
    return this.db.collection<StagingRecord>('staging_uploads').findOne({ upload_id: uploadId });
  }

  async updateStaging(uploadId: string, patch: Partial<StagingRecord>): Promise<void> {
    await this.init();
    await this.db
      .collection('staging_uploads')
      .updateOne({ upload_id: uploadId }, { $set: patch });
  }

  async incrementCounter(key: string, expiresAt: Date, amount = 1): Promise<number> {
    await this.init();
    const doc = await this.db.collection<{ expires_at: Date; count: number }>('rate_limits').findOneAndUpdate(
      { _id: key } as never,
      [
        {
          $set: {
            count: { $add: [{ $ifNull: ['$count', 0] }, amount] },
            expires_at: { $ifNull: ['$expires_at', expiresAt] },
          },
        },
      ],
      { upsert: true, returnDocument: 'after' },
    );
    return doc?.count ?? amount;
  }

  async upsertBotState(botRef: string, patch: BotStatePatch): Promise<void> {
    await this.init();
    const set: Record<string, unknown> = { updated_at: new Date() };
    if (patch.status !== undefined) set.status = patch.status;
    if (patch.cooldown_until !== undefined) set.cooldown_until = patch.cooldown_until;
    if (patch.last_error !== undefined) set.last_error = patch.last_error;
    await this.db.collection('bots').updateOne(
      { bot_ref: botRef },
      {
        $set: set,
        $setOnInsert: { bot_ref: botRef, total_uploads: 0 },
        ...(patch.incrementUploads ? { $inc: { total_uploads: 1 } } : {}),
      },
      { upsert: true },
    );
  }

  async listBotStates(): Promise<BotStateRecord[]> {
    await this.init();
    return this.db.collection<BotStateRecord>('bots').find({}).toArray();
  }
}

export function createStore(config: AppConfig): Store {
  return config.mongoUri ? new MongoStore(config) : new MemoryStore();
}
