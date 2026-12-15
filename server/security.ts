import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';

const PUBLIC_ID_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
const BLOCKED_EXTENSIONS = new Set([
  'exe', 'dll', 'so', 'dylib', 'bat', 'cmd', 'sh', 'ps1', 'scr', 'com', 'msi',
  'jar', 'apk', 'deb', 'rpm', 'run', 'bin', 'elf',
  'html', 'htm', 'xhtml', 'shtml', 'php', 'phtml', 'asp', 'aspx', 'jsp',
  'js', 'mjs', 'cjs', 'vbs', 'wsf', 'svg',
]);

export function randomPublicId(length = 10): string {
  let id = '';
  for (let i = 0; i < length; i += 1) {
    id += PUBLIC_ID_ALPHABET[randomInt(PUBLIC_ID_ALPHABET.length)];
  }
  return id;
}

export function randomToken(bytes = 24): string {
  return randomBytes(bytes).toString('base64url');
}

export function hashValue(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function hashIp(ip: string, salt: string): string {
  return hashValue(`${salt}:${ip}`);
}

export function safeCompare(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export function getExtension(filename: string): string {
  const clean = filename.split(/[\\/]/).pop() ?? '';
  const dot = clean.lastIndexOf('.');
  if (dot <= 0 || dot === clean.length - 1) return '';
  return clean.slice(dot + 1).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 12);
}

export function isBlockedExtension(extension: string): boolean {
  return BLOCKED_EXTENSIONS.has(extension);
}

export function sanitizeFilename(originalName: string, fallbackExtension: string): string {
  const base = (originalName.split(/[\\/]/).pop() ?? 'file')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/^\.+/, '')
    .trim();
  let name = base || 'file';
  if (!name.includes('.') && fallbackExtension) {
    name = `${name}.${fallbackExtension}`;
  }
  if (name.length > 180) {
    const ext = getExtension(name);
    const stem = ext ? name.slice(0, name.length - ext.length - 1) : name;
    name = ext ? `${stem.slice(0, 180 - ext.length - 1)}.${ext}` : stem.slice(0, 180);
  }
  return name;
}

export function isSafeInlineMime(mimeType: string): boolean {
  return (
    mimeType.startsWith('image/') ||
    mimeType === 'video/mp4' ||
    mimeType === 'video/webm' ||
    mimeType.startsWith('audio/') ||
    mimeType === 'application/pdf' ||
    mimeType === 'text/plain'
  );
}

export function clientIp(headers: Headers): string {
  const forwardedFor = headers.get('x-forwarded-for');
  const candidates = [
    headers.get('cf-connecting-ip'),
    headers.get('x-real-ip'),
    forwardedFor?.split(',')[0],
    headers.get('x-vercel-forwarded-for'),
  ];
  for (const candidate of candidates) {
    const ip = candidate?.trim();
    if (ip) return ip.slice(0, 100);
  }
  return 'unknown';
}
