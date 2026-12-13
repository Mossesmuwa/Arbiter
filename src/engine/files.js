import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { assertInsideRoots, canonicalPath, expandPath, PathGuardError } from '../util/paths.js';

const MAX_READ_BYTES = 2 * 1024 * 1024;
const MAX_WRITE_BYTES = 5 * 1024 * 1024;
const MAX_LIST_ENTRIES = 1_000;
const MAX_PROJECTS = 50;
const MAX_SEARCH_FILES = 20_000;
const MAX_SEARCH_RESULTS = 2_000;
const MAX_SEARCH_FILE_BYTES = 2 * 1024 * 1024;
const MAX_TREE_ENTRIES = 2_000;
const SKIP_DIRS = new Set([
  'node_modules', '.git', '.hg', '.svn', '.arbiter', 'dist', 'build', 'out',
  'coverage', '.next', '.nuxt', '.cache', '.venv', 'venv', '__pycache__',
  'target', 'bin', 'obj', '.idea', '.vs',
]);

export class FsError extends Error {
  constructor(message, code = 'fs-error', status = 400) {
    super(message);
    this.name = 'FsError';
    this.code = code;
    this.status = status;
  }
}

function sanitizeName(value, fallback) {
  const name = String(value ?? '').trim().slice(0, 80);
  return name || fallback;
}

function text(value, max = 500) {
  return String(value ?? '').trim().slice(0, max);
}

function tempSibling(target) {
  return path.join(path.dirname(target), `.arbiter-${process.pid}-${randomBytes(6).toString('hex')}.tmp`);
}

function globToRegExp(glob) {
  const value = String(glob || '').trim().replace(/\\/g, '/');
  if (!value) return null;
  let source = '';
  for (let i = 0; i < value.length; i += 1) {
    const char = value[i];
    if (char === '*') {
      if (value[i + 1] === '*') {
        source += '.*';
        i += 1;
        if (value[i + 1] === '/') i += 1;
      } else {
        source += '[^/]*';
      }
    } else if (char === '?') {
      source += '[^/]';
    } else if ('\\^$+?.()|{}[]'.includes(char)) {
      source += `\\${char}`;
    } else {
      source += char;
    }
  }
  try {
    return new RegExp(`^${source}$`, 'i');
  } catch {
    return null;
  }
}

function matchesInclude(relativePath, include) {
  if (!include) return true;
  const patterns = String(include).split(',').map((item) => item.trim()).filter(Boolean);
  if (!patterns.length) return true;
  const normalized = relativePath.replace(/\\/g, '/');
  const base = normalized.split('/').pop();
  return patterns.some((pattern) => {
    const re = globToRegExp(pattern);
    if (!re) return false;
    if (!pattern.includes('/') && re.test(base)) return true;
    return re.test(normalized);
  });
}

function serializeEntry(dirent, fullPath, stat, baseRoot) {
  let type = 'other';
  if (dirent.isDirectory()) type = 'directory';
  else if (dirent.isFile()) type = 'file';
  else if (dirent.isSymbolicLink()) type = 'link';
  return {
    name: dirent.name,
    path: fullPath,
    type,
    size: stat ? Number(stat.size) : 0,
    mtime: stat ? Math.round(stat.mtimeMs) : 0,
    hidden: dirent.name.startsWith('.'),
    relative: path.relative(baseRoot, fullPath),
  };
}

export class FileService {
  constructor({ config, platform, engine, logger, audit }) {
    this.config = config;
    this.platform = platform;
    this.engine = engine;
    this.logger = logger;
    this.audit = audit;
  }

  roots() {
    const seen = new Set();
    const allowed = [];
    for (const value of this.config.allowedRoots) {
      const canonical = canonicalPath(value);
      const key = process.platform === 'win32' ? canonical.toLowerCase() : canonical;
      if (seen.has(key)) continue;
      seen.add(key);
      allowed.push({ path: canonical, kind: 'allowed' });
    }
    const projects = [];
    for (const project of this.config.projects) {
      const canonical = canonicalPath(project.path);
      const key = process.platform === 'win32' ? canonical.toLowerCase() : canonical;
      if (seen.has(key)) continue;
      seen.add(key);
      projects.push({ name: project.name, path: canonical });
    }
    return {
      roots: allowed,
      projects,
      all: [...allowed.map((root) => root.path), ...projects.map((project) => project.path)],
    };
  }

