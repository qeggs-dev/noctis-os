import test from 'node:test';
import assert from 'node:assert/strict';
import { ShellSyntaxError, parseCommandLine, tokenize } from '../src/shell/parser.js';

const command = (...argv) => ({ argv, redirects: [] });
const redir = (fd, op, target) => ({ fd, op, target });

function single(line, argv, redirects = []) {
  assert.deepStrictEqual(parseCommandLine(line), {
    lists: [{ connector: null, pipeline: [{ argv, redirects }] }],
  });
}

function syntaxErrorFor(line) {
  let caught = null;
  try {
    parseCommandLine(line);
  } catch (error) {
    caught = error;
  }
  assert.ok(caught, 'Expected a ShellSyntaxError for ' + JSON.stringify(line));
  return caught;
}

function expectSyntaxError(line, pattern, position = null) {
  const error = syntaxErrorFor(line);
  assert.ok(error instanceof ShellSyntaxError, 'expected ShellSyntaxError, got ' + error);
  assert.ok(error instanceof SyntaxError);
  assert.equal(error.name, 'ShellSyntaxError');
  assert.match(error.message, pattern);
  assert.equal(typeof error.position, 'number');
  if (position !== null) assert.equal(error.position, position);
  return error;
}

test('empty, whitespace-only and comment-only lines produce no lists', () => {
  for (const line of ['', '   ', '\t\t', '\r\n', '# comment', '  # indented', '\t# with newline\n']) {
    assert.deepStrictEqual(parseCommandLine(line), { lists: [] });
  }
  assert.deepStrictEqual(tokenize(''), []);
  assert.deepStrictEqual(tokenize('  # only a comment'), []);
});

test('a simple command has the contract shape', () => {
  assert.deepStrictEqual(parseCommandLine('ls -l'), {
    lists: [{
      connector: null,
      pipeline: [{ argv: ['ls', '-l'], redirects: [] }],
    }],
  });
  single('  ls   -l\t-a  ', ['ls', '-l', '-a']);
});

test('pipelines and list connectors preserve order', () => {
  assert.deepStrictEqual(parseCommandLine('a | b && c | d || e ; f | g'), {
    lists: [
      { connector: null, pipeline: [command('a'), command('b')] },
      { connector: '&&', pipeline: [command('c'), command('d')] },
      { connector: '||', pipeline: [command('e')] },
      { connector: ';', pipeline: [command('f'), command('g')] },
    ],
  });

  assert.deepStrictEqual(parseCommandLine('a && b || c ; d'), {
    lists: [
      { connector: null, pipeline: [command('a')] },
      { connector: '&&', pipeline: [command('b')] },
      { connector: '||', pipeline: [command('c')] },
      { connector: ';', pipeline: [command('d')] },
    ],
  });
});

test('operators next to words still split into separate tokens', () => {
  assert.deepStrictEqual(parseCommandLine('a|b'), {
    lists: [{ connector: null, pipeline: [command('a'), command('b')] }],
  });
  assert.deepStrictEqual(parseCommandLine('a|b|c'), {
    lists: [{ connector: null, pipeline: [command('a'), command('b'), command('c')] }],
  });
  assert.deepStrictEqual(parseCommandLine('a&&b||c;d'), {
    lists: [
      { connector: null, pipeline: [command('a')] },
      { connector: '&&', pipeline: [command('b')] },
      { connector: '||', pipeline: [command('c')] },
      { connector: ';', pipeline: [command('d')] },
    ],
  });
  assert.deepStrictEqual(parseCommandLine('a|b&&c|d'), {
    lists: [
      { connector: null, pipeline: [command('a'), command('b')] },
      { connector: '&&', pipeline: [command('c'), command('d')] },
    ],
  });

  single('a>b', ['a'], [redir(1, '>', 'b')]);
  single('a>>b', ['a'], [redir(1, '>>', 'b')]);
  single('a<b', ['a'], [redir(0, '<', 'b')]);
  single('a 2>b', ['a'], [redir(2, '>', 'b')]);
  single('a 2>>b', ['a'], [redir(2, '>>', 'b')]);
  single('sort<in>out', ['sort'], [redir(0, '<', 'in'), redir(1, '>', 'out')]);
});

