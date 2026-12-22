// Reads a shell command line far enough for `bridge-guard.mjs` to tell which
// script files it runs: simple commands (nested ones included), the variables
// set on the same line, and what a word becomes once they are filled in.
//
// Not a shell. What cannot be told from the text (`$(…)`, `$1`, a variable set
// elsewhere) comes back as `UNKNOWN` inside the word, so the caller can see
// that it does not know instead of looking at a wrong path.

import { statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';

/** Stands in an expanded word for text only the shell will know. */
export const UNKNOWN = '\u0000';

const MAX_COMBINATIONS = 64;
const MAX_DIRS = 16;
const NAME = /^[A-Za-z_]\w*/;
const POSITIONAL = /^(?:\d+|@)$/;
const ASSIGNMENT = /^([A-Za-z_]\w*)(?:\[[^\]]*\])?\+?=/;

/** End of a `"…"` whose opening quote is at `at`, `$(…)` inside it included. */
function endOfDouble(text, at) {
  for (let i = at + 1; i < text.length; i++) {
    if (text[i] === '\\') i++;
    else if (text[i] === '"') return i;
    else if (text[i] === '$' && text[i + 1] === '(') i = endOfParens(text, i + 1);
    else if (text[i] === '`') i = endOfBacktick(text, i);
  }
  return text.length;
}

/** End of the `(…)` whose opening parenthesis is at `at`. */
function endOfParens(text, at) {
  let depth = 0;
  for (let i = at; i < text.length; i++) {
    const c = text[i];
    if (c === '\\') i++;
    else if (c === "'") i = endOfSingle(text, i);
    else if (c === '"') i = endOfDouble(text, i);
    else if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return i;
  }
  return text.length;
}

function endOfSingle(text, at) {
  const close = text.indexOf("'", at + 1);
  return close === -1 ? text.length : close;
}

function endOfBacktick(text, at) {
  for (let i = at + 1; i < text.length; i++) {
    if (text[i] === '\\') i++;
    else if (text[i] === '`') return i;
  }
  return text.length;
}

function endOfBraces(text, at) {
  let depth = 0;
  for (let i = at; i < text.length; i++) {
    const c = text[i];
    if (c === '\\') i++;
    else if (c === "'") i = endOfSingle(text, i);
    else if (c === '"') i = endOfDouble(text, i);
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return i;
  }
  return text.length;
}

/** Texts of the command substitutions inside a double-quoted or plain word. */
function substitutions(raw) {
  const found = [];
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (c === '\\') i++;
    else if (c === "'") i = endOfSingle(raw, i);
    else if (c === '"') {
      const end = endOfDouble(raw, i);
      found.push(...inDouble(raw.slice(i + 1, end)));
      i = end;
    } else if (c === '`') {
      const end = endOfBacktick(raw, i);
      found.push(raw.slice(i + 1, end));
      i = end;
    } else if ((c === '$' || c === '<' || c === '>') && raw[i + 1] === '(') {
      const end = endOfParens(raw, i + 1);
      if (raw[i + 2] !== '(') found.push(raw.slice(i + 2, end));
      i = end;
    }
  }
  return found;
}

/** The same inside double quotes, where `'` is an ordinary character. */
function inDouble(text) {
  const found = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\') i++;
    else if (text[i] === '`') {
      const end = endOfBacktick(text, i);
      found.push(text.slice(i + 1, end));
      i = end;
    } else if (text[i] === '$' && text[i + 1] === '(') {
      const end = endOfParens(text, i + 1);
      if (text[i + 2] !== '(') found.push(text.slice(i + 2, end));
      i = end;
    }
  }
  return found;
}

/**
 * The simple commands of `text`, in the order they start, as
 *   { words: [raw], redirects: [{ op, target }], piped, enter, leave }
 * `piped`: its input is the command before it. `enter` / `leave`: subshells
 * opened before it and closed after it (their `cd` ends with them). Commands
 * in `$(…)`, backticks and `<(…)` come just before the one holding them, as a
 * subshell of their own. Heredoc bodies must be gone already.
 */
