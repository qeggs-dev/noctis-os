#!/usr/bin/env node
/**
 * Lightweight public-safety scan for files that would ship in the repository.
 * It is intentionally heuristic: flags machine-specific paths, private IPs,
 * local profile names and DSH session markers; ignores runtime scratch dirs.
 */
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SKIP_DIRS = new Set(['.git', '.tmp', '.noctis', 'node_modules', 'coverage']);
const TEXT_EXT = new Set(['.js', '.mjs', '.cjs', '.json', '.md', '.html', '.css', '.txt', '.yml', '.yaml', '.noxfs', '.svg', '.xml']);

const RULES = [
  { id: 'windows-absolute-path', re: /(?:^|[^A-Za-z0-9])[A-Za-z]:[\\/][^\s"'<>|]+/g, hint: 'drive-letter absolute path' },
  { id: 'windows-profile-path', re: /(?:^|[\\/])Users[\\/][A-Za-z0-9._-]+(?:[\\/]|$)/g, hint: 'host user profile path' },
  { id: 'private-ipv4', re: /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b/g, hint: 'private IPv4 address' },
  { id: 'dsh-session-marker', re: /DSH_SESSION_ID|dsh_session_jsonl|session-[a-f0-9]{12,}/gi, hint: 'DSH session marker' },
  { id: 'credential-assignment', re: /(?:password|passwd|api[_-]?key|access[_-]?token|secret)\s*[:=]\s*["'][^"'\s]{12,}["']/gi, hint: 'possible hard-coded credential' },
];

async function walk(dir, prefix = '') {
  const out = [];
  const entries = await fsp.readdir(dir, { withFileTypes: true });
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      out.push(...(await walk(path.join(dir, entry.name), prefix ? prefix + '/' + entry.name : entry.name)));
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (!TEXT_EXT.has(ext) || entry.name === 'package-lock.json') continue;
      out.push(prefix ? prefix + '/' + entry.name : entry.name);
    }
  }
  return out;
}

export async function scanPublic(root = ROOT) {
  const files = await walk(root);
  const findings = [];
  let hostUser = '';
  try { hostUser = String(os.userInfo().username || ''); } catch { /* some environments have no passwd entry */ }
  for (const rel of files) {
    if (rel === 'tools/check-public.mjs') continue; // rule definitions themselves are not leaks
    let text;
    try { text = await fsp.readFile(path.join(root, rel), 'utf8'); } catch { continue; }
    for (const rule of RULES) {
      rule.re.lastIndex = 0;
      let match;
      while ((match = rule.re.exec(text)) !== null) {
        const before = text.slice(0, match.index);
        const line = before.split('\n').length;
        findings.push({ file: rel, line, rule: rule.id, hint: rule.hint, excerpt: String(match[0]).replace(/\s+/g, ' ').slice(0, 160) });
        if (!rule.re.global) break;
      }
    }
    if (hostUser.length >= 4) {
      const lines = text.split('\n');
      for (let i = 0; i < lines.length; i += 1) {
        if (lines[i].toLowerCase().includes(hostUser.toLowerCase())) {
          findings.push({ file: rel, line: i + 1, rule: 'local-host-username', hint: 'current host username string', excerpt: lines[i].trim().slice(0, 160) });
        }
      }
    }
  }
  return { ok: findings.length === 0, filesScanned: files.length, findings };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const result = await scanPublic(ROOT);
  if (result.ok) console.log('public scan OK (' + result.filesScanned + ' text files checked; no host-local identifiers found)');
  else {
    console.error('public scan FAILED: ' + result.findings.length + ' finding(s)');
    for (const finding of result.findings.slice(0, 60)) console.error('  ' + finding.file + ':' + finding.line + ' [' + finding.rule + '] ' + finding.excerpt);
    process.exitCode = 1;
  }
}
