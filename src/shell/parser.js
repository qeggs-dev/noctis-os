/**
 * NOCTIS shell command-line lexer and parser.
 *
 * This module is pure: it never expands variables, globs or command
 * substitutions, and it never executes anything. parseCommandLine() returns
 * the contract shape:
 *
 *   { lists: [ { connector, pipeline: [ { argv, redirects } ] } ] }
 *
 * connector is null for the first list and then one of "&&", "||", ";".
 * Redirects are { fd, op, target }: fd defaults to 0 for "<" and 1 for ">"
 * and ">>"; an all-digit prefix directly attached to a redirect operator
 * selects another descriptor (for example 2> and 2>>).
 *
 * Lexical rules:
 * - whitespace separates tokens; "#" starts a comment only at the start of a word;
 * - single quotes are fully literal;
 * - double quotes are literal too (nothing is expanded here); inside them a
 *   backslash escapes only ", \, $ and backtick, plus a newline (POSIX-style),
 *   and stays literal before any other character;
 * - outside quotes a backslash escapes the next character;
 * - quoted and unquoted segments concatenate into one word, and empty quotes
 *   produce an empty word.
 *
 * tokenize(line) returns the flat token stream consumed by parseCommandLine():
 *   { type: "word", value, position }
 *   { type: "operator", value: "|" | "&&" | "||" | ";", position }
 *   { type: "redirect", fd, op: ">" | ">>" | "<", position }
 * A redirect token has no target yet; the parser consumes the next word token.
 * position is a zero-based UTF-16 offset into the input line.
 */

export class ShellSyntaxError extends SyntaxError {
  /**
   * @param {string} message Human-readable reason for the syntax error.
   * @param {number | null} [position] Zero-based offset in the input line.
   */
  constructor(message, position = null) {
    super(message);
    this.name = 'ShellSyntaxError';
    this.position = position;
  }
}

const WHITESPACE = new Set([' ', '\t', '\n', '\r', '\v', '\f']);
const OPERATOR_CHARS = new Set(['|', '&', ';', '<', '>']);
const CONTROL_OPERATORS = new Set(['|', '||', '&&', ';']);
const REDIRECT_OPERATORS = new Set(['>', '>>', '<']);

function isDigit(ch) {
  return ch !== undefined && ch >= '0' && ch <= '9';
}

function scanOperatorRun(line, start) {
  let end = start;
  while (end < line.length && OPERATOR_CHARS.has(line[end])) end += 1;
  return { text: line.slice(start, end), end };
}

function classifyOperator(text, start, fdPrefix = null) {
  if (fdPrefix !== null) {
    if (!REDIRECT_OPERATORS.has(text)) {
      throw new ShellSyntaxError("Unknown operator '" + fdPrefix + text + "'", start);
    }
    const fd = Number(fdPrefix);
    if (!Number.isSafeInteger(fd)) {
      throw new ShellSyntaxError("Invalid file descriptor '" + fdPrefix + "'", start);
    }
    return { type: 'redirect', fd, op: text, position: start };
  }
  if (CONTROL_OPERATORS.has(text)) {
    return { type: 'operator', value: text, position: start };
  }
  if (REDIRECT_OPERATORS.has(text)) {
    return { type: 'redirect', fd: text === '<' ? 0 : 1, op: text, position: start };
  }
  throw new ShellSyntaxError("Unknown operator '" + text + "'", start);
}

function readWord(line, start) {
  const n = line.length;
  let i = start;
  let value = '';
  let sawToken = false;

  while (i < n) {
    const ch = line[i];
    if (WHITESPACE.has(ch) || OPERATOR_CHARS.has(ch)) break;

    if (ch === "'") {
      sawToken = true;
      const quoteStart = i;
      i += 1;
      const contentStart = i;
      while (i < n && line[i] !== "'") i += 1;
      if (i >= n) {
        throw new ShellSyntaxError(
          'Unterminated single quote (started at position ' + quoteStart + ')',
          quoteStart,
        );
      }
      value += line.slice(contentStart, i);
      i += 1;
      continue;
    }

    if (ch === '"') {
      sawToken = true;
      const quoteStart = i;
      i += 1;
      let closed = false;
      while (i < n) {
        const inner = line[i];
        if (inner === '"') {
          i += 1;
          closed = true;
          break;
        }
        if (inner === '\\') {
          if (i + 1 >= n) break; // reported as an unterminated double quote below
          const next = line[i + 1];
          if (next === '"' || next === '\\' || next === '$' || next === '\x60') {
            value += next;
            i += 2;
            continue;
          }
          if (next === '\n') {
            i += 2;
            continue;
          }
          if (next === '\r' && line[i + 2] === '\n') {
            i += 3;
            continue;
          }
          // A backslash before any other character is kept literally.
          value += '\\';
          i += 1;
          continue;
        }
        value += inner;
        i += 1;
      }
      if (!closed) {
        throw new ShellSyntaxError(
          'Unterminated double quote (started at position ' + quoteStart + ')',
          quoteStart,
        );
      }
      continue;
    }

    if (ch === '\\') {
      sawToken = true;
      const escapeStart = i;
      if (i + 1 >= n) {
        throw new ShellSyntaxError(
          'Unterminated escape: trailing backslash at position ' + escapeStart,
          escapeStart,
        );
      }
      value += line[i + 1];
      i += 2;
      continue;
    }

    sawToken = true;
    value += ch;
    i += 1;
  }

  return { value, end: i, sawToken };
}

