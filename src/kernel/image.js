/**
 * NOXFS/1 image envelope: a checksummed JSON document wrapping a VFS snapshot.
 *
 *   { magic: 'NOXFS/1', label, createdAt, snapshot, sha256 }
 *
 * sha256 is the lowercase hex digest of the stable (key-sorted, compact) JSON
 * text of `snapshot`, so semantically identical snapshots hash the same no
 * matter how their object keys were inserted or the outer document formatted.
 * Only the snapshot is covered by the digest (per the architecture contract).
 */

import { createHash } from 'node:crypto';
import { VFS, VfsError } from './vfs.js';

export const IMAGE_MAGIC = 'NOXFS/1';
const SHA256_RE = new RegExp('^[0-9a-f]{64}$');

/** Error raised for malformed NOXFS images and checksum mismatches. */
export class ImageError extends VfsError {
  constructor(code, message) {
    super(code, message);
    this.name = 'ImageError';
  }
}

function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * Deterministic compact JSON: object keys are sorted by code unit, array order
 * is preserved, and no whitespace is emitted. This is the exact text covered
 * by an image's sha256.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function stableStringify(value) {
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'string' || type === 'boolean') return JSON.stringify(value);
  if (type === 'number') {
    if (!Number.isFinite(value)) throw new ImageError('EINVAL', 'cannot serialise a non-finite number');
    return JSON.stringify(value);
  }
  if (type === 'object') {
    if (Array.isArray(value)) {
      return '[' + value.map((item) => (item === undefined ? 'null' : stableStringify(item))).join(',') + ']';
    }
    const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort();
    return '{' + keys.map((key) => JSON.stringify(key) + ':' + stableStringify(value[key])).join(',') + '}';
  }
  throw new ImageError('EINVAL', 'cannot serialise a value of type ' + type);
}

/**
 * Build a NOXFS/1 envelope from a VFS (anything with a snapshot() method).
 * Defaults: label 'noctis', createdAt = new Date().toISOString().
 *
 * @param {VFS} vfs
 * @param {{label?: string, createdAt?: string|number|Date}} [options]
 * @returns {{magic: string, label: string, createdAt: string, snapshot: object, sha256: string}}
 */
export function createImage(vfs, options = {}) {
  if (vfs === null || typeof vfs !== 'object' || typeof vfs.snapshot !== 'function') {
    throw new ImageError('EINVAL', 'createImage expects a VFS instance');
  }
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new ImageError('EINVAL', 'createImage options must be an object');
  }
  const label = options.label === undefined ? 'noctis' : options.label;
  if (typeof label !== 'string') throw new ImageError('EINVAL', 'image label must be a string');
  let createdAt = options.createdAt;
  if (createdAt === undefined) {
    createdAt = new Date().toISOString();
  } else if (createdAt instanceof Date) {
    if (Number.isNaN(createdAt.getTime())) throw new ImageError('EINVAL', 'invalid createdAt Date');
    createdAt = createdAt.toISOString();
  } else if (typeof createdAt === 'number') {
    if (!Number.isFinite(createdAt)) throw new ImageError('EINVAL', 'invalid createdAt timestamp');
    try {
      createdAt = new Date(createdAt).toISOString();
    } catch {
      throw new ImageError('EINVAL', 'invalid createdAt timestamp');
    }
  } else if (typeof createdAt !== 'string' || createdAt.length === 0) {
    throw new ImageError('EINVAL', 'createdAt must be an ISO timestamp string');
  }
  const snapshot = vfs.snapshot();
  const sha256 = sha256Hex(stableStringify(snapshot));
  return { magic: IMAGE_MAGIC, label, createdAt, snapshot, sha256 };
}

/**
 * Serialise an image for on-disk storage. This is a pure formatter: it does
 * NOT recompute sha256, so intentionally tampered fixtures can be represented
 * and then rejected by parseImage/verifyImage. Output is pretty JSON with a
 * trailing newline; envelope fields are emitted in contract order.
 *
 * @param {object} image
 * @returns {string}
 */
