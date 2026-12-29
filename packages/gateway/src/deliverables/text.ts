export function utf16Bom(bytes: Buffer) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return 'utf-16le';
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return 'utf-16be';
  return null;
}

export function isBinaryBuffer(bytes: Buffer): boolean {
  const sample = bytes.subarray(0, 8192);
  if (!utf16Bom(sample)) return sample.includes(0);
  // Only aligned NUL code units count in a BOM-marked UTF-16 file.
  for (let i = 2; i + 1 < sample.length; i += 2) {
    if (sample[i] === 0 && sample[i + 1] === 0) return true;
  }
  return false;
}

const utf8 = new TextDecoder('utf-8', { fatal: true });

export function decodeFileText(bytes: Buffer, limit = bytes.length) {
  const stream = limit < bytes.length;
  const input = stream ? bytes.subarray(0, limit) : bytes;
  const bom = utf16Bom(bytes);
  if (bom) return { text: new TextDecoder(bom).decode(input, { stream }), charset: bom };

  try {
    // A title sample can end mid-character. Never reuse its pending decoder state.
    const text = stream ? new TextDecoder('utf-8', { fatal: true }).decode(input, { stream }) : utf8.decode(input);
    return { text, charset: 'utf-8' };
  } catch {
    // GB18030 includes GBK. A UTF-8 BOM takes precedence even in damaged text.
    if (!(bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf)) {
      try {
        const text = new TextDecoder('gb18030', { fatal: true }).decode(input, { stream });
        return { text, charset: 'gb18030' };
      } catch { /* Malformed input or a runtime without this ICU codec. */ }
    }
    return { text: new TextDecoder().decode(input, { stream }), charset: null };
  }
}
