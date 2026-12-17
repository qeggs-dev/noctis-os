/**
 * NOCTIS virtual filesystem: a synchronous, in-memory, POSIX-flavoured tree.
 *
 * Paths are normalised to absolute POSIX paths rooted at "/". A ".." segment
 * that would climb above the root is rejected with EINVAL instead of being
 * clamped, and relative paths are resolved against the root. The VFS never
 * touches the host filesystem: it is a plain JavaScript object tree.
 */

const DEFAULT_FILE_MODE = 0o644;
const DEFAULT_DIR_MODE = 0o755;
const MAX_MODE = 0o7777;
const NUL = String.fromCharCode(0);
const BASE64_RE = new RegExp('^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$');

/** Error raised by VFS operations. Every instance carries a string `code`. */
export class VfsError extends Error {
  /**
   * @param {string} code ENOENT | EEXIST | ENOTDIR | EISDIR | ENOTEMPTY | EINVAL
   * @param {string} [message] human-readable detail (the code is prefixed automatically)
   * @param {string} [path] the offending (normalised) path, when there is one
   */
  constructor(code, message = '', path) {
    super(message ? code + ': ' + message : String(code));
    this.name = 'VfsError';
    this.code = String(code);
    if (path !== undefined) this.path = path;
  }
}

/**
 * Normalise a path to an absolute, slash-only path with no '.', '..' or empty
 * segments. Relative paths are anchored at the VFS root. Any '..' that would
 * escape the root throws EINVAL (never silently clamps to '/').
 *
 * @param {string} input
 * @returns {string}
 */
export function normalizePath(input) {
  if (typeof input !== 'string') {
    throw new VfsError('EINVAL', 'path must be a string');
  }
  if (input.length === 0) {
    throw new VfsError('EINVAL', 'path must not be empty');
  }
  if (input.includes(NUL)) {
    throw new VfsError('EINVAL', 'path must not contain a NUL byte');
  }
  const parts = input.split('/');
  const out = [];
  for (const part of parts) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (out.length === 0) {
        throw new VfsError('EINVAL', 'path escapes the VFS root: ' + input, input);
      }
      out.pop();
      continue;
    }
    out.push(part);
  }
  return '/' + out.join('/');
}

/**
 * Join path fragments and normalise the result. Any fragment that starts with
 * '/' resets the accumulated path (so joinPath('/home/guest', '/etc/motd') is
 * '/etc/motd'). The result is always an absolute path; empty fragments are
 * ignored and joinPath() alone yields '/'.
 *
 * @param {string} [base]
 * @param {...string} parts
 * @returns {string}
 */