export function serializeImage(image) {
  if (image === null || typeof image !== 'object' || Array.isArray(image)) {
    throw new ImageError('EINVAL', 'serializeImage expects an image object');
  }
  const envelope = {
    magic: image.magic,
    label: image.label,
    createdAt: image.createdAt,
    snapshot: image.snapshot,
    sha256: image.sha256,
  };
  return JSON.stringify(envelope, null, 2) + '\n';
}

/**
 * Parse and fully validate a NOXFS/1 document: JSON syntax, envelope shape,
 * snapshot sha256 integrity, and VFS snapshot structure. Returns a fresh
 * envelope object. Throws ImageError (an instanceof VfsError) with a readable
 * message: code EINTEGRITY for sha256 mismatches and EINVAL for bad input.
 *
 * @param {string|Buffer} text
 * @returns {{magic: string, label: string, createdAt: string, snapshot: object, sha256: string}}
 */
export function parseImage(text) {
  let source = text;
  if (Buffer.isBuffer(source)) source = source.toString('utf8');
  if (typeof source !== 'string') throw new ImageError('EINVAL', 'image text must be a string');
  if (source.charCodeAt(0) === 0xfeff) source = source.slice(1);
  let raw;
  try {
    raw = JSON.parse(source);
  } catch (error) {
    throw new ImageError('EINVAL', 'invalid NOXFS image: not valid JSON (' + error.message + ')');
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ImageError('EINVAL', 'invalid NOXFS image: top-level JSON value must be an object');
  }
  if (raw.magic !== IMAGE_MAGIC) {
    throw new ImageError('EINVAL', 'invalid NOXFS image: unsupported magic ' + JSON.stringify(raw.magic) + ' (expected ' + JSON.stringify(IMAGE_MAGIC) + ')');
  }
  if (typeof raw.label !== 'string') throw new ImageError('EINVAL', 'invalid NOXFS image: label must be a string');
  if (typeof raw.createdAt !== 'string' || raw.createdAt.length === 0) {
    throw new ImageError('EINVAL', 'invalid NOXFS image: createdAt must be a non-empty string');
  }
  if (raw.snapshot === null || typeof raw.snapshot !== 'object' || Array.isArray(raw.snapshot)) {
    throw new ImageError('EINVAL', 'invalid NOXFS image: snapshot must be an object');
  }
  if (typeof raw.sha256 !== 'string' || !SHA256_RE.test(raw.sha256)) {
    throw new ImageError('EINVAL', 'invalid NOXFS image: sha256 must be 64 lowercase hex characters');
  }
  let computed;
  try {
    computed = sha256Hex(stableStringify(raw.snapshot));
  } catch (error) {
    throw new ImageError('EINVAL', 'invalid NOXFS image: snapshot cannot be hashed (' + error.message + ')');
  }
  if (computed !== raw.sha256) {
    throw new ImageError('EINTEGRITY', 'NOXFS image integrity check failed: sha256 mismatch for snapshot (stored ' + raw.sha256 + ', computed ' + computed + ')');
  }
  try {
    VFS.fromSnapshot(raw.snapshot);
  } catch (error) {
    if (error instanceof VfsError) {
      throw new ImageError('EINVAL', 'invalid NOXFS image: snapshot rejected (' + error.message + ')');
    }
    throw error;
  }
  return { magic: IMAGE_MAGIC, label: raw.label, createdAt: raw.createdAt, snapshot: raw.snapshot, sha256: raw.sha256 };
}

/**
 * Verify an image and report its metadata. Throws the same readable errors as
 * parseImage on malformed or tampered input; on success returns a report whose
 * `image` property is the validated envelope.
 *
 * @param {string|Buffer} text
 * @returns {{ok: true, magic: string, label: string, createdAt: string, snapshot: object, sha256: string, image: object}}
 */
export function verifyImage(text) {
  const image = parseImage(text);
  return { ok: true, ...image, image };
}

/**
 * Parse, verify, and rebuild a live VFS from a NOXFS/1 document.
 *
 * @param {string|Buffer} text
 * @returns {VFS}
 */
export function imageToVfs(text) {
  const image = parseImage(text);
  return VFS.fromSnapshot(image.snapshot);
}
