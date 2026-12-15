import { useRef, useState } from 'react';
import { MAX_FILE_BYTES, uploadFile, type UploadResult } from './api';

const GITHUB_URL = 'https://github.com/Debanjan-San/telegram-file-host';
const DEPLOY_URL =
  'https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2FDebanjan-San%2Ftelegram-file-host&project-name=telegram-file-host&repository-name=telegram-file-host&env=TELEGRAM_BOT_TOKENS,TELEGRAM_CHANNEL_IDS,MONGODB_URI,BLOB_READ_WRITE_TOKEN,IP_SALT';

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1_000_000).toFixed(2)} MB`;
}

const DOCS_SNIPPETS = [
  {
    title: 'Upload directly (up to 4 MB)',
    code: `curl -F "file=@photo.png" https://YOUR-SITE.vercel.app/api/v1/upload`,
  },
  {
    title: 'Larger files (4 MB to 20 MB): two-step staging',
    code: `# 1) Reserve an upload
curl -X POST https://YOUR-SITE.vercel.app/api/v1/upload/init \\
  -H 'Content-Type: application/json' \\
  -d '{"filename":"video.mp4","size":15728640,"mime_type":"video/mp4"}'

# 2) PUT the raw file to the returned upload_url with header:
#    x-upload-secret: <staging_secret from step 1>
curl -X PUT <upload_url> -H "x-upload-secret: <staging_secret>" --data-binary @video.mp4

# 3) Check status
curl https://YOUR-SITE.vercel.app/api/v1/upload/status/<upload_id> \\
  -H "x-upload-secret: <staging_secret>"`,
  },
  {
    title: 'Catbox-compatible upload',
    code: `curl -F "reqtype=fileupload" -F "fileToUpload=@photo.png" \\
  https://YOUR-SITE.vercel.app/api/upload
# Returns the bare file URL as plain text, like Catbox.`,
  },
  {
    title: 'Delete a file (with the delete_token from upload)',
    code: `curl -X POST https://YOUR-SITE.vercel.app/api/v1/delete \\
  -H 'Content-Type: application/json' \\
  -d '{"id":"aB3xK9qR2z","delete_token":"<delete_token>"}'`,
  },
];