export function simpleCommands(text) {
  const out = [];
  let current = null;
  let enter = 0;
  let piped = false;
  const functions = new Set();
  const open = () => (current ??= { words: [], redirects: [], piped, enter: 0, leave: 0 });
  const close = () => {
    if (current && (current.words.length > 0 || current.redirects.length > 0)) {
      current.enter = enter;
      enter = 0;
      for (const raw of [...current.words, ...current.redirects.map((r) => r.target)]) {
        for (const inner of substitutions(raw)) {
          const nested = simpleCommands(inner);
          for (const name of nested.functions) functions.add(name);
          if (nested.commands.length === 0) continue;
          nested.commands[0].enter++;
          nested.commands[nested.commands.length - 1].leave++;
          out.push(...nested.commands);
        }
      }
      out.push(current);
    }
    current = null;
    piped = false;
  };
  for (let i = 0; i < text.length; ) {
    const c = text[i];
    if (c === ' ' || c === '\t' || c === '\r') {
      i++;
    } else if (c === '\\' && text[i + 1] === '\n') {
      i += 2;
    } else if (c === '#') {
      const end = text.indexOf('\n', i);
      i = end === -1 ? text.length : end;
    } else if (c === '\n' || c === ';') {
      close();
      i++;
    } else if (c === '|' || (c === '&' && text[i + 1] !== '>')) {
      close();
      // `a | b`, `a |& b`; `a || b` and `a && b` pass no output on.
      piped = c === '|' && text[i + 1] !== '|';
      i += text[i + 1] === c || text.startsWith('|&', i) ? 2 : 1;
    } else if (c === '(') {
      const name = current?.words.length ? current.words[current.words.length - 1] : '';
      if (text[i + 1] === ')' && NAME.test(name)) {
        // `name() { …`: the body's commands follow; the header runs nothing.
        functions.add(name);
        current = null;
        i += 2;
      } else {
        close();
        enter++;
        i++;
      }
    } else if (c === ')') {
      close();
      if (out.length > 0) out[out.length - 1].leave++;
      i++;
    } else if (/[<>]/.test(c) && text[i + 1] !== '(' || (c === '&' && text[i + 1] === '>')) {
      let op = '';
      while (i < text.length && /[<>&|]/.test(text[i]) && op.length < 3) op += text[i++];
      if (op.startsWith('<<') && text[i] === '-') i++;
      while (text[i] === ' ' || text[i] === '\t') i++;
      const end = endOfWord(text, i);
      open().redirects.push({ op, target: text.slice(i, end) });
      i = end;
    } else {
      const end = endOfWord(text, i);
      const raw = text.slice(i, end);
      i = end > i ? end : i + 1;
      // `2>file`: the digit belongs to the redirection.
      if (/^\d+$/.test(raw) && /[<>]/.test(text[i] ?? '')) continue;
      const command = open();
      // `a=(x y)`: an array, kept as one word.
      if (ASSIGNMENT.test(raw) && raw.endsWith('=') && text[i] === '(') {
        const stop = endOfParens(text, i);
        command.words.push(raw + text.slice(i, stop + 1));
        i = stop + 1;
        continue;
      }
      if (command.words.length === 1 && command.words[0] === 'function') {
        functions.add(raw);
        current = null;
        continue;
      }
      command.words.push(raw);
      // `{`, `then`, `do` … only stand in front of a command.
      if (command.words.length === 1 && KEYWORDS.has(raw)) command.words.pop();
    }
  }
  close();
  if (enter > 0 && out.length > 0) out[out.length - 1].leave += enter;
  return { commands: out, functions };
}

const KEYWORDS = new Set(['{', '}', '!', 'then', 'do', 'else', 'elif', 'if', 'while', 'until', 'fi', 'done', 'esac', 'time', '[[']);

