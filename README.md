# FileDrop (Telegram File Host)

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2FDebanjan-San%2Ftelegram-file-host&project-name=telegram-file-host&repository-name=telegram-file-host&env=TELEGRAM_BOT_TOKENS,TELEGRAM_CHANNEL_IDS,MONGODB_URI,BLOB_READ_WRITE_TOKEN,IP_SALT&envDescription=Telegram%20bot%20token%20and%20channel%20ID%2C%20MongoDB%20connection%20URI%2C%20Vercel%20Blob%20token%2C%20and%20IP%20salt.%20See%20the%20setup%20guide%20below.&envLink=https%3A%2F%2Fgithub.com%2FDebanjan-San%2Ftelegram-file-host%23environment-variables)

Catbox style anonymous file hosting for files up to **20 MB**. Uploads are stored in
Telegram through the Cloud Bot API, file metadata is stored in MongoDB Atlas, and the
website plus API run on Vercel serverless functions. Visitors only ever see your links.
Bot tokens and Telegram file URLs never leave the server.

**Live example deployment:** https://telegram-host.vercel.app

## Features

- Anonymous uploads, no account needed. Every upload returns a delete token.
- Direct file links at `/f/<id>/<filename>` that stream through your server.
- Preview pages at `/p/<id>` with players and viewers for images, video, audio, PDF,
  and text, plus embed codes and rich link previews in chat apps.
- Developer API for direct uploads, large uploads, file info, and deletion.
- Catbox compatible upload endpoint that returns a plain text URL.
- Bot pool support. Use one bot or many. Add tokens later with no code changes.
- Per IP rate limiting, blocked dangerous file types, private storage channel.
- Fully serverless on Vercel. No server to maintain.
- TypeScript end to end, Hono API, Vite and React frontend, native MongoDB driver.

## How it works

```text
Browser or API client
        |
        |  small file (up to 4 MB): direct multipart upload
        |  large file (4 MB to 20 MB): direct upload to Vercel Blob staging
        v
Vercel function (Hono, Node.js runtime)
        |
        |-- sendDocument --> Telegram Bot API --> private storage channel
        |-- metadata -----> MongoDB Atlas (files, bots, staging, rate limits)
        |
Visitor opens /f/<id>/... or /p/<id>
        |
        +-- server fetches the file from Telegram with the owning bot
            and streams it to the visitor (Range requests supported)
```

Why two upload paths? Vercel functions reject request bodies over about 4.5 MB, so
larger files are first uploaded directly from the browser to Vercel Blob. A Blob
webhook then copies the file to Telegram, saves the metadata, and deletes the staged
blob. The Cloud Bot API can retrieve files up to 20 MB with `getFile`, which is why
the hard upload cap is 20 MB.

## Tech stack

| Layer | Choice |
|---|---|
| Frontend | Vite, React, TypeScript (static, served from Vercel) |
| API | Hono on a single Vercel Node.js function (`api/index.ts`, rewrites in `vercel.json`) |
| Database | MongoDB Atlas via the native driver (in memory store for local mock mode) |
| File storage | Telegram Cloud Bot API, pool of bots posting to private channel(s) |
| Large upload staging | Vercel Blob (temporary only, deleted after transfer) |
| Tests | Vitest, with mock Telegram and in memory store |

## Deploy with Vercel (fastest path)

Before deploying, collect the values below. The button asks for them during setup.

### Step 1. Get a Telegram bot token and channel ID

