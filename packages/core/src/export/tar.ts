// Minimal USTAR tar writer for the tenant export. The Workers runtime has no
// tar library and the format is small enough to hand-roll: one 512-byte header
// per file, content padded to a 512-byte multiple, and two all-zero blocks as
// the end-of-archive marker.
//
// Adapted from QueryJudge `packages/core/src/export/tar.ts`, which is licensed
// AGPL-3.0. This file is distributed under the same license as the rest of
// TrafficLab (AGPL-3.0); see the repository LICENSE file.

const BLOCK_SIZE = 512;

function writeAscii(target: Uint8Array, offset: number, value: string): void {
  for (let i = 0; i < value.length; i++) {
    target[offset + i] = value.charCodeAt(i);
  }
}

/** Octal header field: zero-padded digits with the trailing byte left as the
 * NUL terminator (`length` includes it). */
function writeOctal(
  target: Uint8Array,
  offset: number,
  value: number,
  length: number,
): void {
  writeAscii(target, offset, value.toString(8).padStart(length - 1, "0"));
}

function header(name: string, size: number, mtime: number): Uint8Array {
  if (name.length > 100) {
    throw new Error(`tar entry name too long: ${name}`);
  }
  const h = new Uint8Array(BLOCK_SIZE);
  writeAscii(h, 0, name); // name[100]
  writeAscii(h, 100, "0000644\0"); // mode[8]
  writeAscii(h, 108, "0000000\0"); // uid[8]
  writeAscii(h, 116, "0000000\0"); // gid[8]
  writeOctal(h, 124, size, 12); // size[12]
  writeOctal(h, 136, mtime, 12); // mtime[12]
  // chksum[8]: the field counts as eight spaces while summing the header.
  h.fill(0x20, 148, 156);
  h[156] = 0x30; // typeflag '0' (regular file)
  writeAscii(h, 257, "ustar\0"); // magic[6]
  writeAscii(h, 263, "00"); // version[2]
  let sum = 0;
  for (const byte of h) sum += byte;
  // Checksum stored as six octal digits, NUL, space.
  writeAscii(h, 148, sum.toString(8).padStart(6, "0"));
  h[154] = 0;
  h[155] = 0x20;
  return h;
}

/** Packs in-memory text files into a USTAR archive. Entry sizes are measured
 * in BYTES (utf-8), so multibyte content stays aligned. */
export function buildTar(
  files: Array<{ name: string; content: string }>,
): Uint8Array<ArrayBuffer> {
  const encoder = new TextEncoder();
  const mtime = Math.floor(Date.now() / 1000);
  const parts: Uint8Array[] = [];
  let total = 0;
  for (const file of files) {
    const data = encoder.encode(file.content);
    parts.push(header(file.name, data.length, mtime), data);
    total += BLOCK_SIZE + data.length;
    const padding = (BLOCK_SIZE - (data.length % BLOCK_SIZE)) % BLOCK_SIZE;
    if (padding > 0) {
      parts.push(new Uint8Array(padding));
      total += padding;
    }
  }
  parts.push(new Uint8Array(BLOCK_SIZE * 2));
  total += BLOCK_SIZE * 2;

  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}