function endOfWord(text, from) {
  for (let i = from; i < text.length; i++) {
    const c = text[i];
    if (c === '\\') i++;
    else if (c === "'") i = endOfSingle(text, i);
    else if (c === '"') i = endOfDouble(text, i);
    else if (c === '`') i = endOfBacktick(text, i);
    else if (c === '$' && text[i + 1] === '{') i = endOfBraces(text, i + 1);
    else if ('$<>'.includes(c) && text[i + 1] === '(') i = endOfParens(text, i + 1);
    else if (/[\s;|&()<>]/.test(c)) return i;
  }
  return text.length;
}

/**
 * The text of a word with quotes taken off and variables filled in by
 * `lookup(name)` (undefined: not known). `split` tells where unquoted
 * variables brought in blanks, i.e. where the shell may see several words.
 */
export function expandWord(raw, lookup) {
  let text = '';
  let split = false;
  const value = (name, quoted, fallback) => {
    const found = lookup(name) ?? fallback ?? UNKNOWN;
    if (!quoted && /\s/.test(found)) split = true;
    return found;
  };
  const dollar = (s, i, quoted) => {
    const next = s[i + 1];
    if (next === '(') return [UNKNOWN, endOfParens(s, i + 1)];
    if (next === '{') {
      const end = endOfBraces(s, i + 1);
      const inner = s.slice(i + 2, end);
      const name = inner.match(NAME)?.[0] ?? inner.match(POSITIONAL)?.[0];
      if (name && inner === name) return [value(name, quoted), end];
      // `${S:-default}`: the variable if set, else the default.
      const rest = name ? inner.slice(name.length).match(/^:?[-=]([\s\S]*)$/) : null;
      if (rest) return [value(name, quoted, expandWord(rest[1], lookup).text), end];
      return [UNKNOWN, end];
    }
    const name = s.slice(i + 1).match(NAME)?.[0];
    if (name) return [value(name, quoted), i + name.length];
    if (next === '@' || next === '*') {
      // Several words even in quotes, as `"$@"` is.
      split = true;
      return [lookup('@') ?? UNKNOWN, i + 1];
    }
    if (/\d/.test(next ?? '')) return [value(next, quoted), i + 1];
    if (/[#?!$-]/.test(next ?? '')) return [UNKNOWN, i + 1];
    return ['$', i];
  };
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (c === '\\') {
      if (raw[i + 1] !== '\n') text += raw[i + 1] ?? '';
      i++;
    } else if (c === "'") {
      const end = endOfSingle(raw, i);
      text += raw.slice(i + 1, end);
      i = end;
    } else if (c === '"') {
      const end = endOfDouble(raw, i);
      const body = raw.slice(i + 1, end);
      for (let k = 0; k < body.length; k++) {
        if (body[k] === '\\' && /["\\$`\n]/.test(body[k + 1] ?? '')) text += body[++k] === '\n' ? '' : body[k];
        else if (body[k] === '`') {
          text += UNKNOWN;
          k = endOfBacktick(body, k);
        } else if (body[k] === '$') {
          const [got, at] = dollar(body, k, true);
          text += got;
          k = at;
        } else text += body[k];
      }
      i = end;
    } else if (c === '`') {
      text += UNKNOWN;
      i = endOfBacktick(raw, i);
    } else if (c === '$' && raw[i + 1] === "'") {
      const end = endOfSingle(raw, i + 1);
      text += raw.slice(i + 2, end);
      i = end;
    } else if (c === '$') {
      const [got, at] = dollar(raw, i, false);
      text += got;
      i = at;
    } else if ((c === '<' || c === '>') && raw[i + 1] === '(') {
      text += UNKNOWN;
      i = endOfParens(raw, i + 1);
    } else text += c;
  }
  return { text, split };
}

/**
 * Every value a variable is given anywhere on the line (`Map` of name →
 * `Set`): order and conditions are not followed, all of them count.
 */
export function lineVariables(commands, inherited = () => undefined) {
  const vars = new Map();
  const add = (name, value) => vars.set(name, (vars.get(name) ?? new Set()).add(value));
  for (const { words } of commands) {
    if (words[0] === 'for' && words[2] === 'in') {
      for (const raw of words.slice(3)) for (const v of expansions([raw], vars, inherited)) v.forEach((x) => add(words[1], x));
      continue;
    }
    if (['read', 'mapfile', 'readarray', 'getopts', 'select'].includes(words[0])) {
      for (const raw of words.slice(1)) if (NAME.test(raw)) add(raw, UNKNOWN);
      continue;
    }
    for (const raw of words) {
      const name = raw.match(ASSIGNMENT);
      if (!name) continue;
      const rest = raw.slice(name[0].length);
      if (rest.startsWith('(')) {
        const items = simpleCommands(rest.slice(1, -1)).commands.flatMap((c) => c.words);
        for (const item of items) for (const v of expansions([item], vars, inherited)) v.forEach((x) => add(name[1], x));
        continue;
      }
      const appended = name[0].endsWith('+=');
      const before = appended ? [...(vars.get(name[1]) ?? [''])] : [''];
      for (const v of expansions([rest], vars, inherited, false)) for (const b of before) add(name[1], b + v[0]);
    }
  }
  return vars;
}

/**
 * The words `raws` may become: one list per combination of the values their
 * variables have. Too many combinations count as unknown.
 */
export function expansions(raws, vars, inherited = () => undefined, split = true) {
  const names = [...new Set([...raws.join(' ').matchAll(/\$\{?([A-Za-z_]\w*|\d+|[@*])/g)].map((m) => (m[1] === '*' ? '@' : m[1])))].filter((n) => vars.has(n));
  let bindings = [new Map()];
  for (const name of names) {
    const values = [...vars.get(name)];
    bindings =
      bindings.length * values.length > MAX_COMBINATIONS
        ? bindings.map((b) => new Map(b).set(name, UNKNOWN))
        : bindings.flatMap((b) => values.map((v) => new Map(b).set(name, v)));
  }
  return bindings.map((b) =>
    raws.flatMap((raw) => {
      const word = expandWord(raw, (n) => (b.has(n) ? b.get(n) : inherited(n)));
      return split && word.split ? word.text.split(/\s+/).filter(Boolean) : [word.text];
    }),
  );
}

/**
 * `$1`, `$2` … `$@` of a script or function called with `args`, added to
 * `vars`. `shift` may have moved them, so each may be any later argument.
 */
export function withArguments(vars, args) {
  const add = (name, value) => vars.set(name, (vars.get(name) ?? new Set()).add(value));
  args.slice(0, MAX_DIRS).forEach((_arg, at) => {
    for (const later of args.slice(at, MAX_DIRS)) add(String(at + 1), later);
    add('@', args.slice(at).join(' '));
  });
  return vars;
}

/** Where the shell may be after `cd` / `pushd` with these (expanded) words; null: not a `cd`. */
export function afterCd(lists, dirs) {
  if (!lists.some((w) => w[0] === 'cd' || w[0] === 'pushd')) return null;
  const next = new Set();
  for (const words of lists) {
    const args = words.slice(1);
    while (/^-(?:-|[PLe@]+)$/.test(args[0] ?? '')) if (args.shift() === '--') break;
    const target = args[0];
    for (const dir of dirs) {
      if (target === undefined) next.add(dir);
      else if (target === '-' || target.includes(UNKNOWN) || /[*?[]/.test(target)) next.add(UNKNOWN);
      else if (dir === UNKNOWN && !isAbsolute(target)) next.add(UNKNOWN);
      else {
        const to = isAbsolute(target) ? resolve(target) : resolve(dir, target);
        next.add(to);
        // A `cd` that fails leaves the shell where it was.
        if (!isDirectory(to)) next.add(dir);
      }
    }
  }
  return next.size > MAX_DIRS ? [UNKNOWN] : [...next];
}

function isDirectory(path) {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}