1. Open Telegram and talk to [@BotFather](https://t.me/BotFather).
2. Send `/newbot`, choose a name and a unique username ending in `bot`.
3. Copy the token BotFather shows you. It looks like `123456789:AA...`.
   Treat it like a password. Anyone with it controls your bot.
4. Create a **private channel** in Telegram. This channel is your file storage.
   Use a name you recognise, for example `filedrop storage`.
5. Add your bot to the channel as an **admin** with permission to post messages.
6. Send one test message in the channel, for example `setup test`.
7. Get the channel ID (it looks like `-1001234567890`) with either method:
   - Open `https://api.telegram.org/bot<YOUR_TOKEN>/getUpdates` in a browser and find
     `chat.id` inside the `channel_post` object.
   - Or forward any message from the channel to [@userinfobot](https://t.me/userinfobot)
     and read the ID it reports.
8. Save the token as `TELEGRAM_BOT_TOKENS` and the ID as `TELEGRAM_CHANNEL_IDS`.
   If you add more bots later, join their tokens with commas and make every bot an
   admin in every storage channel.

Important: a file uploaded by bot one can only be retrieved through bot one.
Keep every token you have ever used in the env var, or those files will break.

### Step 2. Get a MongoDB Atlas connection URI

1. Create an account at [MongoDB Atlas](https://cloud.mongodb.com) (free tier is fine).
2. Create a cluster. The free **M0** shared cluster is enough for metadata.
   Any provider and region works. Wait until the cluster status is active.
3. Under **Database Access**, create a database user with a strong password.
   Use letters and numbers only in the password to avoid URL encoding problems
   in the connection string.
4. Under **Network Access**, add `0.0.0.0/0`. Vercel functions run from changing
   egress IPs, so a fixed IP allowlist will block production connections.
   Compensate with the strong password from step 3.
5. Click **Connect**, choose **Drivers**, and copy the `mongodb+srv://...` URI.
   Replace the `<username>` and `<password>` placeholders with your values.
6. Save it as `MONGODB_URI`. The app creates and uses a database named
   `telegram_file_host` by itself (`MONGODB_DB`).

### Step 3. Get a Vercel Blob read-write token

This token is only needed for uploads over 4 MB. Small uploads work without it.

1. Go to the [Vercel dashboard](https://vercel.com/dashboard) and open **Storage**.
2. Choose **Create** (or **Create Storage**), select **Blob**, and continue.
3. Set access to **Public** and name the store, for example `filedrop-staging`.
   Staged blobs are deleted seconds later after transfer to Telegram.
4. Create the store and copy its **read-write token**. It starts with
   `vercel_blob_rw_`. Save it as `BLOB_READ_WRITE_TOKEN`.

Alternative with the CLI, from a folder linked with `vercel link`:

```bash
npx vercel login
npx vercel link
npx vercel blob create-store filedrop-staging --access public --yes
```

This creates the store, connects it to the project, and adds
`BLOB_READ_WRITE_TOKEN` to the project environment variables.

Important: when you connect a Blob store to a project in the dashboard, tick
**Add a read-write token env var to this connection**. Without that tick, Vercel
only adds OIDC variables and this app keeps large uploads disabled. You can
fix this later under the store page, **Projects** tab, **Update Project Connection**.

### Step 4. Deploy

Click the **Deploy with Vercel** button at the top of this README, or deploy manually:

1. Fork or clone this repository into your own GitHub account.
2. In Vercel, choose **Add New → Project** and import the repository.
3. Keep the defaults from `vercel.json` (build `pnpm build`, output `dist`).
4. Add the environment variables below (Step 5) before the first deploy, or
   add them right after and redeploy.
5. Deploy. Vercel gives you a production URL such as
   `https://your-project.vercel.app`.

An IP salt value: generate one with
`python3 -c "import secrets; print(secrets.token_hex(32))"` and save it as `IP_SALT`.

### Step 5. Verify

```bash
curl https://YOUR-SITE.vercel.app/api/v1/health
```

Expected response:

```json
{"ok":true,"store":"mongo","telegram":"real","bots":1,"maxFileSizeBytes":20000000,"directUploadLimitBytes":4000000}
```

If `store` says `memory`, `MONGODB_URI` is missing or wrong. If `telegram` says
`unconfigured`, the bot token or channel ID env vars are missing.

Then open your site URL, upload a small image, and test a file over 4 MB to confirm
the Blob staging flow completed and shows a preview link.

## Environment variables

| Variable | Required | Description |
|---|---|---|
| `TELEGRAM_BOT_TOKENS` | Yes | Comma separated bot tokens from @BotFather |
| `TELEGRAM_CHANNEL_IDS` | Yes | Comma separated private storage channel IDs |
| `MONGODB_URI` | Yes for production | MongoDB Atlas SRV connection string |
| `MONGODB_DB` | No | Database name. Default `telegram_file_host` |
| `BLOB_READ_WRITE_TOKEN` | For files over 4 MB | Token from your Vercel Blob store |
| `IP_SALT` | Yes for production | Random string used to hash uploader IPs |
| `PUBLIC_BASE_URL` | No | Force the base URL used in generated links. Auto detected when empty |
| `MAX_FILE_MB` | No | Upload cap in MB. Default `20`. Keep at 20 or below for the Cloud Bot API |
| `DIRECT_UPLOAD_LIMIT_MB` | No | Direct upload threshold in MB. Default `4` |
| `RATE_UPLOADS_PER_HOUR` | No | Anonymous upload limit per IP per hour. Default `20` |
| `RATE_UPLOADS_PER_DAY` | No | Anonymous upload limit per IP per day. Default `200` |
| `RATE_BYTES_PER_DAY` | No | Anonymous upload bytes per IP per day, in MB. Default `500` |
| `TELEGRAM_MOCK` | Local only | Set to `1` to store files on local disk instead of Telegram |
| `MOCK_DIR` | Local only | Mock storage folder. Default `.data/mock-telegram` |

Never commit real values. `.env` and `.env.local` are gitignored. If a token was
ever pasted in public, rotate it: for Telegram use BotFather `/revoke`, then update
the env var and redeploy.

## Local development

Requirements: Node.js 20 or newer and pnpm.

```bash
git clone https://github.com/Debanjan-San/telegram-file-host.git
cd telegram-file-host
pnpm install
cp .env.example .env
pnpm dev
```

Open http://localhost:3000. For a zero config local demo, edit `.env` and leave
`TELEGRAM_BOT_TOKENS`, `TELEGRAM_CHANNEL_IDS`, and `MONGODB_URI` empty, then set
`TELEGRAM_MOCK=1`. Uploads go to `.data/mock-telegram/` and metadata stays in memory
for that process only. Mock mode is for local testing and must never be used in
production.

Scripts:

| Command | Description |
|---|---|
| `pnpm dev` | Local server with Vite middleware and the API on port 3000 |
| `pnpm build` | Build the frontend into `dist/` |
| `pnpm start` | Serve the built frontend plus API (uses `PORT`, default 3000) |
| `pnpm typecheck` | TypeScript check, no emit |
| `pnpm test` | Run the Vitest suite (mock Telegram, no credentials needed) |
| `pnpm verify` | Typecheck, tests, and production build together |

## API

JSON responses use `{ "success": true, ... }` on success and
`{ "success": false, "error": "...", "message": "..." }` on failure.
Rate limited responses include a `Retry-After` header.

### Upload directly: `POST /api/v1/upload`

Multipart form field `file`. Best for files up to 4 MB.

```bash
curl -F "file=@photo.png" https://YOUR-SITE.vercel.app/api/v1/upload
```

```json
{
  "success": true,
  "url": "https://YOUR-SITE.vercel.app/f/aB3xK9qR2z/photo.png",
  "preview_url": "https://YOUR-SITE.vercel.app/p/aB3xK9qR2z",
  "id": "aB3xK9qR2z",
  "filename": "photo.png",
  "size": 12345,
  "mime_type": "image/png",
  "delete_token": "<shown-once-token>"
}
```

### Upload larger files: two-step staging (4 MB to 20 MB)

1. Reserve an upload:

```bash
curl -X POST https://YOUR-SITE.vercel.app/api/v1/upload/init \
  -H 'Content-Type: application/json' \
  -d '{"filename":"video.mp4","size":15728640,"mime_type":"video/mp4"}'
```

The response contains `upload_id`, `staging_secret`, `public_id`, and
`delete_token`. Save the delete token now. It is only shown at this step.

2. Send the raw file bytes:

- In production (Blob mode), use the `@vercel/blob` client `upload()` helper with the
  returned `handle_upload_url`, `blob_pathname`, and
  `clientPayload` set to `{"uploadId": "...", "secret": "..."}`.
- In local mock mode, `PUT` the raw file to the returned `upload_url` with header
  `x-upload-secret: <staging_secret>`.

3. Poll until finished:

```bash
curl https://YOUR-SITE.vercel.app/api/v1/upload/status/<upload_id> \
  -H "x-upload-secret: <staging_secret>"
```

Status is `pending`, `processing`, `completed` (response includes `url` and
`preview_url`), or `failed` (response includes the internal error detail).

### Catbox compatible upload: `POST /api/upload`

```bash
curl -F "reqtype=fileupload" -F "fileToUpload=@photo.png" \
  https://YOUR-SITE.vercel.app/api/upload
```

Returns the bare file URL as plain text, so existing Catbox scripts work by
changing the host. `reqtype=urlupload` returns `501` by design, to avoid SSRF
from server-side URL fetching.

### Info, preview, download, delete

```bash
# Metadata as JSON
curl https://YOUR-SITE.vercel.app/api/v1/info/<id>

# Human preview page (players, embed codes, link unfurl previews)
# https://YOUR-SITE.vercel.app/p/<id>

# Direct file download or inline media
# https://YOUR-SITE.vercel.app/f/<id>/<filename>

# Delete with the token returned at upload time
curl -X POST https://YOUR-SITE.vercel.app/api/v1/delete \
  -H 'Content-Type: application/json' \
  -d '{"id":"<id>","delete_token":"<delete_token>"}'
```

Direct links stream the file through your server from Telegram. Range requests are
forwarded, so video seeking works. The temporary Telegram file URL, which contains
the bot token, is never exposed to visitors.

### Error codes

| Code | Meaning |
|---|---|
| 400 | Invalid request or missing file |
| 403 | Bad delete token or staging secret |
| 404 | File or route not found |
| 413 | File larger than the configured maximum |
| 415 | File type blocked for safety |
| 429 | Rate limit exceeded for this IP |
| 500 | Internal error |
| 502 | Telegram rejected the upload (detail is stored on the staging record) |
| 503 | Telegram or Blob storage is not configured |

## Security model

- Bot tokens live only in environment variables. They are never sent to browsers.
- Telegram `getFile` URLs (which embed the token) stay server side. Files are proxied.
- Delete tokens and staging secrets are stored only as SHA-256 hashes. The plaintext
  is returned once at upload time.
- Uploader IPs are salted hashes, used only for rate limiting.
- Executables, HTML, JavaScript, SVG, and script files are blocked by extension and
  by magic byte sniffing. Downloads send `X-Content-Type-Options: nosniff`.
- Magic byte detection wins over browser declared MIME types. This matters for `.ts`
  files, where TypeScript sources and MPEG-TS videos share an extension.
- Anonymous rate limits per IP: uploads per hour, uploads per day, and bytes per day.
- Storage channels should stay private, with bots as admins.

## Scaling the bot pool

Start with one bot. To add capacity:

1. Create another bot with @BotFather and add it as an admin to every storage channel.
2. Append its token to `TELEGRAM_BOT_TOKENS` (comma separated).
3. Redeploy, or wait for the next deployment to pick up the new env var.

The pool picks the least busy healthy bot per upload and pauses bots that return
Telegram flood wait (`429`) responses. Downloads always use the bot that uploaded the
file, and your practical ceiling becomes bandwidth and function timeouts, so cache
popular files later if a file goes viral. Never remove a token that still owns files
unless you accept those files becoming unavailable.

## Troubleshooting

| Symptom | Likely cause and fix |
|---|---|
| Health says `store: "memory"` | `MONGODB_URI` is missing or wrong in this environment |
| MongoDB authentication failed | Wrong username or password in the URI, or password characters need URL encoding. Reset the user password in Atlas and update the env var |
| MongoDB connection timeout | Network Access in Atlas does not allow `0.0.0.0/0` |
| Health says `telegram: "unconfigured"` | `TELEGRAM_BOT_TOKENS` or `TELEGRAM_CHANNEL_IDS` is missing |
| Upload returns Telegram rejected | Check Vercel function logs. Common causes: bot is not an admin in the channel, wrong channel ID, or Telegram flood wait on a single bot pool |
| Files over 4 MB fail in production | `BLOB_READ_WRITE_TOKEN` is missing. Connect the Blob store with the read-write token checkbox ticked, then redeploy |
| Staging mode returns a local upload URL on Vercel | Blob token is missing, so the init endpoint fell back to local staging, which Vercel cannot accept for large bodies. See the row above |
| Blob flow works on Vercel but not on localhost | Blob webhooks cannot reach localhost. Test large uploads against a preview deployment |
| A `.ts` file shows as video or text unexpectedly | `.ts` is both TypeScript and MPEG-TS video. Content sniffing decides the stored type. Browsers generally cannot play MPEG-TS in a web page, so use MP4 or WebM for playable video |
| Old files return 404 after an env change | The owning bot token was removed, the file was deleted, or you are hitting an instance without the in memory store (set `MONGODB_URI`) |

## Project structure

```text
api/index.ts          Single Vercel function entry (rewrites carry the original path)
server/
  app.ts              Hono routes: upload, init/staging, blob callback, info, delete, download, preview
  config.ts           Environment configuration
  store.ts            MongoDB Atlas store and in memory store
  telegram.ts         Bot pool, sendDocument, getFile download, deleteMessage
  mime.ts             Magic byte content detection
  security.ts         IDs, hashing, filename sanitize, client IP
  types.ts            Shared record types
server.ts             Local dev/production server (Vite middleware or static dist)
src/
  App.tsx             Upload UI and API docs
  api.ts              Browser upload client (direct, staging, Blob)
  main.tsx, styles.css
tests/                Vitest suites for the API and Telegram helpers
vercel.json           Build settings, function limits, rewrites for /api, /f, /p
```

## Limits to know before you deploy

- Maximum file size is 20 MB. This is a Cloud Bot API `getFile` limit, not a goal.
- The common direct upload path is limited by Vercel to about 4.5 MB per request,
  which is why the app uses Blob staging from 4 MB upward.
- Functions are capped at 60 seconds. A very large file on a very slow link can time
  out during transfer; clients can retry.
- Telegram is a storage backend here, not a CDN. Every download is proxied through
  your deployment, so bandwidth on your plan is the real scaling limit.
- Without `MONGODB_URI`, metadata is in memory per instance and will be lost.
  Production must set MongoDB Atlas.

## License

MIT. See [LICENSE](LICENSE).

## Credits and disclosure

This project was designed and **vibe coded with AI assistance**, then reviewed,
deployed, and tested by a human. The code is provided as is under the MIT license,
with no warranty. Use it at your own risk, especially before accepting public or
anonymous uploads, where moderation and abuse handling are your responsibility.