test('an fd prefix binds only at token start and directly to the redirect', () => {
  single('echo a2>b', ['echo', 'a2'], [redir(1, '>', 'b')]);
  single('echo 2foo>out', ['echo', '2foo'], [redir(1, '>', 'out')]);
  single('echo "2">out', ['echo', '2'], [redir(1, '>', 'out')]);
  single('echo \\2>out', ['echo', '2'], [redir(1, '>', 'out')]);
  single('echo 2 > out', ['echo', '2'], [redir(1, '>', 'out')]);
});

test('quoted operators, spaces and hashes remain literal word content', () => {
  single(
    "echo \"a | b\" 'c&&d' \"x;y\" '>' '<' \"2>\" 'hash#tag'",
    ['echo', 'a | b', 'c&&d', 'x;y', '>', '<', '2>', 'hash#tag'],
  );
  assert.deepStrictEqual(parseCommandLine('echo "a|b"|cat'), {
    lists: [{ connector: null, pipeline: [command('echo', 'a|b'), command('cat')] }],
  });
  single('echo "a > b"', ['echo', 'a > b']);
  single("echo '&& || ; |'", ['echo', '&& || ; |']);
});

test('empty quotes create empty words and adjacent quoted segments concatenate', () => {
  single('printf ""', ['printf', '']);
  single("printf ''", ['printf', '']);
  single("printf \"\" '' a\"\"b \"x\"'y'", ['printf', '', '', 'ab', 'xy']);
  single("echo \"a b\"''", ['echo', 'a b']);
  single('echo pre" mid "post', ['echo', 'pre mid post']);
  single("\"\" ''", ['', '']);
});

test('backslash escapes whitespace and metacharacters outside quotes', () => {
  single('echo a\\ b', ['echo', 'a b']);
  single('echo a\\|b c\\&\\&d e\\;\\f g\\>h i\\<j k\\#l', ['echo', 'a|b', 'c&&d', 'e;f', 'g>h', 'i<j', 'k#l']);
  single("echo don\\'t", ['echo', "don't"]);
  single('echo one\\\\two', ['echo', 'one\\two']);
});

test('double quotes honour backslash escapes without expanding variables', () => {
  single('echo "a \\"quote\\" and a \\\\ slash"', ['echo', 'a "quote" and a \\ slash']);
  single('echo "keep \\n literal"', ['echo', 'keep \\n literal']);
  single('echo "literal \\$HOME"', ['echo', 'literal $HOME']);
  single('echo "a\\"b"', ['echo', 'a"b']);
  single('echo "a\\qb"', ['echo', 'a\\qb']);
});

test('single quotes are fully literal and no expansion happens here', () => {
  single("echo 'a\\b'", ['echo', 'a\\b']);
  single("echo 'say \"hi\"'", ['echo', 'say "hi"']);
  single("echo $HOME '$HOME' \"$USER\" ~ ~/x", ['echo', '$HOME', '$HOME', '$USER', '~', '~/x']);
  single("echo '$(rm -rf /)'", ['echo', '$(rm -rf /)']);
});

test('comments start at a word boundary and run to the end of the line', () => {
  assert.deepStrictEqual(parseCommandLine('echo hi # | rm -rf / && evil'), {
    lists: [{ connector: null, pipeline: [command('echo', 'hi')] }],
  });
  single('echo foo#bar', ['echo', 'foo#bar']);
  single('echo "a # b" x # trailing', ['echo', 'a # b', 'x']);
  single('echo \\#hash', ['echo', '#hash']);
  single("echo '#' \"#\" x", ['echo', '#', '#', 'x']);
  single('echo "" # comment', ['echo', '']);
  assert.deepStrictEqual(parseCommandLine('echo a#b c # d "unterminated'), {
    lists: [{ connector: null, pipeline: [command('echo', 'a#b', 'c')] }],
  });
});

