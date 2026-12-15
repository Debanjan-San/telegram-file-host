export interface UploadResult {
  url: string;
  previewUrl: string;
  id: string;
  filename: string;
  size: number;
  mimeType: string;
  deleteToken: string;
  progress: number;
}

export interface InitResult {
  mode: 'direct' | 'blob' | 'staging';
  upload_id?: string;
  staging_secret?: string;
  public_id?: string;
  delete_token?: string;
  filename?: string;
  size?: number;
  upload_url?: string;
  handle_upload_url?: string;
  blob_pathname?: string;
  message?: string;
}

export const MAX_FILE_BYTES = 20 * 1_000_000;
export const DIRECT_LIMIT_BYTES = 4 * 1_000_000;

interface ApiErrorBody {
  message?: string;
  error?: string;
}

function derivePreviewUrl(url: string, id: string, previewUrl?: string): string {
  if (previewUrl) return previewUrl;
  try {
    return `${new URL(url).origin}/p/${id}`;
  } catch {
    return `/p/${id}`;
  }
}

async function errorMessage(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as ApiErrorBody;
    return body.message ?? body.error ?? `Request failed (${response.status})`;
  } catch {
    return `Request failed (${response.status})`;
  }
}

function xhrRequest(
  method: string,
  url: string,
  body: FormData | File | Blob,
  headers: Record<string, string>,
  onProgress?: (percent: number) => void,
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(method, url);
    for (const [key, value] of Object.entries(headers)) xhr.setRequestHeader(key, value);
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress?.(Math.round((event.loaded / event.total) * 100));
    };
    xhr.onload = () => resolve({ status: xhr.status, text: xhr.responseText });
    xhr.onerror = () => reject(new Error('Network error during upload'));
    xhr.send(body);
  });
}

async function directUpload(file: File, onProgress?: (percent: number) => void): Promise<UploadResult> {
  const form = new FormData();
  form.append('file', file);
  const response = await xhrRequest('POST', '/api/v1/upload', form, {}, onProgress);
  if (response.status < 200 || response.status >= 300) {
    let message = `Upload failed (${response.status})`;
    try {
      const body = JSON.parse(response.text) as ApiErrorBody;
      message = body.message ?? body.error ?? message;
    } catch {
      // keep default message
    }
    throw new Error(message);
  }
  const body = JSON.parse(response.text) as {
    url: string;
    preview_url?: string;
    id: string;
    filename: string;
    size: number;
    mime_type: string;
    delete_token: string;
  };
  return {
    url: body.url,
    previewUrl: derivePreviewUrl(body.url, body.id, body.preview_url),
    id: body.id,
    filename: body.filename,
    size: body.size,
    mimeType: body.mime_type,
    deleteToken: body.delete_token,
    progress: 100,
  };
}

async function initUpload(file: File): Promise<InitResult> {
  const response = await fetch('/api/v1/upload/init', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ filename: file.name, size: file.size, mime_type: file.type || undefined }),
  });
  if (!response.ok) throw new Error(await errorMessage(response));
  return (await response.json()) as InitResult;
}

async function uploadToStaging(file: File, init: InitResult, onProgress?: (percent: number) => void): Promise<UploadResult> {
  if (!init.upload_url || !init.upload_id || !init.staging_secret || !init.delete_token) {
    throw new Error('Invalid staging response from server');
  }
  const response = await xhrRequest('PUT', init.upload_url, file, {
    'x-upload-secret': init.staging_secret,
    'Content-Type': file.type || 'application/octet-stream',
  }, onProgress);
  if (response.status < 200 || response.status >= 300) {
    let message = `Upload failed (${response.status})`;
    try {
      const body = JSON.parse(response.text) as ApiErrorBody;
      message = body.message ?? body.error ?? message;
    } catch {
      // keep default message
    }
    throw new Error(message);
  }
  const body = JSON.parse(response.text) as { url: string; preview_url?: string; id: string; filename: string; size: number; mime_type: string };
  return {
    url: body.url,
    previewUrl: derivePreviewUrl(body.url, body.id, body.preview_url),
    id: body.id,
    filename: body.filename,
    size: body.size,
    mimeType: body.mime_type,
    deleteToken: init.delete_token,
    progress: 100,
  };
}

async function uploadToBlob(file: File, init: InitResult, onProgress?: (percent: number) => void): Promise<UploadResult> {
  if (!init.upload_id || !init.staging_secret || !init.delete_token || !init.blob_pathname || !init.handle_upload_url) {
    throw new Error('Invalid Blob staging response from server');
  }
  const { upload } = await import('@vercel/blob/client');
  await upload(init.blob_pathname, file, {
    access: 'public',
    handleUploadUrl: init.handle_upload_url,
    clientPayload: JSON.stringify({ uploadId: init.upload_id, secret: init.staging_secret }),
    multipart: true,
    onUploadProgress: (event) => onProgress?.(Math.round(event.percentage * 0.6)),
  });

  // The Blob webhook copies the file to Telegram in the background; poll until ready.
  for (let attempt = 0; attempt < 45; attempt += 1) {
    const response = await fetch(`/api/v1/upload/status/${encodeURIComponent(init.upload_id)}`, {
      headers: { 'x-upload-secret': init.staging_secret },
    });
    if (!response.ok) throw new Error(await errorMessage(response));
    const status = (await response.json()) as {
      status: string;
      url?: string;
      preview_url?: string;
      id?: string;
      filename?: string;
      size?: number;
      mime_type?: string;
      error?: string;
    };
    onProgress?.(60 + Math.min(39, attempt));
    if (status.status === 'completed' && status.url && status.id && status.filename && status.size) {
      return {
        url: status.url,
        previewUrl: derivePreviewUrl(status.url, status.id, status.preview_url),
        id: status.id,
        filename: status.filename,
        size: status.size,
        mimeType: status.mime_type ?? file.type,
        deleteToken: init.delete_token,
        progress: 100,
      };
    }
    if (status.status === 'failed') {
      throw new Error(status.error ?? 'Processing failed on the server');
    }
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  throw new Error('Upload is taking longer than expected. Check the link later or try again.');
}

export async function uploadFile(file: File, onProgress?: (percent: number) => void): Promise<UploadResult> {
  if (file.size === 0) throw new Error('The selected file is empty.');
  if (file.size > MAX_FILE_BYTES) throw new Error('File is larger than the 20 MB limit.');
  if (file.size <= DIRECT_LIMIT_BYTES) {
    return directUpload(file, onProgress);
  }
  const init = await initUpload(file);
  if (init.mode === 'direct') return directUpload(file, onProgress);
  if (init.mode === 'blob') return uploadToBlob(file, init, onProgress);
  return uploadToStaging(file, init, onProgress);
}