export function joinPath(base, ...parts) {
  const all = [base, ...parts];
  let out = '';
  for (const part of all) {
    if (part === undefined || part === null || part === '') continue;
    if (typeof part !== 'string') {
      throw new VfsError('EINVAL', 'path fragment must be a string');
    }
    if (part.includes(NUL)) {
      throw new VfsError('EINVAL', 'path must not contain a NUL byte');
    }
    if (part.startsWith('/')) out = part;
    else out = out === '' ? part : out + '/' + part;
  }
  if (out === '') return '/';
  return normalizePath(out);
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function checkMode(mode) {
  if (mode === undefined) return undefined;
  if (!Number.isInteger(mode) || mode < 0 || mode > MAX_MODE) {
    throw new VfsError('EINVAL', 'mode must be an integer between 0 and ' + MAX_MODE);
  }
  return mode;
}

function optionsOf(options) {
  if (options === undefined || options === null) return {};
  if (typeof options !== 'object' || Array.isArray(options)) {
    throw new VfsError('EINVAL', 'options must be an object');
  }
  return options;
}

function compareNames(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function basename(path) {
  if (path === '/') return '/';
  return path.slice(path.lastIndexOf('/') + 1);
}

function isFileValue() { return this.type === 'file'; }
function isDirectoryValue() { return this.type === 'dir'; }

/** Plain JSON-friendly stat fields plus non-enumerable isFile()/isDirectory() helpers. */
function makeStat(name, node) {
  const info = {
    name,
    type: node.type,
    size: node.type === 'file' ? node.data.length : 0,
    modified: node.modified,
    mode: node.mode,
  };
  Object.defineProperties(info, {
    isFile: { value: isFileValue, enumerable: false },
    isDirectory: { value: isDirectoryValue, enumerable: false },
  });
  return info;
}

function dataToBuffer(data, encoding) {
  if (typeof data === 'string') return Buffer.from(data, encoding);
  if (Buffer.isBuffer(data)) return Buffer.from(data);
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
  }
  if (data instanceof ArrayBuffer) return Buffer.from(new Uint8Array(data));
  throw new VfsError('EINVAL', 'data must be a string, Buffer, Uint8Array, or ArrayBuffer');
}

/** True when `path` equals `ancestor` or lies somewhere below it. */
function isInside(path, ancestor) {
  if (path === ancestor) return true;
  if (ancestor === '/') return path !== '/';
  return path.startsWith(ancestor + '/');
}

/**
 * Synchronous in-memory VFS. All paths are passed through normalizePath first.
 * Mutating methods return handy values (paths / stat / booleans) and the
 * instance never exposes its internal node objects.
 */
export class VFS {
  constructor(options = {}) {
    if (options === null || typeof options !== 'object' || Array.isArray(options)) {
      throw new VfsError('EINVAL', 'VFS options must be an object');
    }
    const now = options.now === undefined ? Date.now : options.now;
    if (typeof now !== 'function') throw new VfsError('EINVAL', 'options.now must be a function');
    this.now = now;
    this.root = { type: 'dir', mode: DEFAULT_DIR_MODE, modified: this.now(), children: new Map() };
  }

  _nodeAt(normalized) {
    let node = this.root;
    if (normalized === '/') return node;
    const parts = normalized.slice(1).split('/');
    for (const part of parts) {
      if (node.type !== 'dir') throw new VfsError('ENOTDIR', 'not a directory', normalized);
      node = node.children.get(part);
      if (node === undefined) throw new VfsError('ENOENT', 'no such file or directory', normalized);
    }
    return node;
  }

  _parentOf(normalized) {
    if (normalized === '/') throw new VfsError('EINVAL', 'the root directory has no parent', normalized);
    const slash = normalized.lastIndexOf('/');
    const parentPath = slash === 0 ? '/' : normalized.slice(0, slash);
    const name = normalized.slice(slash + 1);
    let parent;
    try {
      parent = this._nodeAt(parentPath);
    } catch (error) {
      if (error instanceof VfsError && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
        throw new VfsError(error.code, error.code === 'ENOENT' ? 'no such file or directory' : 'not a directory', normalized);
      }
      throw error;
    }
    if (parent.type !== 'dir') throw new VfsError('ENOTDIR', 'not a directory', normalized);
    return { parent, parentPath, name };
  }

  /** @returns {{name:string,type:'file'|'dir',size:number,modified:number,mode:number}} */
  stat(path) {
    const p = normalizePath(path);
    return makeStat(basename(p), this._nodeAt(p));
  }

  /** Never throws for missing or invalid paths. */
  exists(path) {
    try {
      this._nodeAt(normalizePath(path));
      return true;
    } catch (error) {
      if (error instanceof VfsError) return false;
      throw error;
    }
  }

  /** Never throws for missing or invalid paths. */
  isDir(path) {
    try {
      return this._nodeAt(normalizePath(path)).type === 'dir';
    } catch (error) {
      if (error instanceof VfsError) return false;
      throw error;
    }
  }

  /** Never throws for missing or invalid paths. */
  isFile(path) {
    try {
      return this._nodeAt(normalizePath(path)).type === 'file';
    } catch (error) {
      if (error instanceof VfsError) return false;
      throw error;
    }
  }

  /** Read a file as a fresh Buffer copy. Reading a directory throws EISDIR. */
  readBuffer(path) {
    const p = normalizePath(path);
    const node = this._nodeAt(p);
    if (node.type === 'dir') throw new VfsError('EISDIR', 'illegal operation on a directory', p);
    return Buffer.from(node.data);
  }

  /** readFile(path) -> Buffer, readFile(path, 'utf8') -> string. */
  readFile(path, encoding) {
    const data = this.readBuffer(path);
    if (encoding === undefined || encoding === null || encoding === 'buffer') return data;
    if (typeof encoding !== 'string') throw new VfsError('EINVAL', 'encoding must be a string');
    const normalizedEncoding = encoding.toLowerCase();
    if (!Buffer.isEncoding(normalizedEncoding)) {
      throw new VfsError('EINVAL', 'unsupported encoding: ' + encoding);
    }
    return data.toString(normalizedEncoding);
  }

  /**
   * Create or replace a file. `append` adds to an existing file. A missing
   * parent directory is ENOENT; writing onto a directory is EISDIR. The mode
   * argument is only changed when provided (default 0o644 for new files).
   */
  writeFile(path, data, options = {}) {
    const p = normalizePath(path);
    const opts = optionsOf(options);
    const append = Boolean(opts.append);
    const mode = checkMode(opts.mode);
    const encoding = opts.encoding === undefined ? 'utf8' : opts.encoding;
    if (typeof encoding !== 'string' || !Buffer.isEncoding(encoding)) {
      throw new VfsError('EINVAL', 'unsupported encoding: ' + String(encoding));
    }
    const payload = dataToBuffer(data, encoding);
    if (p === '/') throw new VfsError('EISDIR', 'illegal operation on a directory', p);
    const { parent, name } = this._parentOf(p);
    const existing = parent.children.get(name);
    const now = this.now();
    if (existing !== undefined) {
      if (existing.type === 'dir') throw new VfsError('EISDIR', 'illegal operation on a directory', p);
      existing.data = append ? Buffer.concat([existing.data, payload]) : payload;
      if (mode !== undefined) existing.mode = mode;
      existing.modified = now;
    } else {
      parent.children.set(name, { type: 'file', mode: mode === undefined ? DEFAULT_FILE_MODE : mode, modified: now, data: payload });
      parent.modified = now;
    }
    return p;
  }

  /** Like writeFile but appends (and creates the file when missing). */
  appendFile(path, data, options = {}) {
    const opts = optionsOf(options);
    return this.writeFile(path, data, Object.assign({}, opts, { append: true }));
  }

  /**
   * Make a directory. Without recursive:true the parent must exist and the
   * target must not exist (EEXIST). With recursive:true missing parents are
   * created and an existing directory is accepted; a file in the way is EEXIST
   * at the final component and ENOTDIR for an intermediate component.
   */
  mkdir(path, options = {}) {
    const opts = optionsOf(options);
    const recursive = Boolean(opts.recursive);
    const mode = checkMode(opts.mode);
    const p = normalizePath(path);
    if (p === '/') {
      if (recursive) return p;
      throw new VfsError('EEXIST', 'file already exists', p);
    }
    if (!recursive) {
      const { parent, name } = this._parentOf(p);
      if (parent.children.has(name)) throw new VfsError('EEXIST', 'file already exists', p);
      const now = this.now();
      parent.children.set(name, { type: 'dir', mode: mode === undefined ? DEFAULT_DIR_MODE : mode, modified: now, children: new Map() });
      parent.modified = now;
      return p;
    }
    const parts = p.slice(1).split('/');
    let cursor = this.root;
    let index = 0;
    while (index < parts.length) {
      const next = cursor.children.get(parts[index]);
      if (next === undefined) break;
      if (next.type !== 'dir') {
        if (index === parts.length - 1) throw new VfsError('EEXIST', 'file already exists', p);
        throw new VfsError('ENOTDIR', 'not a directory', p);
      }
      cursor = next;
      index += 1;
    }
    if (index === parts.length) return p;
    const now = this.now();
    for (; index < parts.length; index += 1) {
      const child = { type: 'dir', mode: mode === undefined ? DEFAULT_DIR_MODE : mode, modified: now, children: new Map() };
      cursor.children.set(parts[index], child);
      cursor.modified = now;
      cursor = child;
    }
    return p;
  }

  /** Names of a directory's immediate children, sorted by name. */
  readdir(path) {
    const p = normalizePath(path);
    const node = this._nodeAt(p);
    if (node.type !== 'dir') throw new VfsError('ENOTDIR', 'not a directory', p);
    return Array.from(node.children.keys()).sort(compareNames);
  }

  /** Sorted detailed listing: [{name,type,size,modified,mode}]. */
  entries(path) {
    const p = normalizePath(path);
    const node = this._nodeAt(p);
    if (node.type !== 'dir') throw new VfsError('ENOTDIR', 'not a directory', p);
    const out = [];
    for (const [name, child] of node.children) {
      out.push(makeStat(name, child));
    }
    out.sort((a, b) => compareNames(a.name, b.name));
    return out;
  }

  /**
   * Remove a file, an empty directory, or (recursive:true) a whole subtree.
   * Missing paths are ENOENT unless force:true (then they return false). The
   * root can never be removed (EINVAL).
   */
  rm(path, options = {}) {
    const opts = optionsOf(options);
    const recursive = Boolean(opts.recursive);
    const force = Boolean(opts.force);
    const p = normalizePath(path);
    if (p === '/') throw new VfsError('EINVAL', 'cannot remove the VFS root', p);
    let info;
    try {
      info = this._parentOf(p);
    } catch (error) {
      if (force && error instanceof VfsError && error.code === 'ENOENT') return false;
      throw error;
    }
    const { parent, name } = info;
    const node = parent.children.get(name);
    if (node === undefined) {
      if (force) return false;
      throw new VfsError('ENOENT', 'no such file or directory', p);
    }
    if (node.type === 'dir' && !recursive && node.children.size > 0) {
      throw new VfsError('ENOTEMPTY', 'directory not empty', p);
    }
    parent.children.delete(name);
    parent.modified = this.now();
    return true;
  }

  /**
   * Copy a file or directory. Destinations use exact-path semantics (no
   * basename magic). A directory requires recursive:true; existing files are
   * replaced when overwrite:true and rejected with EEXIST otherwise. Copying a
   * directory into itself, a descendant, or over its own ancestor is EINVAL.
   * Merging into an existing directory pre-validates all type conflicts before
   * touching anything, so a failed copy leaves the destination intact.
   */
  copy(src, dst, options = {}) {
    const opts = optionsOf(options);
    const recursive = Boolean(opts.recursive);
    const overwrite = opts.overwrite === undefined ? true : Boolean(opts.overwrite);
    const from = normalizePath(src);
    const to = normalizePath(dst);
    const source = this._nodeAt(from);
    if (from === to) throw new VfsError('EINVAL', 'source and destination are the same path', to);
    if (source.type === 'dir') {
      if (!recursive) throw new VfsError('EISDIR', 'cannot copy a directory without recursive: true', from);
      if (isInside(to, from)) throw new VfsError('EINVAL', 'cannot copy a directory into itself or a descendant', to);
      if (isInside(from, to)) throw new VfsError('EINVAL', 'cannot copy a directory over its own ancestor', to);
    }
    let dest = null;
    try {
      dest = this._nodeAt(to);
    } catch (error) {
      if (!(error instanceof VfsError && error.code === 'ENOENT')) throw error;
    }
    if (dest !== null) {
      if (source.type === 'file' && dest.type === 'dir') throw new VfsError('EISDIR', 'cannot overwrite a directory with a file', to);
      if (source.type === 'dir' && dest.type === 'file') throw new VfsError('ENOTDIR', 'cannot overwrite a file with a directory', to);
      if (!overwrite) throw new VfsError('EEXIST', 'destination already exists', to);
    }
    if (source.type === 'file') {
      if (dest !== null) {
        dest.data = Buffer.from(source.data);
        dest.mode = source.mode;
        dest.modified = this.now();
        return to;
      }
      const { parent, name } = this._parentOf(to);
      const now = this.now();
      parent.children.set(name, { type: 'file', mode: source.mode, modified: now, data: Buffer.from(source.data) });
      parent.modified = now;
      return to;
    }
    if (dest === null) {
      const { parent, name } = this._parentOf(to);
      const now = this.now();
      parent.children.set(name, this._cloneForCopy(source, now));
      parent.modified = now;
      return to;
    }
    this._assertMergeable(source, dest, to);
    const now = this.now();
    this._mergeInto(source, dest, now);
    dest.modified = now;
    return to;
  }

  _cloneForCopy(node, now) {
    if (node.type === 'file') {
      return { type: 'file', mode: node.mode, modified: now, data: Buffer.from(node.data) };
    }
    const children = new Map();
    for (const [name, child] of node.children) children.set(name, this._cloneForCopy(child, now));
    return { type: 'dir', mode: node.mode, modified: now, children };
  }

  _assertMergeable(source, dest, destPath) {
    for (const [name, child] of source.children) {
      const target = dest.children.get(name);
      if (target === undefined) continue;
      const targetPath = destPath === '/' ? '/' + name : destPath + '/' + name;
      if (child.type === 'file' && target.type === 'dir') {
        throw new VfsError('EISDIR', 'cannot overwrite a directory with a file', targetPath);
      }
      if (child.type === 'dir' && target.type === 'file') {
        throw new VfsError('ENOTDIR', 'cannot overwrite a file with a directory', targetPath);
      }
      if (child.type === 'dir') this._assertMergeable(child, target, targetPath);
    }
  }

  _mergeInto(source, dest, now) {
    for (const [name, child] of source.children) {
      const target = dest.children.get(name);
      if (child.type === 'file') {
        if (target !== undefined) {
          target.data = Buffer.from(child.data);
          target.mode = child.mode;
          target.modified = now;
        } else {
          dest.children.set(name, { type: 'file', mode: child.mode, modified: now, data: Buffer.from(child.data) });
        }
      } else if (target !== undefined) {
        this._mergeInto(child, target, now);
        target.modified = now;
      } else {
        dest.children.set(name, this._cloneForCopy(child, now));
      }
    }
  }

  /**
   * Rename within the VFS. Existing files are replaced; an existing directory
   * is replaced only when it is empty (otherwise ENOTEMPTY). Moving a
   * directory into itself or a descendant is EINVAL; the root is immutable.
   */
  rename(oldPath, newPath) {
    const from = normalizePath(oldPath);
    const to = normalizePath(newPath);
    if (from === to) {
      this._nodeAt(from);
      return from;
    }
    if (from === '/' || to === '/') throw new VfsError('EINVAL', 'cannot rename the VFS root', from === '/' ? from : to);
    const source = this._nodeAt(from);
    if (source.type === 'dir' && isInside(to, from)) {
      throw new VfsError('EINVAL', 'cannot move a directory into itself or a descendant', to);
    }
    const fromInfo = this._parentOf(from);
    const toInfo = this._parentOf(to);
    const existing = toInfo.parent.children.get(toInfo.name);
    if (existing !== undefined) {
      if (existing === source) return to;
      if (existing.type === 'dir' && source.type !== 'dir') throw new VfsError('EISDIR', 'cannot replace a directory with a file', to);
      if (existing.type !== 'dir' && source.type === 'dir') throw new VfsError('ENOTDIR', 'cannot replace a file with a directory', to);
      if (existing.type === 'dir' && existing.children.size > 0) throw new VfsError('ENOTEMPTY', 'directory not empty', to);
    }
    fromInfo.parent.children.delete(fromInfo.name);
    toInfo.parent.children.set(toInfo.name, source);
    const now = this.now();
    fromInfo.parent.modified = now;
    toInfo.parent.modified = now;
    return to;
  }

  /**
   * Update a file/directory timestamp, or create an empty file when missing.
   * Missing parents are ENOENT. Returns the resulting stat object.
   */
  touch(path) {
    const p = normalizePath(path);
    let node = null;
    try {
      node = this._nodeAt(p);
    } catch (error) {
      if (!(error instanceof VfsError) || error.code !== 'ENOENT') throw error;
    }
    const now = this.now();
    if (node !== null) {
      node.modified = now;
      return this.stat(p);
    }
    const { parent, name } = this._parentOf(p);
    parent.children.set(name, { type: 'file', mode: DEFAULT_FILE_MODE, modified: now, data: Buffer.alloc(0) });
    parent.modified = now;
    return this.stat(p);
  }

  /** Aggregate usage: {files, dirs, bytes}; dirs includes the root. */
  usage() {
    let files = 0;
    let dirs = 0;
    let bytes = 0;
    const stack = [this.root];
    while (stack.length > 0) {
      const node = stack.pop();
      if (node.type === 'file') {
        files += 1;
        bytes += node.data.length;
      } else {
        dirs += 1;
        for (const child of node.children.values()) stack.push(child);
      }
    }
    return { files, dirs, bytes };
  }

  /**
   * JSON-serialisable deep snapshot: {version:1, root:{type:'dir',...}}. File
   * data is base64; modes and modified timestamps are preserved; empty
   * directories are ordinary nodes with an empty children object.
   */
  snapshot() {
    const toJson = (node) => {
      if (node.type === 'file') {
        return { type: 'file', mode: node.mode, modified: node.modified, data: node.data.toString('base64') };
      }
      const names = Array.from(node.children.keys()).sort(compareNames);
      const pairs = names.map((name) => [name, toJson(node.children.get(name))]);
      return { type: 'dir', mode: node.mode, modified: node.modified, children: Object.fromEntries(pairs) };
    };
    return { version: 1, root: toJson(this.root) };
  }

  /**
   * Rebuild a VFS from snapshot() output (object or JSON string). The input is
   * validated strictly and never mutated; malformed snapshots throw EINVAL.
   *
   * @param {object|string} snapshot
   * @param {{now?: Function}} [options]
   * @returns {VFS}
   */
  static fromSnapshot(snapshot, options = {}) {
    let source = snapshot;
    if (typeof source === 'string') {
      try {
        source = JSON.parse(source);
      } catch (error) {
        throw new VfsError('EINVAL', 'invalid VFS snapshot JSON: ' + error.message);
      }
    }
    if (!isPlainObject(source)) throw new VfsError('EINVAL', 'invalid VFS snapshot: expected an object');
    if (source.version !== undefined && source.version !== 1) {
      throw new VfsError('EINVAL', 'unsupported VFS snapshot version: ' + String(source.version));
    }
    if (!isPlainObject(source.root)) throw new VfsError('EINVAL', 'invalid VFS snapshot: missing root directory');
    const seen = new Set();
    const root = snapshotNodeToNode(source.root, '/', seen);
    if (root.type !== 'dir') throw new VfsError('EINVAL', 'invalid VFS snapshot: root must be a directory');
    const vfs = new VFS(options);
    vfs.root = root;
    return vfs;
  }
}

function snapshotNodeToNode(raw, label, seen) {
  if (!isPlainObject(raw)) throw new VfsError('EINVAL', 'invalid snapshot node at ' + label);
  if (seen.has(raw)) throw new VfsError('EINVAL', 'invalid snapshot: cycle detected at ' + label);
  seen.add(raw);
  const type = raw.type;
  if (type !== 'file' && type !== 'dir') {
    throw new VfsError('EINVAL', 'invalid snapshot node type at ' + label + ': ' + String(type));
  }
  const mode = raw.mode === undefined ? (type === 'dir' ? DEFAULT_DIR_MODE : DEFAULT_FILE_MODE) : raw.mode;
  if (!Number.isInteger(mode) || mode < 0 || mode > MAX_MODE) {
    throw new VfsError('EINVAL', 'invalid mode at ' + label);
  }
  const modified = raw.modified === undefined ? 0 : raw.modified;
  if (typeof modified !== 'number' || !Number.isFinite(modified)) {
    throw new VfsError('EINVAL', 'invalid modified timestamp at ' + label);
  }
  if (type === 'file') {
    if (typeof raw.data !== 'string' || !BASE64_RE.test(raw.data)) {
      throw new VfsError('EINVAL', 'invalid base64 file data at ' + label);
    }
    return { type: 'file', mode, modified, data: Buffer.from(raw.data, 'base64') };
  }
  const rawChildren = raw.children === undefined ? {} : raw.children;
  if (!isPlainObject(rawChildren)) throw new VfsError('EINVAL', 'invalid children object at ' + label);
  const children = new Map();
  for (const name of Object.keys(rawChildren)) {
    if (name.length === 0 || name === '.' || name === '..' || name.includes('/') || name.includes(NUL)) {
      throw new VfsError('EINVAL', 'invalid entry name at ' + label + ': ' + JSON.stringify(name));
    }
    const childLabel = label === '/' ? '/' + name : label + '/' + name;
    children.set(name, snapshotNodeToNode(rawChildren[name], childLabel, seen));
  }
  return { type: 'dir', mode, modified, children };
}