export default function App() {
  const [file, setFile] = useState<File | null>(null);
  const [dragging, setDragging] = useState(false);
  const [progress, setProgress] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<UploadResult | null>(null);
  const [copied, setCopied] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  function pickFile(candidate: File | null) {
    setError(null);
    setResult(null);
    if (!candidate) return;
    if (candidate.size === 0) {
      setError('That file is empty.');
      return;
    }
    if (candidate.size > MAX_FILE_BYTES) {
      setError(`That file is ${(candidate.size / 1_000_000).toFixed(1)} MB. The limit is 20 MB.`);
      return;
    }
    setFile(candidate);
  }

  async function onSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (!file || busy) return;
    setBusy(true);
    setError(null);
    setResult(null);
    setCopied(false);
    setProgress(0);
    try {
      const uploaded = await uploadFile(file, setProgress);
      setResult(uploaded);
    } catch (uploadError) {
      setError(uploadError instanceof Error ? uploadError.message : 'Upload failed');
    } finally {
      setBusy(false);
      setProgress(null);
    }
  }

  async function copyResult() {
    if (!result) return;
    try {
      await navigator.clipboard.writeText(result.url);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard unavailable in some contexts; the readonly input still allows manual copy.
    }
  }

  function reset() {
    setFile(null);
    setResult(null);
    setError(null);
    if (inputRef.current) inputRef.current.value = '';
  }

  return (
    <div className="page">
      <header className="topbar">
        <a className="brand" href="/">
          <img className="brand-icon" src="/icon.svg" alt="" />
          <span>FileDrop</span>
        </a>
        <nav className="topnav" aria-label="Main">
          <a href="#upload">Upload</a>
          <a href="#api">API</a>
          <a href={GITHUB_URL} target="_blank" rel="noreferrer">GitHub</a>
          <span className="topnav-note">Max 20 MB</span>
        </nav>
      </header>

      <section className="hero">
        <h1>Simple file hosting for sharing links</h1>
        <p>Upload a file up to 20&nbsp;MB and get a shareable link. No account is required.</p>
      </section>

      <main>
        <form className="card" id="upload" onSubmit={onSubmit}>
          <div
            className={`dropzone${dragging ? ' dragging' : ''}`}
            onDragOver={(event) => {
              event.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={(event) => {
              event.preventDefault();
              setDragging(false);
              pickFile(event.dataTransfer.files?.[0] ?? null);
            }}
            onClick={() => inputRef.current?.click()}
            role="button"
            tabIndex={0}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') inputRef.current?.click();
            }}
          >
            <input
              ref={inputRef}
              type="file"
              hidden
              onChange={(event) => pickFile(event.target.files?.[0] ?? null)}
            />
            {file ? (
              <>
                <div className="file-name">{file.name}</div>
                <div className="file-meta">{formatBytes(file.size)} · click to choose another file</div>
              </>
            ) : (
              <>
                <div className="drop-title">Drag &amp; drop a file here</div>
                <div className="file-meta">or click to browse · max 20 MB</div>
              </>
            )}
          </div>

          {progress !== null && (
            <div className="progress-track" aria-label="Upload progress">
              <div className="progress-bar" style={{ width: `${Math.min(100, progress)}%` }} />
            </div>
          )}

          {error && <div className="alert error" role="alert">{error}</div>}

          {!result ? (
            <button className="primary" type="submit" disabled={!file || busy}>
              {busy ? 'Uploading…' : 'Upload file'}
            </button>
          ) : (
            <div className="result">
              <div className="result-row">
                <input className="url-input" readOnly value={result.url} onFocus={(event) => event.target.select()} aria-label="File URL" />
                <button className="primary small" type="button" onClick={copyResult}>
                  {copied ? 'Copied!' : 'Copy link'}
                </button>
              </div>
              <p className="meta-line">
                {result.filename} · {formatBytes(result.size)} · <a href={result.url} target="_blank" rel="noreferrer">Open file ↗</a> · <a href={result.previewUrl} target="_blank" rel="noreferrer">Preview page ↗</a>
              </p>
              <div className="token-box">
                <strong>Delete token. Save it now, it is shown only once:</strong>
                <code>{result.deleteToken}</code>
                <span>Anyone with this token can delete the file. Use it via the API below.</span>
              </div>
              <button className="ghost" type="button" onClick={reset}>Upload another file</button>
            </div>
          )}
        </form>

        <section className="card">
          <h2>How it works</h2>
          <ol className="steps">
            <li><strong>Upload.</strong> Files up to 20 MB. No account and no sign-up.</li>
            <li><strong>Get a link.</strong> A short direct URL you can paste into chats, forums, or code.</li>
            <li><strong>Share it.</strong> Images and video play inline. Other files download directly.</li>
          </ol>
          <p className="fineprint">
            Executables and web scripts are blocked for safety. Uploads are rate-limited per IP.
            Files are stored privately and only accessible through their unguessable link.
          </p>
        </section>

        <section className="card open-source-card">
          <h2>Open source</h2>
          <p>
            FileDrop is built in the open under the MIT license. Star the repository,
            report issues, fork the code, or deploy your own instance with one click.
          </p>
          <div className="open-source-actions">
            <a className="primary small btn-link" href={GITHUB_URL} target="_blank" rel="noreferrer">View on GitHub</a>
            <a className="ghost btn-link" href={DEPLOY_URL} target="_blank" rel="noreferrer">Deploy your own</a>
          </div>
        </section>

        <section className="card" id="api">
          <h2>API</h2>
          <p className="section-intro">
            Upload programmatically from scripts and apps. Files up to 4 MB upload in one request.
            Files from 4 MB to 20 MB use a two-step flow.
          </p>
          {DOCS_SNIPPETS.map((snippet) => (
            <details key={snippet.title}>
              <summary>{snippet.title}</summary>
              <pre>{snippet.code}</pre>
            </details>
          ))}
        </section>
      </main>

      <footer>
        FileDrop. Maximum 20 MB per file. Anonymous uploads are rate limited.{' '}
        <a href={GITHUB_URL} target="_blank" rel="noreferrer">Source code on GitHub</a>
      </footer>
    </div>
  );
}