test('redirections attach to the surrounding command in source order', () => {
  assert.deepStrictEqual(
    parseCommandLine('cat < in.txt > out.txt 2>> err.log 2> other.log >> append.log'),
    {
      lists: [{
        connector: null,
        pipeline: [{
          argv: ['cat'],
          redirects: [
            redir(0, '<', 'in.txt'),
            redir(1, '>', 'out.txt'),
            redir(2, '>>', 'err.log'),
            redir(2, '>', 'other.log'),
            redir(1, '>>', 'append.log'),
          ],
        }],
      }],
    },
  );
  single('>out echo hi', ['echo', 'hi'], [redir(1, '>', 'out')]);
  single('echo >out hi 2>err', ['echo', 'hi'], [redir(1, '>', 'out'), redir(2, '>', 'err')]);
  single('echo hi 2>>err', ['echo', 'hi'], [redir(2, '>>', 'err')]);
  single('echo >>out', ['echo'], [redir(1, '>>', 'out')]);
  single('echo <in', ['echo'], [redir(0, '<', 'in')]);
});

test('redirections stay attached to their own pipeline stage', () => {
  assert.deepStrictEqual(parseCommandLine('cat < in | grep x > out 2> err'), {
    lists: [{
      connector: null,
      pipeline: [
        { argv: ['cat'], redirects: [redir(0, '<', 'in')] },
        { argv: ['grep', 'x'], redirects: [redir(1, '>', 'out'), redir(2, '>', 'err')] },
      ],
    }],
  });
});

test('redirect targets use the same quoting and concatenation rules', () => {
  single('echo hi 2> "err file.log"', ['echo', 'hi'], [redir(2, '>', 'err file.log')]);
  single("echo hi >'my file.txt'", ['echo', 'hi'], [redir(1, '>', 'my file.txt')]);
  single('echo hi > a""b', ['echo', 'hi'], [redir(1, '>', 'ab')]);
  single('echo hi > "a>b"', ['echo', 'hi'], [redir(1, '>', 'a>b')]);
});

test('a command made only of redirects has an empty argv', () => {
  single('> out.txt', [], [redir(1, '>', 'out.txt')]);
  single('2> err 2>> more', [], [redir(2, '>', 'err'), redir(2, '>>', 'more')]);
});

test('a trailing semicolon is accepted, but a repeated separator is not', () => {
  single('ls;', ['ls']);
  single('ls ; # done', ['ls']);
  single('ls;#done', ['ls']);
  assert.deepStrictEqual(parseCommandLine('a; b;'), {
    lists: [
      { connector: null, pipeline: [command('a')] },
      { connector: ';', pipeline: [command('b')] },
    ],
  });
  expectSyntaxError('a ; ; b', /Expected a command after ';'/, 4);
  expectSyntaxError('a ;; b', /Unknown operator ';;'/, 2);
});

test('unterminated quotes and trailing escapes throw ShellSyntaxError with a reason', () => {
  expectSyntaxError('echo "abc', /Unterminated double quote/, 5);
  expectSyntaxError("echo 'abc", /Unterminated single quote/, 5);
  expectSyntaxError('echo "abc\\"', /Unterminated double quote/, 5);
  expectSyntaxError('echo abc\\', /trailing backslash/i, 8);
  expectSyntaxError('echo \\', /trailing backslash/i, 5);
  expectSyntaxError('echo "abc', /started at position 5/);
});

test('unknown operators throw ShellSyntaxError naming the operator', () => {
  const cases = [
    ['a & b', '&'],
    ['a &&& b', '&&&'],
    ['a ||| b', '|||'],
    ['a ;; b', ';;'],
    ['a << b', '<<'],
    ['a >& b', '>&'],
    ['a |& b', '|&'],
    ['a &> b', '&>'],
    ['a >>> b', '>>>'],
    ['echo hi 2>&1', '2>&'],
  ];
  for (const [line, label] of cases) {
    const error = expectSyntaxError(line, /Unknown operator/);
    assert.ok(
      error.message.includes("Unknown operator '" + label + "'"),
      line + ' -> ' + error.message,
    );
  }
  assert.throws(() => tokenize('a & b'), ShellSyntaxError);
  assert.throws(() => tokenize('echo "oops'), ShellSyntaxError);
});

