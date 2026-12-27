/**
 * Gzip compression/decompression helpers for per-tab Google Drive sync payloads.
 * Uses native CompressionStream/DecompressionStream when available and falls back
 * transparently to plain UTF-8 JSON (detected via gzip magic header 0x1F 0x8B).
 */

const GZIP_MAGIC_0 = 0x1f;
const GZIP_MAGIC_1 = 0x8b;

async function readAllBytes(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
        while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            if (value && value.byteLength > 0) {
                chunks.push(value);
                total += value.byteLength;
            }
        }
    } finally {
        reader.releaseLock();
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return merged;
}

export function isGzipBytes(bytes: Uint8Array): boolean {
    return bytes.byteLength >= 2 && bytes[0] === GZIP_MAGIC_0 && bytes[1] === GZIP_MAGIC_1;
}

export async function encodeSyncJsonPayload(value: unknown): Promise<{ bytes: Uint8Array; contentType: string; compressed: boolean }> {
    const jsonBytes = new TextEncoder().encode(JSON.stringify(value));
    if (typeof CompressionStream === 'function') {
        try {
            const cs = new CompressionStream('gzip');
            const writer = cs.writable.getWriter();
            const writePromise = writer.write(jsonBytes).then(() => writer.close());
            const [compressed] = await Promise.all([readAllBytes(cs.readable), writePromise]);
            return { bytes: compressed, contentType: 'application/gzip', compressed: true };
        } catch {
            // Fall back to plain JSON if CompressionStream fails in an older WebView.
        }
    }
    return { bytes: jsonBytes, contentType: 'application/json', compressed: false };
}

export async function decodeSyncJsonPayload<T>(bytes: Uint8Array): Promise<T> {
    let rawBytes = bytes;
    if (isGzipBytes(bytes)) {
        if (typeof DecompressionStream !== 'function') {
            throw new Error('Gzip decompression is not supported in this runtime.');
        }
        const ds = new DecompressionStream('gzip');
        const writer = ds.writable.getWriter();
        const writePromise = writer.write(bytes as unknown as BufferSource).then(() => writer.close());
        const [decompressed] = await Promise.all([readAllBytes(ds.readable), writePromise]);
        rawBytes = decompressed;
    }
    const text = new TextDecoder().decode(rawBytes);
    return JSON.parse(text) as T;
}
