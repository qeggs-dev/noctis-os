/**
 * Response body decoding helpers. Isolated from sockets so the byte-limit and
 * content-encoding behaviour can be unit tested directly.
 */
import { brotliDecompress, gunzip, inflate, inflateRaw } from "node:zlib";
import { constants as bufferConstants } from "node:buffer";

/** Thrown when a response body exceeds the caller supplied maxBytes. */
export class BodyTooLargeError extends Error {
  constructor(maxBytes) {
    super(`response body exceeds maxBytes (${maxBytes})`);
    this.name = "BodyTooLargeError";
    this.code = "ERR_BODY_TOO_LARGE";
    this.maxBytes = maxBytes;
  }
}

function isTooLargeZlibError(err) {
  if (!err) return false;
  if (err.code === "ERR_BUFFER_TOO_LARGE") return true;
  return /larger than|maxOutputLength|output length|buffer size/i.test(String(err.message || ""));
}

function zlibDecode(fn, input, maxBytes) {
  return new Promise((resolve, reject) => {
    const limit = Math.min(maxBytes, bufferConstants.MAX_LENGTH);
    let options;
    if (Number.isSafeInteger(limit) && limit >= 0) options = { maxOutputLength: limit };
    const callback = (err, output) => {
      if (err) {
        if (isTooLargeZlibError(err)) reject(new BodyTooLargeError(maxBytes));
        else reject(err);
        return;
      }
      if (output.length > maxBytes) reject(new BodyTooLargeError(maxBytes));
      else resolve(output);
    };
    try {
      if (options) fn(input, options, callback);
      else fn(input, callback);
    } catch (err) {
      if (isTooLargeZlibError(err)) reject(new BodyTooLargeError(maxBytes));
      else reject(err);
    }
  });
}

async function decodeDeflate(raw, maxBytes) {
  try {
    return await zlibDecode(inflate, raw, maxBytes);
  } catch (err) {
    if (err instanceof BodyTooLargeError) throw err;
    // A few servers send RFC 1951 raw deflate instead of zlib-wrapped deflate.
    try {
      return await zlibDecode(inflateRaw, raw, maxBytes);
    } catch (rawErr) {
      if (rawErr instanceof BodyTooLargeError) throw rawErr;
      throw err;
    }
  }
}

/**
 * Decode a buffered HTTP body according to its Content-Encoding value.
 * Encodings are removed in reverse order. Both the compressed input and each
 * decoded layer are limited to maxBytes.
 */
export async function decodeContent(raw, contentEncoding, maxBytes) {
  let body = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
  if (body.length > maxBytes) throw new BodyTooLargeError(maxBytes);
  const tokens = String(contentEncoding || "")
    .split(",")
    .map((token) => token.trim().toLowerCase())
    .filter((token) => token && token !== "identity");
  for (let i = tokens.length - 1; i >= 0; i -= 1) {
    const encoding = tokens[i];
    if (encoding === "gzip" || encoding === "x-gzip") {
      body = await zlibDecode(gunzip, body, maxBytes);
    } else if (encoding === "deflate") {
      body = await decodeDeflate(body, maxBytes);
    } else if (encoding === "br") {
      body = await zlibDecode(brotliDecompress, body, maxBytes);
    } else {
      const err = new Error(`unsupported content-encoding: ${encoding}`);
      err.code = "ERR_UNSUPPORTED_CONTENT_ENCODING";
      throw err;
    }
    if (body.length > maxBytes) throw new BodyTooLargeError(maxBytes);
  }
  return body;
}

/** Byte length of a res.write/res.end chunk with optional string encoding. */
export function chunkByteLength(chunk, encoding) {
  if (chunk == null) return 0;
  if (typeof chunk === "string") return Buffer.byteLength(chunk, typeof encoding === "string" ? encoding : "utf8");
  if (Buffer.isBuffer(chunk)) return chunk.length;
  if (ArrayBuffer.isView(chunk)) return chunk.byteLength;
  if (chunk instanceof ArrayBuffer) return chunk.byteLength;
  return 0;
}

/** Convert a supported body value to a Buffer without mutating the caller value. */
export function bodyToBuffer(body) {
  if (body == null) return Buffer.alloc(0);
  if (Buffer.isBuffer(body)) return body;
  if (typeof body === "string") return Buffer.from(body, "utf8");
  if (body instanceof Uint8Array) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  throw new TypeError("body must be a string or Buffer");
}