test('a redirect without a following word target is a syntax error', () => {
  const cases = [
    ['ls >', '>', 3],
    ['ls >>', '>>', 3],
    ['ls <', '<', 3],
    ['ls 2>', '2>', 3],
    ['ls 2>>', '2>>', 3],
    ['>', '>', 0],
  ];
  for (const [line, label, position] of cases) {
    const error = expectSyntaxError(line, /Missing redirect target/, position);
    assert.ok(
      error.message.includes("Missing redirect target after '" + label + "' at end of line"),
      line + ' -> ' + error.message,
    );
  }
  let error = expectSyntaxError('ls > | cat', /Missing redirect target/, 3);
  assert.ok(error.message.includes("after '>'"));
  assert.ok(error.message.includes("operator '|'"));
  error = expectSyntaxError('ls >> && cat', /Missing redirect target/, 3);
  assert.ok(error.message.includes("after '>>'"));
  error = expectSyntaxError('ls > < in', /Missing redirect target/, 3);
  assert.ok(error.message.includes("redirect '<'"));
});

test('missing commands around pipes and connectors throw clear errors', () => {
  expectSyntaxError('| ls', /expected a command/i, 0);
  expectSyntaxError('; ls', /expected a command/i, 0);
  expectSyntaxError('&& ls', /expected a command/i, 0);
  expectSyntaxError('ls |', /Expected a command after '\|' at end of line/, 3);
  expectSyntaxError('ls &&', /Expected a command after '&&' at end of line/, 3);
  expectSyntaxError('ls ||', /Expected a command after '\|\|' at end of line/, 3);
  expectSyntaxError('ls | | cat', /Expected a command after '\|' but found operator '\|'/, 5);
  expectSyntaxError('ls && || cat', /Expected a command after '&&' but found operator '\|\|'/, 6);
  expectSyntaxError('ls ; ; cat', /Expected a command after ';' but found operator ';'/, 5);
  expectSyntaxError('ls && ;', /Expected a command after '&&' but found operator ';'/, 6);
  expectSyntaxError('ls | ;', /Expected a command after '\|' but found operator ';'/, 5);
});

test('tokenize returns word, operator and redirect tokens with positions', () => {
  const tokens = tokenize('ls -l "a b"|grep 2>>err # tail');
  const simplified = tokens.map((token) => {
    if (token.type === 'word') return { type: token.type, value: token.value };
    if (token.type === 'operator') return { type: token.type, value: token.value };
    return { type: token.type, fd: token.fd, op: token.op };
  });
  assert.deepStrictEqual(simplified, [
    { type: 'word', value: 'ls' },
    { type: 'word', value: '-l' },
    { type: 'word', value: 'a b' },
    { type: 'operator', value: '|' },
    { type: 'word', value: 'grep' },
    { type: 'redirect', fd: 2, op: '>>' },
    { type: 'word', value: 'err' },
  ]);
  assert.deepStrictEqual(tokens.map((token) => token.position), [0, 3, 6, 11, 12, 17, 20]);
  assert.deepStrictEqual(tokenize('echo ""').at(-1), { type: 'word', value: '', position: 5 });
  assert.deepStrictEqual(tokenize('a|b'), [
    { type: 'word', value: 'a', position: 0 },
    { type: 'operator', value: '|', position: 1 },
    { type: 'word', value: 'b', position: 2 },
  ]);
});

test('a backslash-newline inside double quotes is a line continuation', () => {
  single('echo "a\\\nb"', ['echo', 'ab']);
  single('echo "a\\\r\nb"', ['echo', 'ab']);
  single('echo "a\\\nb c"', ['echo', 'ab c']);
});

test('an fd prefix must be a safe integer', () => {
  expectSyntaxError('echo 999999999999999999999>out', /Invalid file descriptor/, 5);
});

test('tokenize rejects non-string input', () => {
  assert.throws(() => tokenize(undefined), TypeError);
  assert.throws(() => tokenize(null), TypeError);
  assert.throws(() => parseCommandLine(null), TypeError);
});
