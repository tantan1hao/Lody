// Cache only enough of a failed multipart bootstrap to reuse its complete snapshot.
// The append parts carry no independent stream offset, so they cannot be checkpointed.
const MAX_SNAPSHOT_PREFIX_BYTES = 8 * 1024 * 1024;
const encoder = new TextEncoder();

function findBytes(haystack: Uint8Array, needle: Uint8Array, offset: number): number {
  for (
    let index = haystack.indexOf(needle[0] ?? 0, offset);
    index !== -1;
    index = haystack.indexOf(needle[0] ?? 0, index + 1)
  ) {
    if (needle.every((byte, i) => haystack[index + i] === byte)) return index;
  }
  return -1;
}

export function captureMetaBootstrapCheckpoint(headers: Headers) {
  const snapshotOffset = headers.get('Stream-Snapshot-Offset');
  const contentType = headers.get('Content-Type');
  const boundary =
    /^multipart\/mixed(?:;|$)/i.test(contentType ?? '') &&
    /;\s*boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType ?? '');
  const token = boundary && (boundary[1] ?? boundary[2]);
  if (!snapshotOffset || snapshotOffset === '-1' || !token || !contentType) return;

  const chunks: Uint8Array[] = [];
  let length = 0;
  return {
    add(bytes: Uint8Array) {
      const remaining = MAX_SNAPSHOT_PREFIX_BYTES - length;
      if (remaining <= 0) return;
      const prefix = bytes.subarray(0, remaining);
      chunks.push(prefix);
      length += prefix.byteLength;
    },
    finish() {
      const bytes = new Uint8Array(length);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }

      const first = encoder.encode(`--${token}\r\n`);
      if (!first.every((byte, i) => bytes[i] === byte)) return;
      const headerEnd = findBytes(bytes, encoder.encode('\r\n\r\n'), first.byteLength);
      if (headerEnd < 0) return;
      const bodyStart = headerEnd + 4;
      const delimiter = encoder.encode(`\r\n--${token}`);
      const snapshotEnd = findBytes(bytes, delimiter, bodyStart);
      if (snapshotEnd <= bodyStart) return;
      const afterDelimiter = snapshotEnd + delimiter.byteLength;
      const next = bytes[afterDelimiter];
      const last = bytes[afterDelimiter + 1];
      if (!((next === 13 && last === 10) || (next === 45 && last === 45))) return;

      const closingLine = encoder.encode(`\r\n--${token}--\r\n`);
      const body = new Uint8Array(snapshotEnd + closingLine.byteLength);
      body.set(bytes.subarray(0, snapshotEnd));
      body.set(closingLine, snapshotEnd);
      return {
        bytes: snapshotEnd - bodyStart,
        response: new Response(body, {
          headers: {
            'Content-Type': contentType,
            'Stream-Snapshot-Offset': snapshotOffset,
            'Stream-Next-Offset': snapshotOffset,
            'Stream-Up-To-Date': 'false',
          },
        }),
      };
    },
  };
}
