export const ANSI = {
  reset: '\x1b[0m', bold: '\x1b[1m', dim: '\x1b[2m',
  red: '\x1b[31m', green: '\x1b[32m', yellow: '\x1b[33m', blue: '\x1b[34m',
  magenta: '\x1b[35m', cyan: '\x1b[36m', gray: '\x1b[90m', bright: '\x1b[97m',
};

export function paint(enabled, code, text) {
  if (!enabled) return String(text);
  return code + String(text) + ANSI.reset;
}

export function stripAnsi(text) {
  return String(text).replace(/\x1b\[[0-9;]*m/g, '');
}

export function visibleLength(text) {
  return stripAnsi(text).length;
}

export function padEndVisible(text, width) {
  const diff = width - visibleLength(text);
  return diff > 0 ? text + ' '.repeat(diff) : text;
}

/** Align a small ASCII text table. Rows may contain ANSI sequences. */
export function formatTable(headers, rows, { align = [] } = {}) {
  const widths = headers.map((h) => visibleLength(h));
  for (const row of rows) {
    for (let i = 0; i < headers.length; i += 1) {
      widths[i] = Math.max(widths[i], visibleLength(String(row[i] ?? '')));
    }
  }
  const formatRow = (cells) => cells.map((cell, i) => {
    const s = String(cell ?? '');
    const pad = ' '.repeat(Math.max(0, widths[i] - visibleLength(s)));
    return align[i] === 'right' ? pad + s : s + pad;
  }).join('  ');
  return [formatRow(headers), ...rows.map(formatRow)].join('\n');
}

export function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KiB';
  if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MiB';
  return (n / 1024 / 1024 / 1024).toFixed(2) + ' GiB';
}

export function formatDuration(ms) {
  const n = Math.max(0, Number(ms) || 0);
  if (n < 1000) return Math.round(n) + 'ms';
  const s = Math.floor(n / 1000);
  if (s < 60) return s + 's';
  const m = Math.floor(s / 60);
  if (m < 60) return m + 'm ' + (s % 60) + 's';
  const h = Math.floor(m / 60);
  if (h < 24) return h + 'h ' + (m % 60) + 'm';
  const d = Math.floor(h / 24);
  return d + 'd ' + (h % 24) + 'h';
}

export function formatUptime(ms) {
  const total = Math.floor(Math.max(0, ms) / 1000);
  const h = String(Math.floor(total / 3600)).padStart(2, '0');
  const m = String(Math.floor((total % 3600) / 60)).padStart(2, '0');
  const s = String(total % 60).padStart(2, '0');
  return h + ':' + m + ':' + s;
}