  async resolve(input, { mustExist = false, followFinal = true } = {}) {
    if (typeof input !== 'string' || !input.trim()) {
      throw new FsError('A path is required', 'invalid-path');
    }
    const { all } = this.roots();
    if (!all.length) throw new FsError('No allowed roots are configured', 'no-roots');
    const expanded = expandPath(input, all[0] || os.homedir());
    if (!path.isAbsolute(expanded)) throw new FsError('Path must be absolute', 'invalid-path');
    const absolute = path.resolve(expanded);

    let lst = null;
    try {
      lst = await fs.promises.lstat(absolute);
    } catch (error) {
      if (error.code !== 'ENOENT') {
        throw new FsError(`Cannot inspect path: ${error.message}`, 'inspect-failed', 500);
      }
    }
    let canonical;
    let root;
    try {
      if (lst?.isSymbolicLink() && !followFinal) {
        const parent = canonicalPath(path.dirname(absolute));
        canonical = path.join(parent, path.basename(absolute));
        root = assertInsideRoots(all, canonical);
      } else {
        canonical = canonicalPath(absolute);
        root = assertInsideRoots(all, canonical);
      }
    } catch (error) {
      if (error instanceof PathGuardError) {
        throw new FsError('Path is outside the allowed roots', 'outside-roots', 403);
      }
      throw error;
    }

    // Check containment before existence so paths outside the sandbox never
    // reveal whether a file exists on disk.
    if (mustExist && !lst) throw new FsError('Path does not exist', 'not-found', 404);

    return { path: canonical, root, lstat: lst, isSymlink: Boolean(lst?.isSymbolicLink()) };
  }

