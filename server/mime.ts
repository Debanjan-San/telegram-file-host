export interface DetectedMime {
  mime: string;
  extension: string;
}

function startsWith(bytes: Uint8Array, signature: number[], offset = 0): boolean {
  return signature.every((byte, index) => bytes[offset + index] === byte);
}

function ascii(bytes: Uint8Array, start: number, length: number): string {
  let out = '';
  for (let i = start; i < start + length && i < bytes.length; i += 1) {
    const code = bytes[i];
    if (code === undefined) break;
    out += String.fromCharCode(code);
  }
  return out;
}

export function detectMime(data: Uint8Array): DetectedMime | null {
  if (data.length < 4) return null;

  if (startsWith(data, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return { mime: 'image/png', extension: 'png' };
  }
  if (startsWith(data, [0xff, 0xd8, 0xff])) {
    return { mime: 'image/jpeg', extension: 'jpg' };
  }
  if (ascii(data, 0, 4) === 'GIF8') return { mime: 'image/gif', extension: 'gif' };
  if (ascii(data, 0, 4) === 'RIFF' && ascii(data, 8, 4) === 'WEBP') {
    return { mime: 'image/webp', extension: 'webp' };
  }
  if (ascii(data, 0, 4) === 'RIFF' && ascii(data, 8, 4) === 'WAVE') {
    return { mime: 'audio/wav', extension: 'wav' };
  }
  if (ascii(data, 0, 4) === '%PDF') return { mime: 'application/pdf', extension: 'pdf' };
  if (startsWith(data, [0x50, 0x4b, 0x03, 0x04])) {
    return { mime: 'application/zip', extension: 'zip' };
  }
  if (startsWith(data, [0x1f, 0x8b])) return { mime: 'application/gzip', extension: 'gz' };
  if (ascii(data, 4, 4) === 'ftyp') {
    const brand = ascii(data, 8, 4);
    if (brand.startsWith('avif') || brand.startsWith('avis')) {
      return { mime: 'image/avif', extension: 'avif' };
    }
    if (brand.startsWith('heic') || brand.startsWith('heix') || brand.startsWith('mif1')) {
      return { mime: 'image/heic', extension: 'heic' };
    }
    return { mime: 'video/mp4', extension: 'mp4' };
  }
  if (startsWith(data, [0x1a, 0x45, 0xdf, 0xa3])) {
    return { mime: 'video/webm', extension: 'webm' };
  }
  // MPEG-TS: 0x47 sync byte at the start of every 188-byte packet.
  if (data[0] === 0x47 && (data.length < 377 || data[188] === 0x47)) {
    return { mime: 'video/mp2ts', extension: 'ts' };
  }
  if (ascii(data, 0, 3) === 'ID3' || startsWith(data, [0xff, 0xfb]) || startsWith(data, [0xff, 0xf3])) {
    return { mime: 'audio/mpeg', extension: 'mp3' };
  }
  if (ascii(data, 0, 4) === 'OggS') return { mime: 'audio/ogg', extension: 'ogg' };
  if (ascii(data, 0, 4) === 'fLaC') return { mime: 'audio/flac', extension: 'flac' };
  if (startsWith(data, [0x7f, 0x45, 0x4c, 0x46])) {
    return { mime: 'application/x-executable', extension: 'elf' };
  }
  if (startsWith(data, [0x4d, 0x5a])) {
    return { mime: 'application/x-executable', extension: 'exe' };
  }

  const sample = data.subarray(0, Math.min(data.length, 4096));
  if (!sample.includes(0)) {
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(sample);
      return { mime: 'text/plain', extension: 'txt' };
    } catch {
      return null;
    }
  }
  return null;
}