/**
 * Split one command line into words, control operators and redirection tokens.
 * Only lexical problems are raised here; pairing a redirect with its target
 * and checking command grammar is parseCommandLine's job.
 *
 * @param {string} line
 * @returns {Array<object>}
 */
export function tokenize(line) {
  if (typeof line !== 'string') {
    throw new TypeError('tokenize(line) expects a string');
  }

  const tokens = [];
  const n = line.length;
  let i = 0;

  while (i < n) {
    const ch = line[i];

    if (WHITESPACE.has(ch)) {
      i += 1;
      continue;
    }

    // A hash starts a comment only at a token boundary; readWord keeps a
    // later hash as an ordinary word character.
    if (ch === '#') break;

    if (OPERATOR_CHARS.has(ch)) {
      const start = i;
      const run = scanOperatorRun(line, i);
      tokens.push(classifyOperator(run.text, start));
      i = run.end;
      continue;
    }

    if (isDigit(ch)) {
      let j = i + 1;
      while (j < n && isDigit(line[j])) j += 1;
      // A descriptor prefix belongs to the redirect only when the digits
      // start the token and are immediately followed by < or >.
      if (j < n && (line[j] === '>' || line[j] === '<')) {
        const start = i;
        const fdPrefix = line.slice(i, j);
        const run = scanOperatorRun(line, j);
        tokens.push(classifyOperator(run.text, start, fdPrefix));
        i = run.end;
        continue;
      }
    }

    const start = i;
    const word = readWord(line, i);
    if (word.sawToken) {
      tokens.push({ type: 'word', value: word.value, position: start });
    }
    i = word.end;
  }

  return tokens;
}

function isCommandStart(token) {
  return token !== undefined && (token.type === 'word' || token.type === 'redirect');
}

function redirectLabel(token) {
  const defaultFd = token.op === '<' ? 0 : 1;
  return token.fd === defaultFd ? token.op : String(token.fd) + token.op;
}

function describeToken(token) {
  if (token.type === 'word') return 'word ' + JSON.stringify(token.value);
  if (token.type === 'operator') return "operator '" + token.value + "'";
  return "redirect '" + redirectLabel(token) + "'";
}

function parseSimpleCommand(tokens, start) {
  let i = start;
  const argv = [];
  const redirects = [];

  while (i < tokens.length) {
    const token = tokens[i];

    if (token.type === 'word') {
      argv.push(token.value);
      i += 1;
      continue;
    }

    if (token.type === 'redirect') {
      i += 1;
      const label = redirectLabel(token);
      if (i >= tokens.length) {
        throw new ShellSyntaxError(
          "Missing redirect target after '" + label + "' at end of line",
          token.position,
        );
      }
      const target = tokens[i];
      if (target.type !== 'word') {
        throw new ShellSyntaxError(
          "Missing redirect target after '" + label + "' but found " + describeToken(target),
          token.position,
        );
      }
      redirects.push({ fd: token.fd, op: token.op, target: target.value });
      i += 1;
      continue;
    }

    break; // a control operator ends the simple command
  }

  return { command: { argv, redirects }, next: i };
}

/**
 * Parse a command line into connector-separated lists of pipelines.
 * Empty and comment-only lines return { lists: [] }. A single trailing ";"
 * is accepted; a dangling "|", "&&" or "||", dangling redirect, unterminated
 * quote, trailing escape or unknown operator throws ShellSyntaxError.
 *
 * @param {string} line
 * @returns {{ lists: Array<{ connector: null | '&&' | '||' | ';', pipeline: Array<{ argv: string[], redirects: Array<{ fd: number, op: '>' | '>>' | '<', target: string }> }> }> }}
 */
export function parseCommandLine(line) {
  const tokens = tokenize(line);
  const lists = [];
  let i = 0;
  let connector = null;

  while (i < tokens.length) {
    if (!isCommandStart(tokens[i])) {
      const token = tokens[i];
      if (connector === null) {
        throw new ShellSyntaxError(
          'Unexpected ' + describeToken(token) + ': expected a command',
          token.position,
        );
      }
      throw new ShellSyntaxError(
        "Expected a command after '" + connector + "' but found " + describeToken(token),
        token.position,
      );
    }

    const pipeline = [];
    for (;;) {
      const parsed = parseSimpleCommand(tokens, i);
      pipeline.push(parsed.command);
      i = parsed.next;

      if (i < tokens.length && tokens[i].type === 'operator' && tokens[i].value === '|') {
        const pipe = tokens[i];
        i += 1;
        if (i >= tokens.length) {
          throw new ShellSyntaxError("Expected a command after '|' at end of line", pipe.position);
        }
        if (!isCommandStart(tokens[i])) {
          throw new ShellSyntaxError(
            "Expected a command after '|' but found " + describeToken(tokens[i]),
            tokens[i].position,
          );
        }
        continue;
      }
      break;
    }

    lists.push({ connector, pipeline });

    if (i >= tokens.length) break;

    // Only list connectors remain here; '|' was handled by the pipeline loop.
    const separator = tokens[i];
    i += 1;
    connector = separator.value;

    if (separator.value === ';' && i >= tokens.length) break;
    if (i >= tokens.length) {
      throw new ShellSyntaxError(
        "Expected a command after '" + separator.value + "' at end of line",
        separator.position,
      );
    }
  }

  return { lists };
}