  /**
   * Re-resolve a mutation target immediately before writing.
   *
   * The final component is checked with lstat (no follow), then
   * `canonicalPath()` resolves every existing ancestor (including junctions and
   * directory links) and containment is asserted again. The extra lstat after
   * canonicalisation closes the usual swap window: if the final component
   * became a link between the two calls it is rejected instead of followed.
   */
  async resolveWriteTarget(input, { mustExist = false } = {}) {
    const { all } = this.roots();
    const { path: target, isSymlink, lstat } = await this.resolve(input, { mustExist, followFinal: false });
    if (isSymlink) throw new FsError('Refusing to write through a symbolic link', 'symlink-target');
    if (lstat?.isDirectory()) throw new FsError('Path is a folder', 'is-directory');
    const real = canonicalPath(target);
    try {
      assertInsideRoots(all, real);
    } catch (error) {
      if (error instanceof PathGuardError) {
        throw new FsError('Path is outside the allowed roots', 'outside-roots', 403);
      }
      throw error;
    }
    let realStat = null;
    try {
      realStat = await fs.promises.lstat(real);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (realStat?.isSymbolicLink()) {
      throw new FsError('Refusing to write through a symbolic link', 'symlink-target');
    }
    if (realStat?.isDirectory()) throw new FsError('Path is a folder', 'is-directory');
    return real;
  }

  async list(input) {
    const { path: target } = await this.resolve(input, { mustExist: true });
    const stat = await fs.promises.stat(target);
    if (!stat.isDirectory()) throw new FsError('Path is not a folder', 'not-a-directory');
    const dirents = await fs.promises.readdir(target, { withFileTypes: true });
    const limited = dirents.slice(0, MAX_LIST_ENTRIES);
    const entries = [];
    for (const dirent of limited) {
      const full = path.join(target, dirent.name);
      let entryStat = null;
      try {
        entryStat = await fs.promises.lstat(full);
      } catch {
        /* keep the entry without metadata */
      }
      entries.push(serializeEntry(dirent, full, entryStat, target));
    }
    entries.sort((a, b) => {
      if (a.type === 'directory' && b.type !== 'directory') return -1;
      if (a.type !== 'directory' && b.type === 'directory') return 1;
      return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
    });
    return {
      path: target,
      entries,
      truncated: dirents.length > limited.length,
      total: dirents.length,
    };
  }

  async read(input, options = {}) {
    const opts = typeof options === 'number' ? { maxBytes: options } : (options || {});
    const { path: target } = await this.resolve(input, { mustExist: true });
    const stat = await fs.promises.stat(target);
    if (stat.isDirectory()) throw new FsError('Path is a folder', 'is-directory');
    const limit = Math.max(1, Math.min(MAX_READ_BYTES, Number(opts.maxBytes) || 262_144));
    const readSize = Math.min(stat.size, limit);
    const handle = await fs.promises.open(target, 'r');
    let buffer;
    try {
      buffer = Buffer.alloc(readSize);
      if (readSize > 0) await handle.read(buffer, 0, readSize, 0);
    } finally {
      await handle.close();
    }
    const head = buffer.subarray(0, Math.min(buffer.length, 8_192));
    const binary = head.includes(0);
    if (binary) {
      return {
        path: target,
        size: stat.size,
        encoding: 'binary',
        content: '',
        truncated: stat.size > limit,
        message: 'Binary file preview is not available',
      };
    }

    let content = buffer.toString('utf8');
    const totalLines = content.length ? content.split('\n').length : 0;
    const startLine = Math.max(1, Number(opts.startLine) || 0);
    const endLine = Math.max(0, Number(opts.endLine) || 0);
    let range = null;
    if (startLine > 0 || endLine > 0) {
      const lines = content.split('\n');
      const from = Math.max(1, startLine || 1);
      const to = endLine > 0 ? Math.min(lines.length, endLine) : lines.length;
      content = lines.slice(from - 1, to).join('\n');
      range = { startLine: from, endLine: to };
    }

    return {
      path: target,
      size: stat.size,
      encoding: 'utf8',
      content,
      totalLines,
      range,
      truncated: stat.size > limit,
    };
  }

  async stat(input) {
    const { path: target, isSymlink } = await this.resolve(input, { mustExist: true });
    const stat = await fs.promises.lstat(target);
    let type = 'other';
    if (stat.isDirectory()) type = 'directory';
    else if (stat.isFile()) type = 'file';
    else if (stat.isSymbolicLink()) type = 'link';
    return {
      path: target,
      kind: type,
      size: Number(stat.size),
      mtime: Math.round(stat.mtimeMs),
      createdAt: Math.round(stat.birthtimeMs) || null,
      isSymlink,
      readonly: (stat.mode & 0o200) === 0,
    };
  }

  async tree(input, { depth = 2, maxEntries = 500, includeHidden = false, includeIgnored = false } = {}) {
    const { path: target } = await this.resolve(input, { mustExist: true });
    const maxDepth = Math.max(0, Math.min(8, Number(depth) || 2));
    const cap = Math.max(1, Math.min(MAX_TREE_ENTRIES, Number(maxEntries) || 500));
    const entries = [];
    let truncated = false;

    const walk = async (dir, level) => {
      if (level > maxDepth || truncated) return;
      let dirents;
      try {
        dirents = await fs.promises.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      dirents.sort((a, b) => {
        if (a.isDirectory() && !b.isDirectory()) return -1;
        if (!a.isDirectory() && b.isDirectory()) return 1;
        return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
      });
      for (const dirent of dirents) {
        if (entries.length >= cap) {
          truncated = true;
          return;
        }
        if (!includeHidden && dirent.name.startsWith('.')) continue;
        const full = path.join(dir, dirent.name);
        const isDir = dirent.isDirectory();
        if (isDir && !includeIgnored && SKIP_DIRS.has(dirent.name)) continue;
        let entryStat = null;
        try {
          entryStat = await fs.promises.lstat(full);
        } catch {
          continue;
        }
        entries.push({
          name: dirent.name,
          path: full,
          relative: path.relative(target, full),
          type: isDir ? 'directory' : dirent.isFile() ? 'file' : dirent.isSymbolicLink() ? 'link' : 'other',
          size: Number(entryStat.size),
          depth: level,
        });
        if (isDir && level < maxDepth) await walk(full, level + 1);
      }
    };

    const rootStat = await fs.promises.stat(target);
    if (rootStat.isDirectory()) {
      await walk(target, 0);
    } else {
      entries.push({
        name: path.basename(target),
        path: target,
        relative: path.basename(target),
        type: 'file',
        size: Number(rootStat.size),
        depth: 0,
      });
    }
    return { path: target, entries, truncated, maxDepth };
  }

  async search(input, {
    query,
    regex = false,
    caseSensitive = false,
    include = null,
    maxResults = 200,
    contextLines = 0,
    maxFileBytes = MAX_SEARCH_FILE_BYTES,
    includeIgnored = false,
    includeHidden = true,
  } = {}) {
    const needle = String(query ?? '');
    if (!needle) throw new FsError('A search query is required', 'invalid-query');
    if (needle.length > 500) throw new FsError('Search query is too long', 'invalid-query');
    const { path: target } = await this.resolve(input, { mustExist: true });
    const cap = Math.max(1, Math.min(MAX_SEARCH_RESULTS, Number(maxResults) || 200));
    const context = Math.max(0, Math.min(5, Number(contextLines) || 0));
    const fileLimit = Math.max(16_384, Math.min(MAX_SEARCH_FILE_BYTES, Number(maxFileBytes) || MAX_SEARCH_FILE_BYTES));

    let matcher;
    if (regex) {
      try {
        matcher = new RegExp(needle, caseSensitive ? '' : 'i');
      } catch (error) {
        throw new FsError(`Invalid regular expression: ${error.message}`, 'invalid-regex');
      }
    } else {
      matcher = needle;
    }

    const rootStat = await fs.promises.stat(target);
    const files = [];
    if (rootStat.isDirectory()) {
      const stack = [target];
      while (stack.length && files.length < MAX_SEARCH_FILES) {
        const dir = stack.pop();
        let dirents;
        try {
          dirents = await fs.promises.readdir(dir, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const dirent of dirents) {
          const full = path.join(dir, dirent.name);
          if (!includeHidden && dirent.name.startsWith('.')) continue;
          if (dirent.isDirectory()) {
            if (includeIgnored || !SKIP_DIRS.has(dirent.name)) stack.push(full);
            continue;
          }
          if (!dirent.isFile()) continue;
          const relative = path.relative(target, full);
          if (!matchesInclude(relative, include)) continue;
          files.push(full);
          if (files.length >= MAX_SEARCH_FILES) break;
        }
      }
    } else {
      files.push(target);
    }

    const matches = [];
    let filesSearched = 0;
    let skippedBinary = 0;
    let truncated = files.length >= MAX_SEARCH_FILES;

    for (const file of files) {
      if (matches.length >= cap) {
        truncated = true;
        break;
      }
      let stat;
      try {
        stat = await fs.promises.stat(file);
      } catch {
        continue;
      }
      if (stat.size > fileLimit) continue;
      let buffer;
      try {
        buffer = await fs.promises.readFile(file);
      } catch {
        continue;
      }
      if (buffer.subarray(0, 8_192).includes(0)) {
        skippedBinary += 1;
        continue;
      }
      filesSearched += 1;
      const text = buffer.toString('utf8');
      const lines = text.split(/\r?\n/);
      let fileHit = false;
      for (let index = 0; index < lines.length; index += 1) {
        if (matches.length >= cap) {
          truncated = true;
          break;
        }
        const line = lines[index];
        let column = -1;
        if (regex) {
          const found = matcher.exec(line);
          if (found) column = found.index + 1;
        } else {
          const haystack = caseSensitive ? line : line.toLowerCase();
          const search = caseSensitive ? matcher : matcher.toLowerCase();
          const found = haystack.indexOf(search);
          if (found >= 0) column = found + 1;
        }
        if (column < 0) continue;
        fileHit = true;
        const before = context ? lines.slice(Math.max(0, index - context), index) : [];
        const after = context ? lines.slice(index + 1, index + 1 + context) : [];
        matches.push({
          path: file,
          relative: path.relative(rootStat.isDirectory() ? target : path.dirname(target), file),
          line: index + 1,
          column,
          text: line.slice(0, 500),
          before,
          after,
        });
      }
      if (fileHit && matches.length >= cap) truncated = true;
    }

    return {
      path: target,
      query: needle,
      regex: Boolean(regex),
      matches,
      filesSearched,
      skippedBinary,
      truncated,
      totalMatches: matches.length,
    };
  }

  async patch(input, edits, { opId = null, source = {}, access } = {}) {
    if (!Array.isArray(edits) || edits.length === 0) {
      throw new FsError('At least one edit is required', 'invalid-edits');
    }
    if (edits.length > 50) throw new FsError('Too many edits in one patch (max 50)', 'invalid-edits');
    const normalized = edits.map((edit, index) => {
      if (!edit || typeof edit !== 'object') throw new FsError(`Edit ${index + 1} is invalid`, 'invalid-edits');
      const find = typeof edit.find === 'string' ? edit.find : '';
      const replace = typeof edit.replace === 'string' ? edit.replace : '';
      if (!find) throw new FsError(`Edit ${index + 1} needs a non-empty "find" string`, 'invalid-edits');
      if (find.length > 20_000) throw new FsError(`Edit ${index + 1} is too large`, 'invalid-edits');
      return { find, replace, all: Boolean(edit.all) };
    });

    const { path: target, isSymlink } = await this.resolve(input, { mustExist: true, followFinal: false });
    if (isSymlink) throw new FsError('Refusing to patch a symbolic link', 'symlink-target');
    const stat = await fs.promises.stat(target);
    if (stat.isDirectory()) throw new FsError('Path is a folder', 'is-directory');
    if (stat.size > MAX_WRITE_BYTES) throw new FsError('File is too large to patch', 'too-large');

    const originalBuffer = await fs.promises.readFile(target);
    if (originalBuffer.subarray(0, 8_192).includes(0)) {
      throw new FsError('Refusing to patch a binary file', 'binary-file');
    }
    const original = originalBuffer.toString('utf8');
    const apply = (text) => {
      let output = text;
      let replacements = 0;
      for (const edit of normalized) {
        const count = output.split(edit.find).length - 1;
        if (count === 0) {
          throw new FsError(`Patch text was not found: ${JSON.stringify(edit.find.slice(0, 80))}`, 'patch-mismatch');
        }
        if (!edit.all && count > 1) {
          throw new FsError(
            `Patch text matches ${count} locations; add more context or set "all": true`,
            'patch-ambiguous',
          );
        }
        output = edit.all ? output.split(edit.find).join(edit.replace) : output.replace(edit.find, edit.replace);
        replacements += edit.all ? count : 1;
      }
      return { output, replacements };
    };

    const preview = apply(original);
    const bytes = Buffer.byteLength(preview.output, 'utf8');

    return this.executeMutation({
      opId,
      kind: 'file_patch',
      title: 'Patch file',
      path: target,
      bytes,
      source,
      access,
      risk: {
        level: 'high',
        score: 65,
        readOnly: false,
        reasons: ['Modifies an existing file in place'],
        tags: ['write', 'patch'],
      },
      action: async () => {
        const check = await this.resolve(target, { mustExist: true, followFinal: false });
        if (check.isSymlink) throw new FsError('Refusing to patch a symbolic link', 'symlink-target');
        const current = await fs.promises.readFile(check.path, 'utf8');
        const result = apply(current);
        const temp = `${check.path}.arbiter-${process.pid}-${Date.now()}.tmp`;
        await fs.promises.writeFile(temp, result.output, 'utf8');
        try {
          await fs.promises.rename(temp, check.path);
        } catch {
          await fs.promises.copyFile(temp, check.path);
          await fs.promises.rm(temp, { force: true });
        }
        return { message: `Applied ${result.replacements} replacement(s)`, replacements: result.replacements };
      },
    });
  }

  async copy(fromInput, toInput, { opId = null, source = {}, access } = {}) {
    const from = await this.resolve(fromInput, { mustExist: true, followFinal: false });
    if (from.isSymlink) throw new FsError('Refusing to copy a symbolic link', 'symlink-target');
    const to = await this.resolve(toInput, { followFinal: false });
    if (to.lstat) throw new FsError('Target already exists', 'target-exists');
    if (!fs.existsSync(path.dirname(to.path))) {
      throw new FsError('Target folder does not exist', 'missing-parent');
    }
    return this.executeMutation({
      opId,
      kind: 'file_copy',
      title: 'Copy file or folder',
      path: from.path,
      targetPath: to.path,
      source,
      access,
      risk: {
        level: 'medium',
        score: 45,
        readOnly: false,
        reasons: ['Copies data on disk'],
        tags: ['write'],
      },
      action: async () => {
        const { all } = this.roots();
        // Re-validate both ends right before the copy. A source swapped to a
        // link after approval is rejected; `dereference: false` also stops cp
        // from ever following a link that appears after this check.
        const check = await this.resolve(from.path, { mustExist: true, followFinal: false });
        if (check.isSymlink) throw new FsError('Refusing to copy a symbolic link', 'symlink-target');
        const stat = await fs.promises.lstat(check.path);
        if (!stat.isFile() && !stat.isDirectory()) {
          throw new FsError('Only files and folders can be copied', 'invalid-source');
        }
        try {
          assertInsideRoots(all, canonicalPath(check.path));
        } catch (error) {
          if (error instanceof PathGuardError) {
            throw new FsError('Path is outside the allowed roots', 'outside-roots', 403);
          }
          throw error;
        }
        const destination = await this.resolve(to.path, { followFinal: false });
        if (destination.isSymlink) throw new FsError('Refusing to copy onto a symbolic link', 'symlink-target');
        if (destination.lstat) throw new FsError('Target already exists', 'target-exists');
        try {
          assertInsideRoots(all, canonicalPath(path.dirname(destination.path)));
        } catch (error) {
          if (error instanceof PathGuardError) {
            throw new FsError('Path is outside the allowed roots', 'outside-roots', 403);
          }
          throw error;
        }
        await fs.promises.cp(check.path, destination.path, {
          recursive: true,
          errorOnExist: true,
          force: false,
          dereference: false,
        });
        return { message: 'Copied' };
      },
    });
  }

  approvalPayload(kind, title, details) {
    return {
      kind,
      title,
      ...details,
    };
  }

  async executeMutation({ opId, kind, title, path: target, targetPath, bytes, source, access, risk, action }) {
    const decision = await this.engine.requestApproval(this.approvalPayload(kind, title, {
      requestId: opId,
      path: target,
      targetPath,
      bytes,
      source,
      access,
      risk: risk || {
        level: 'high',
        score: 70,
        readOnly: false,
        reasons: ['Changes files on disk'],
        tags: ['write'],
      },
    }));
    if (decision.decision !== 'approve') {
      const message = decision.decision === 'timeout'
        ? 'Approval timed out'
        : decision.note || 'Denied by user';
      this.audit.append({
        event: `file.${kind}`,
        history: true,
        id: opId,
        kind: 'file',
        title,
        path: target,
        targetPath,
        status: 'denied',
        decision: decision.decision,
        by: decision.by,
        note: message,
        source,
      });
      return { ok: false, denied: true, path: target, message, decision: decision.decision };
    }

    try {
      const result = await action();
      this.audit.append({
        event: `file.${kind}`,
        history: true,
        id: opId,
        kind: 'file',
        title,
        path: target,
        targetPath,
        status: 'success',
        decision: 'approved',
        by: decision.by,
        bytes,
        source,
        ...result,
      });
      return { ok: true, path: target, targetPath, ...result, by: decision.by };
    } catch (error) {
      if (error instanceof FsError) throw error;
      throw new FsError(error.message, 'operation-failed', 500);
    }
  }

  async write(input, content, { opId = null, createDirs = false, source = {}, access } = {}) {
    if (typeof content !== 'string') throw new FsError('Content must be a string', 'invalid-content');
    const bytes = Buffer.byteLength(content, 'utf8');
    if (bytes > MAX_WRITE_BYTES) {
      throw new FsError(`File is larger than ${MAX_WRITE_BYTES} bytes`, 'too-large');
    }
    const resolved = await this.resolve(input, { followFinal: false });
    if (resolved.isSymlink) throw new FsError('Refusing to write through a symbolic link', 'symlink-target');
    if (resolved.lstat?.isDirectory()) throw new FsError('Path is a folder', 'is-directory');

    const parent = path.dirname(resolved.path);
    if (!createDirs && !fs.existsSync(parent)) {
      throw new FsError('Parent folder does not exist (set createDirs to create it)', 'missing-parent');
    }

    return this.executeMutation({
      opId,
      kind: 'file_write',
      title: 'Write file',
      path: resolved.path,
      bytes,
      source,
      access,
      risk: {
        level: 'medium',
        score: 45,
        readOnly: false,
        reasons: ['Writes content to disk'],
        tags: ['write'],
      },
      action: async () => {
        if (createDirs) await fs.promises.mkdir(path.dirname(resolved.path), { recursive: true });
        const target = await this.resolveWriteTarget(resolved.path);
        const temp = tempSibling(target);
        try {
          // `wx` fails instead of following a pre-planted temp link, and the
          // rename replaces the destination entry itself: a symlink swapped in
          // after validation is replaced, never traversed.
          await fs.promises.writeFile(temp, content, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
          await fs.promises.rename(temp, target);
        } catch (error) {
          await fs.promises.rm(temp, { force: true }).catch(() => {});
          throw error;
        }
        return { message: `Wrote ${bytes} bytes` };
      },
    });
  }

  async mkdir(input, { opId = null, source = {}, access } = {}) {
    const resolved = await this.resolve(input, { followFinal: false });
    if (resolved.lstat) throw new FsError('Path already exists', 'already-exists');
    if (resolved.isSymlink) throw new FsError('Refusing to create through a symbolic link', 'symlink-target');
    return this.executeMutation({
      opId,
      kind: 'file_mkdir',
      title: 'Create folder',
      path: resolved.path,
      source,
      access,
      risk: {
        level: 'medium',
        score: 40,
        readOnly: false,
        reasons: ['Creates a folder'],
        tags: ['write'],
      },
      action: async () => {
        await fs.promises.mkdir(resolved.path, { recursive: false });
        return { message: 'Folder created' };
      },
    });
  }

  async move(input, targetInput, { opId = null, source = {}, access } = {}) {
    const from = await this.resolve(input, { mustExist: true, followFinal: false });
    const to = await this.resolve(targetInput, { followFinal: false });
    if (to.lstat) throw new FsError('Target already exists', 'target-exists');
    if (from.path === to.path) throw new FsError('Source and target are the same path', 'same-path');

    return this.executeMutation({
      opId,
      kind: 'file_move',
      title: 'Move or rename',
      path: from.path,
      targetPath: to.path,
      source,
      access,
      risk: {
        level: 'high',
        score: 70,
        readOnly: false,
        reasons: ['Moves or renames on disk'],
        tags: ['move'],
      },
      action: async () => {
        const checkFrom = await this.resolve(from.path, { mustExist: true, followFinal: false });
        const checkTo = await this.resolve(to.path, { followFinal: false });
        if (checkTo.lstat) throw new FsError('Target already exists', 'target-exists');
        if (!fs.existsSync(path.dirname(checkTo.path))) {
          throw new FsError('Target folder does not exist', 'missing-parent');
        }
        try {
          await fs.promises.rename(checkFrom.path, checkTo.path);
        } catch (error) {
          if (error.code !== 'EXDEV') throw error;
          await fs.promises.cp(checkFrom.path, checkTo.path, { recursive: true, errorOnExist: true, force: false });
          await fs.promises.rm(checkFrom.path, { recursive: true, force: false });
        }
        return { message: 'Moved' };
      },
    });
  }

  async delete(input, { recursive = false, opId = null, source = {}, access } = {}) {
    const resolved = await this.resolve(input, { mustExist: true, followFinal: false });
    const { all } = this.roots();
    const normalized = process.platform === 'win32' ? resolved.path.toLowerCase() : resolved.path;
    if (all.some((root) => (process.platform === 'win32' ? root.toLowerCase() : root) === normalized)) {
      throw new FsError('Refusing to delete an allowed root', 'protected-root', 403);
    }
    const stat = await fs.promises.lstat(resolved.path);
    if (stat.isDirectory() && !recursive) {
      throw new FsError('Folder deletion requires recursive=true', 'recursive-required');
    }
    return this.executeMutation({
      opId,
      kind: 'file_delete',
      title: recursive ? 'Delete folder tree' : 'Delete path',
      path: resolved.path,
      source,
      access,
      risk: {
        level: recursive ? 'high' : 'medium',
        score: recursive ? 80 : 55,
        readOnly: false,
        reasons: [recursive ? 'Recursively deletes files' : 'Deletes a path'],
        tags: ['delete'],
      },
      action: async () => {
        await fs.promises.rm(resolved.path, { recursive, force: false });
        return { message: recursive ? 'Deleted folder tree' : 'Deleted' };
      },
    });
  }

  async reveal(input) {
    const { path: target } = await this.resolve(input, { mustExist: true });
    await this.platform.openPath(target);
    return { ok: true, path: target, message: 'Opened in Explorer' };
  }

  async addProject(input, name = '') {
    const { path: target } = await this.resolve(input, { mustExist: true });
    const stat = await fs.promises.stat(target);
    if (!stat.isDirectory()) throw new FsError('Project path must be a folder', 'not-a-directory');
    const existing = this.config.projects.find(
      (project) => (process.platform === 'win32' ? project.path.toLowerCase() : project.path) ===
        (process.platform === 'win32' ? target.toLowerCase() : target),
    );
    if (existing) {
      if (name) existing.name = sanitizeName(name, existing.name);
      this.config.update({ projects: this.config.projects });
      return { ok: true, project: existing, message: 'Project already added' };
    }
    if (this.config.projects.length >= MAX_PROJECTS) {
      throw new FsError(`Maximum ${MAX_PROJECTS} projects`, 'too-many-projects');
    }
    const project = { name: sanitizeName(name, path.basename(target)), path: target };
    this.config.update({ projects: [...this.config.projects, project] });
    this.audit.append({ event: 'project.added', id: null, kind: 'system', title: 'Add project', path: target, status: 'success' });
    return { ok: true, project, message: 'Project added' };
  }

  async removeProject(input) {
    const { all } = this.roots();
    const target = canonicalPath(expandPath(input, all[0] || os.homedir()));
    const before = this.config.projects.length;
    const projects = this.config.projects.filter(
      (project) => (process.platform === 'win32' ? project.path.toLowerCase() : project.path) !==
        (process.platform === 'win32' ? target.toLowerCase() : target),
    );
    if (projects.length === before) throw new FsError('Project not found', 'not-found', 404);
    this.config.update({ projects });
    this.audit.append({ event: 'project.removed', id: null, kind: 'system', title: 'Remove project', path: target, status: 'success' });
    return { ok: true, path: target, message: 'Project removed' };
  }

  listProjects() {
    const info = this.roots();
    return {
      roots: info.roots,
      projects: info.projects,
      allowedRoots: this.config.allowedRoots.slice(),
    };
  }

  static sourceOf(source) {
    if (!source || typeof source !== 'object') return {};
    return {
      site: text(source.site, 120),
      url: text(source.url, 500),
      conversationId: text(source.conversationId, 160),
      messageId: text(source.messageId, 160),
    };
  }
}
