#!/usr/bin/env node
// Claude Code PreToolUse hook that lark-channel-bridge installs on runs started
// by someone other than the bot owner. Two fences:
//
// 1. Owner-only areas (`rules`): the bridge CLI and launchd, the bridge's
//    source and private data, and writes into the agent's own instructions,
//    memory and skills.
// 2. File scope: inside the owner's home, only `allowedRoots` (the projects
//    opened to others, the run's workspace, skills, attachments) may be read
//    or written. Everything else under home is the owner's alone; paths
//    outside home (system dirs, /tmp) are not fenced. Read-only projects
//    (`access.guestReadOnlyRoots`) are allowed roots that also carry a
//    `write` rule: readable, but nothing may write into them.
//
// Config arrives in LARK_CHANNEL_GUARD as JSON:
//   { "home": "/Users/x",
//     "rules": [{ "path": "/abs", "bash": "any" | "write", "allow": ["regex"] }],
//     "allowedRoots": ["/abs", …], "allowPatterns": ["regex", …],
//     "deniedCommands": ["regex", …] }
// `deniedCommands` are owner-only commands of this deployment (GitHub CLI,
// Jira writes, device control …), from `access.guestDeniedCommands`.
//
// A restricted chat (`access.restrictedChats`) adds its own commands and
// paths for every run there, the owner's included, plus two keys:
//   "deniedContent": ["regex", …]  — also refused in what file tools write
//                                     and in the paths they touch
//   "refusal": "…"                  — the only answer to give when refused
//
// Two keys only shape the message of a refusal, so the agent can redo a read
// the right way instead of giving up:
//   "openDirs": [{ "path": "/abs", "readOnly": true }, …] — the places a
//                guessed path outside them is pointed back to
//   "notesPattern": "regex" — the knowledge notes tree, read by sub-path only
//
// "guestScripts": "/abs/guest-scripts.json" names the list of reviewed scripts
// opened to these runs by content hash (see `loadPins`). "reviewedScripts":
// "/abs/guest-reviewed.json" names the list that replaces "the same as
// upstream" in a workspace that pushes itself (see guest-reviewed.mjs).
//
// The run's own saved tool output (`~/.claude/projects/<p>/<session>/tool-results`,
// named by the hook's `session_id` and `transcript_path`) is always readable.
//
// Exit 2 with a reason on stderr blocks the call; Claude shows the reason to
// the model. String matching, not a sandbox: it stops the plain ways of doing
// it, and the agent is told the same rules in its system prompt.

import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { changedFile, contentHash, loadedBeside, loadReviewed, shadowingModule } from './guest-reviewed.mjs';
import { afterCd, expansions, lineVariables, simpleCommands, UNKNOWN, withArguments } from './guard-shell.mjs';

const CONTROL = /\blark-channel-bridge\b|\blaunchctl\b|bridge-restart-when-idle|bridge_watchdog/;
const WRITE_VERB =
  /^(?:sudo\s+)?(?:\w+=\S*\s+)*(?:cp|mv|rm|rmdir|ln|chmod|chown|touch|mkdir|install|truncate|rsync|unlink|tee|patch|git|dd)\b/;
// Git subcommands that only read the repository, so read-only projects
// (`access.guestReadOnlyRoots`) can still be browsed with git.
const GIT_PREFIX =
  /^(?:sudo\s+)?(?:\w+=\S*\s+)*git\s+(?:(?:-C|-c)\s+\S+\s+|--no-pager\s+|--(?:git-dir|work-tree)=\S+\s+)*/;
const GIT_READ = new RegExp(
  `${GIT_PREFIX.source}(?:log|show|diff|grep|blame|ls-files|ls-tree|cat-file|rev-parse|rev-list|describe|shortlog|merge-base|name-rev|status|count-objects|for-each-ref|show-ref|ls-remote|check-ignore|whatchanged|cherry|version)(?![\\w-])`,
);
// Subcommands that also have writing forms: only their listing forms read.
const GIT_CALL = new RegExp(`${GIT_PREFIX.source}([\\w-]+)(.*)$`);
const IN_PLACE = /\bsed\s+(?:-[a-zA-Z]*i|--in-place)|\bperl\s+-[a-zA-Z]*i/;
const RELATIVE_REDIRECT = /(?:^|[^<>&\d])>{1,2}\s*(?!\/|&|\$|~)\S/;
const BARE_CD = /(?:^|[;&|]\s*)cd\s*(?:$|[;&|])/;
const FILE_TOOLS = {
  Read: ['file_path'],
  Edit: ['file_path'],
  MultiEdit: ['file_path'],
  Write: ['file_path'],
  NotebookEdit: ['notebook_path'],
  Glob: ['path', 'pattern'],
  Grep: ['path', 'glob'],
};
const WRITING_TOOLS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit']);

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalize(command, home) {
  return command
    .replace(/\$\{HOME\}|\$HOME\b/g, home)
    .replace(/(^|[\s'"=:(])~(?=\/|$|\s)/g, `$1${home}`);
}

function within(path, root) {
  return path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
}

/** Is `path` (absolute, resolved) open to a run the owner didn't start? */
function inScope(path, cfg) {
  const home = cfg.home;
  // Outside home: system dirs, /tmp, mounted volumes — not the owner's files.
  // Home itself and its ancestors ("/", "/Users") would expose all of it.
  if (!within(path, home) && !within(home, path)) return true;
  if ((cfg.allowedRoots ?? []).some((root) => within(path, root))) return true;
  return (cfg.allowPatterns ?? []).some((re) => new RegExp(`^${re}`).test(path));
}

// Commands that walk or read whatever path they are given: a bare `/` after
// one of these really means the whole disk (`find / -name`, `grep -r x /`).
const PATH_WALKER =
  /^(?:find|ls|du|tree|cd|pushd|cat|less|more|head|tail|grep|egrep|fgrep|rg|ag|ack|fd|locate|mdfind|tar|zip|rsync|scp|cp|mv|rm|chmod|chown|stat|file|open|xargs|wc|strings|sort|diff)$/;

// A character that can continue a path name: `/a/b` is not `/a/b-c`.
const PATH_CHAR = /[^\s'"`;|&()<>]/;
const APART = /[\s;|&()]/;
// String functions of the usual script languages and jq, called on text.
const STRING_OP =
  /\b(?:r?split|splits|join|replace(?:All)?|[lr]?strip|trim|starts?[wW]ith|ends?[wW]ith|includes|(?:last)?[iI]ndexOf|r?partition|count|r?find|r?index|remove(?:prefix|suffix)|[lr]trimstr|g?sub|test|match)\s*\(\s*$/;

/**
 * A run of slashes is the root directory only when it stands as a word of its
 * own (bare, or quoted as a whole: `ls "/"`) after a command that takes paths.
 * Glued to other text it is code or a regex — `split("/")`, awk's
 * `/a/,/<\/b>/`, sed's `s/a/b/` — and standing alone without such a command it
 * is prose or an operator ("SEA / EUR", jq's `a // b`).
 */
function isRootWord(cmd, start, end) {
  let s = start;
  let e = end;
  const quote = cmd[s - 1];
  const quoted = (quote === "'" || quote === '"') && cmd[e] === quote;
  if (quoted) {
    s--;
    e++;
    // A quoted "/" in code: text handled by a string function is no place
    // (`.split("/")`, `"/".join`); anywhere else it is an argument that may
    // well be the root (`os.walk('/')`).
    const before = cmd.slice(0, s);
    if (STRING_OP.test(before) || cmd[e] === '.') return false;
    if (/[(,=[{:]\s*$/.test(before)) return true;
  }
  const apart = (c) => c === undefined || (quoted ? /[\s;|&]/ : APART).test(c);
  if (!apart(cmd[s - 1]) || !apart(cmd[e])) return false;
  const segment = cmd.slice(0, s).split(/&&|\|\||;|\||\n/).pop() ?? '';
  return segment
    .split(/\s+/)
    .map((w) => w.replace(/^[\s'"`({[$]+/, '').split('/').pop() ?? '')
    .some((w) => PATH_WALKER.test(w));
}

/** Path-like words of a shell command, resolved against `cwd`. */
function commandPaths(cmd, cwd) {
  const out = [];
  for (const m of cmd.matchAll(/[^\s;|&<>()'"`=,]+/g)) {
    const token = m[0].replace(/^[{[]+|[}\],:]+$/g, '');
    if (!token || /^[a-z][a-z0-9+.-]*:\/\//i.test(token)) continue;
    if (!(token.startsWith('/') || token.startsWith('.') || token.includes('/'))) continue;
    if (token.startsWith('-')) continue;
    if (/^\/+$/.test(m[0]) && !isRootWord(cmd, m.index, m.index + m[0].length)) continue;
    out.push(isAbsolute(token) ? resolve(token) : resolve(cwd, token));
  }
  return out;
}

/**
 * Where `segment` names `rule.path` outside its allowed sub-paths: the text
 * from that mention on, or null. A longer name that only starts the same
 * (`~/.lark-channel-workspaces` for `~/.lark-channel`) is another place.
 */
function mentioned(segment, rule) {
  for (let from = 0; ; ) {
    const at = segment.indexOf(rule.path, from);
    if (at === -1) return null;
    from = at + rule.path.length;
    const next = segment[from];
    if (next !== undefined && next !== '/' && PATH_CHAR.test(next)) continue;
    const rest = segment.slice(at);
    if (!(rule.allow ?? []).some((re) => new RegExp(`^${re}`).test(rest))) return rest;
  }
}

const BRANCH_WRITE_LONG = new Set([
  '--delete', '--move', '--copy', '--force', '--set-upstream-to', '--unset-upstream',
  '--edit-description', '--track', '--no-track', '--create-reflog', '--recurse-submodules',
]);
const TAG_WRITE_LONG = new Set([
  '--annotate', '--sign', '--local-user', '--force', '--delete', '--message', '--file', '--edit', '--create-reflog',
]);
const LISTING_FILTERS = new Set(['--contains', '--no-contains', '--merged', '--no-merged', '--points-at']);
const LISTING_VALUES = new Set([...LISTING_FILTERS, '--sort', '--format', '--column', '--color']);

/**
 * `git branch` / `git tag` read only when they list: no writing flag, and no
 * name unless a listing flag (`--list`, `--contains` …) makes it a pattern.
 */
function isRefListing(words, writeLong, writeShort) {
  let listing = false;
  let names = 0;
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (w.startsWith('--')) {
      const name = w.split('=')[0];
      if (writeLong.has(name)) return false;
      if (name === '--list' || LISTING_FILTERS.has(name)) listing = true;
      if (LISTING_VALUES.has(name) && !w.includes('=')) i++;
    } else if (/^-[a-zA-Z]/.test(w)) {
      if (writeShort.test(w.slice(1))) return false;
      if (w.slice(1).includes('l')) listing = true;
    } else {
      names++;
    }
  }
  return names === 0 || listing;
}

/**
 * `git fetch` only moves remote-tracking refs and objects under `.git`; the
 * checkout, local branches and config stay as they are (主人 11-20：fetch 不算写).
 * Not plain: a refspec with `:` or `+` (writes local branches), `--refmap`,
 * `--set-upstream` (config), `--update-head-ok`, and `--upload-pack` (runs a command).
 */
function isPlainFetch(words) {
  return !words.some(
    (w) =>
      /^--(?:upload-pack|refmap|set-upstream|update-head-ok)(?:=|$)/.test(w) ||
      /^-[a-zA-Z]*u/.test(w) ||
      (!w.startsWith('-') && (w.includes(':') || w.startsWith('+')) && !/^[a-z][\w+.-]*:\/\//.test(w) && !/^[\w.-]+@[\w.-]+:/.test(w)),
  );
}

/**
 * `git clone` brings code in without touching anything that exists (主人
 * 11-20：pull / clone / fetch 这类更新代码的不拦，push 仍拦). Not plain: options
 * that run a command or plant hooks — `--upload-pack` / `-u`, `--template`,
 * `--config` / `-c` (core.sshCommand, core.fsmonitor …).
 */
function isPlainClone(words) {
  return !words.some(
    (w) => /^--(?:upload-pack|template|config)(?:=|$)/.test(w) || /^-[a-zA-Z]*[uc]/.test(w),
  );
}

/** Read-only (or update-only) forms of git subcommands that can also write. */
function isGitListing(sub, rest) {
  const words = rest
    .trim()
    .split(/\s+/)
    .filter((w) => w && !/^\d*[<>]/.test(w));
  const plain = words.filter((w) => !w.startsWith('-'));
  switch (sub) {
    case 'remote':
      if (plain[0] === 'update') return isPlainFetch(words.slice(words.indexOf('update') + 1));
      return plain.length === 0 || ['get-url', 'show'].includes(plain[0]);
    case 'fetch':
      return isPlainFetch(words);
    // Updates the checkout from its upstream; same unsafe options as fetch.
    case 'pull':
      return isPlainFetch(words);
    case 'clone':
      return isPlainClone(words);
    case 'stash':
      return ['list', 'show'].includes(plain[0]);
    case 'archive':
      // Only `-o` / `--output` writes a file; otherwise it goes to stdout.
      return !words.some((w) => /^(?:-o|--output(?:=.*)?)$/.test(w) || /^-o./.test(w));
    case 'worktree':
      return plain[0] === 'list';
    case 'submodule':
      return plain.length === 0 || ['status', 'update', 'init', 'sync'].includes(plain[0]);
    case 'reflog':
      return !['expire', 'delete', 'drop'].includes(plain[0]);
    case 'config': {
      const writing = words.some((w) =>
        /^(?:--(?:unset|unset-all|add|replace-all|edit|rename-section|remove-section)|-e)$/.test(w),
      );
      const reading =
        ['get', 'list'].includes(plain[0]) ||
        words.some((w) => /^(?:--(?:get|get-all|get-regexp|get-urlmatch|list)|-l)$/.test(w));
      return reading && !writing && !['set', 'unset', 'rename-section', 'remove-section', 'edit'].includes(plain[0]);
    }
    case 'branch':
      return isRefListing(words, BRANCH_WRITE_LONG, /[dDmMcCfut]/);
    case 'tag':
      return isRefListing(words, TAG_WRITE_LONG, /[asufdmFe]/);
    default:
      return false;
  }
}

function isGitRead(trimmed) {
  if (GIT_READ.test(trimmed)) return true;
  const call = trimmed.match(GIT_CALL);
  if (!call) return false;
  // `git -c core.sshCommand=… fetch` runs a command: updates only without `-c`.
  if (['fetch', 'remote', 'pull', 'clone', 'submodule'].includes(call[1]) && /\sgit\s+(?:\S+\s+)*?-c\s/.test(` ${trimmed.slice(0, trimmed.length - call[2].length)}`)) return false;
  return isGitListing(call[1], call[2]);
}

function isWriteVerb(trimmed) {
  return (WRITE_VERB.test(trimmed) && !isGitRead(trimmed)) || IN_PLACE.test(trimmed);
}

// What a search tool is looking for is text, not a place: `grep -n "a\|/Users"`
// names no path, and its `|` must not split the command either. The pattern
// word of grep-like tools is blanked before paths are looked for; a word that
// runs a command (`$(…)`, backticks, `<(…)`) is never blanked.
const SEARCH_TOOLS = {
  grep: { short: 'efmABCdD', long: ['--regexp', '--file', '--max-count', '--after-context', '--before-context', '--context', '--directories', '--devices', '--label', '--binary-files'] },
  rg: { short: 'efgtTmABCMjrEd', long: ['--regexp', '--file', '--glob', '--iglob', '--type', '--type-not', '--max-count', '--after-context', '--before-context', '--context', '--max-columns', '--threads', '--replace', '--encoding', '--max-depth', '--max-filesize', '--sort', '--sortr', '--color', '--colors', '--pre', '--pre-glob', '--type-add', '--path-separator', '--ignore-file'] },
  ag: { short: 'GABCmgp', long: ['--ignore', '--ignore-dir', '--depth', '--file-search-regex', '--context', '--after', '--before', '--max-count', '--path-to-ignore', '--pager'] },
  ack: { short: 'ABCm', long: ['--type', '--ignore-dir', '--ignore-file', '--match', '--output', '--max-count', '--context', '--after-context', '--before-context'] },
  'git grep': { short: 'efABCm', long: ['--regexp', '--file', '--max-depth', '--threads', '--max-count', '--context', '--after-context', '--before-context'] },
};
const SEARCH_ALIASES = { egrep: 'grep', fgrep: 'grep', zgrep: 'grep', ggrep: 'grep' };
const PATTERN_LONG = new Set(['--regexp', '--match']);
const PATTERN_FILE_LONG = new Set(['--file']);
const COMMAND_PREFIX = new Set(['sudo', 'command', 'nice', 'time', 'nohup', 'exec', 'then', 'do', 'else', 'elif', 'if', 'while', 'until', '!', '{']);
const XARGS_VALUE = 'IinPLsdEJRS';

/** Shell words of `cmd` with their spans, plus where each command starts. */
function shellWords(cmd) {
  const words = [];
  let word = null;
  let starts = true;
  let redirect = false;
  const end = (at) => {
    if (word) {
      word.end = at;
      if (redirect) redirect = false;
      else words.push(word);
    }
    word = null;
  };
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (ch === "'" || ch === '"') {
      word ??= { start: i, text: '', first: starts && ((starts = false), true) };
      const close = ch === "'" ? cmd.indexOf("'", i + 1) : closingDoubleQuote(cmd, i + 1);
      const stop = close === -1 ? cmd.length : close;
      word.text += cmd.slice(i + 1, stop).replace(/\\(["\\$`])/g, ch === '"' ? '$1' : '\\$1');
      word.raw = true;
      i = stop;
      continue;
    }
    if (ch === '\\' && i + 1 < cmd.length && cmd[i + 1] !== '\n') {
      word ??= { start: i, text: '', first: starts && ((starts = false), true) };
      word.text += cmd[i + 1];
      i++;
      continue;
    }
    if (/\s/.test(ch) || '|&;()<>'.includes(ch)) {
      end(i);
      if ((ch === '>' || ch === '<') && cmd[i + 1] !== '(') {
        // `2>/dev/null`, `>&2`, `< in.txt`: the target is not an argument.
        const last = words[words.length - 1];
        if (last && last.end === i && /^\d+$/.test(last.text)) words.pop();
        while (cmd[i + 1] === ch) i++;
        if (cmd[i + 1] === '&') {
          i++;
          while (/[\d-]/.test(cmd[i + 1] ?? '')) i++;
        } else {
          redirect = true;
        }
        continue;
      }
      if (ch !== ' ' && ch !== '\t') starts = true;
      continue;
    }
    word ??= { start: i, text: '', first: starts && ((starts = false), true) };
    word.text += ch;
  }
  end(cmd.length);
  return words;
}

function closingDoubleQuote(cmd, from) {
  for (let i = from; i < cmd.length; i++) {
    if (cmd[i] === '\\') i++;
    else if (cmd[i] === '"') return i;
  }
  return -1;
}

/** The words of `cmd` that are the pattern of a search tool. */
function searchPatterns(cmd) {
  const words = shellWords(cmd);
  const patterns = [];
  for (let i = 0; i < words.length; i++) {
    if (!words[i].first) continue;
    let j = i;
    // Commands are made of the words up to the next command start.
    let stop = j + 1;
    while (stop < words.length && !words[stop].first) stop++;
    while (j < stop && (/^[A-Za-z_]\w*=/.test(words[j].text) || COMMAND_PREFIX.has(words[j].text))) j++;
    if (words[j]?.text === 'xargs') {
      j++;
      while (j < stop && words[j].text.startsWith('-')) {
        const w = words[j].text;
        j += w.length === 2 && XARGS_VALUE.includes(w[1]) ? 2 : 1;
      }
    }
    if (j >= stop) continue;
    let tool = words[j].text.split('/').pop();
    tool = SEARCH_ALIASES[tool] ?? tool;
    if (tool === 'git') {
      j++;
      while (j < stop && /^(?:-C|-c)$/.test(words[j].text)) j += 2;
      while (j < stop && /^--(?:no-pager|git-dir=|work-tree=)/.test(words[j].text)) j++;
      if (words[j]?.text !== 'grep') continue;
      tool = 'git grep';
    }
    const spec = SEARCH_TOOLS[tool];
    if (!spec) continue;
    patterns.push(...patternWords(words.slice(j + 1, stop), spec));
  }
  return patterns;
}

function patternWords(args, spec) {
  const explicit = [];
  let fromFile = false;
  const positional = [];
  let options = true;
  for (let k = 0; k < args.length; k++) {
    const w = args[k].text;
    if (options && w === '--') {
      options = false;
    } else if (options && w.startsWith('--')) {
      const [name] = w.split('=');
      const inline = w.includes('=');
      if (PATTERN_LONG.has(name)) {
        if (inline) explicit.push(args[k]);
        else if (args[k + 1]) explicit.push(args[++k]);
      } else if (PATTERN_FILE_LONG.has(name)) {
        fromFile = true;
        if (!inline) k++;
      } else if (spec.long.includes(name) && !inline) {
        k++;
      }
    } else if (options && /^-[^-]/.test(w)) {
      for (let c = 1; c < w.length; c++) {
        if (!spec.short.includes(w[c])) continue;
        const attached = c + 1 < w.length;
        if (w[c] === 'e') {
          if (attached) explicit.push(args[k]);
          else if (args[k + 1]) explicit.push(args[++k]);
        } else {
          if (w[c] === 'f') fromFile = true;
          if (!attached) k++;
        }
        break;
      }
    } else {
      positional.push(args[k]);
    }
  }
  const found = explicit.length > 0 || fromFile ? explicit : positional.slice(0, 1);
  return found;
}

/**
 * Does a shell word run a command when expanded (`$(…)`, backticks, `<(…)`)?
 * Single-quoted text and backslash-escaped characters are literal.
 */
function runsCommand(raw) {
  // Inside double quotes `'` is an ordinary character and `$(…)` / backticks
  // still run, so quotes have to be tracked, not stripped by pattern.
  let quote = '';
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (quote === "'") {
      if (c === "'") quote = '';
      continue;
    }
    if (c === '\\') {
      i++;
      continue;
    }
    if (c === '`' || (c === '$' && raw[i + 1] === '(')) return true;
    if (quote === '"') {
      if (c === '"') quote = '';
      continue;
    }
    if (c === "'" || c === '"') quote = c;
    else if (c === '<' && raw[i + 1] === '(') return true;
  }
  return false;
}

const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'csh', 'tcsh', 'fish']);
// What `xargs` may run on a search's output without running the output itself.
const XARGS_READS = new Set([
  'grep', 'egrep', 'fgrep', 'zgrep', 'rg', 'ag', 'ack', 'wc', 'ls', 'cat', 'head', 'tail', 'file', 'stat',
  'du', 'basename', 'dirname', 'realpath', 'readlink', 'sort', 'uniq', 'jq', 'echo', 'printf', 'md5',
  'shasum', 'sha256sum', 'sha1sum', 'less', 'more', 'nl', 'od', 'xxd', 'hexdump', 'strings', 'diff',
]);
const XARGS_ARG_FLAGS = /^-[nIPLsEdJR]$/;

/** The words of a segment from its command word on (prefixes like `sudo -u x`, `env A=1` skipped). */
function commandWords(segment) {
  const words = segment.trim().replace(/^[({!\s]+/, '').split(/\s+/).filter(Boolean);
  let i = 0;
  for (;;) {
    const w = words[i];
    if (w === undefined) break;
    if (/^[A-Za-z_]\w*=/.test(w) || ['command', 'builtin', 'exec', 'nohup', 'time', 'nice'].includes(w)) {
      i++;
    } else if (w === 'sudo' || w === 'env') {
      i++;
      while (words[i]?.startsWith('-') || (w === 'env' && /^[A-Za-z_]\w*=/.test(words[i] ?? ''))) {
        if (w === 'sudo' && /^-[ugCghpUrt]$/.test(words[i])) i++;
        i++;
      }
    } else break;
  }
  return words.slice(i);
}

const base = (w) => (w ?? '').replace(/^['"]|['"]$/g, '').split('/').pop();

/**
 * Is the command's own output run (`grep -oh … f | sh`, `… | xargs sh -c`,
 * `$(grep …)` as a command, `eval "$(grep …)"`)? Then what a search "looks
 * for" may be the command itself. `cmd` has its search patterns blanked, so
 * a `|` or `sh` inside a pattern counts for nothing. A `$(…)` that is only
 * an argument (`cd $(git rev-parse …)`) runs no search output.
 */
function runsOutput(cmd) {
  const parts = cmd.split(/(\|\||&&|;|\||\n)/);
  for (let p = 0; p < parts.length; p += 2) {
    const segment = parts[p];
    const piped = parts[p - 1] === '|';
    const words = commandWords(segment);
    if (words.length === 0) continue;
    const verb = base(words[0]);
    // `$(grep …)`, `` `grep …` ``, `c=$(grep …); $c`: the command word is expanded text.
    if (/^["']?[$`]/.test(words[0])) return true;
    if (['eval', 'source', '.'].includes(verb) && runsCommand(segment)) return true;
    if (SHELLS.has(verb) && (piped || runsCommand(segment))) return true;
    if (verb === 'xargs' && piped) {
      let k = 1;
      while (words[k]?.startsWith('-')) k += XARGS_ARG_FLAGS.test(words[k]) ? 2 : 1;
      const run = base(words[k]);
      if (run && !XARGS_READS.has(run)) return true;
    }
  }
  return false;
}

/** `cmd` with the patterns of search tools blanked out (same length). */
function blankSearchPatterns(cmd) {
  let out = cmd;
  for (const w of searchPatterns(cmd)) {
    const raw = cmd.slice(w.start, w.end);
    if (runsCommand(raw)) continue;
    out = out.slice(0, w.start) + raw.replace(/[^\n]/g, ' ') + out.slice(w.end);
  }
  return out;
}

function writesInto(segment, rule) {
  const trimmed = segment.trim();
  if (isWriteVerb(trimmed)) return true;
  return new RegExp(`>{1,2}\\s*['"]?${escapeRe(rule.path)}(?![^/\\s'"\`;|&()<>])`).test(segment);
}

// Commands whose last argument is the only place they write to.
const DEST_LAST = new Set(['cp', 'rsync', 'install', 'ln', 'ditto', 'scp']);

/** The words a writing command acts on, as written (relative ones included). */
function writeArgs(trimmed) {
  const words = shellWords(trimmed).map((w) => w.text);
  let i = 0;
  while (i < words.length && (/^[A-Za-z_]\w*=/.test(words[i]) || words[i] === 'sudo')) i++;
  const verb = (words[i] ?? '').split('/').pop();
  const args = words.slice(i + 1).filter((w) => w && !w.startsWith('-'));
  // `ln -s /x` (one path) creates its link in the current directory.
  if (DEST_LAST.has(verb)) return args.length > 1 ? args.slice(-1) : [...args, '.'];
  return args;
}

/** The write-fenced place the shell is in when it reaches this segment, if any. */
function writeFence(here, cfg) {
  return (cfg.rules ?? []).find((rule) => rule.bash === 'write' && within(here, rule.path));
}

/** Does `trimmed`, run from inside `fence`, write into it? */
function writesFromInside(trimmed, here, fence) {
  if (RELATIVE_REDIRECT.test(trimmed)) return true;
  if (!isWriteVerb(trimmed)) return false;
  // Variables and globs may point anywhere: count them as writing here.
  return writeArgs(trimmed).some(
    (w) => /[$`*?[]/.test(w) || within(isAbsolute(w) ? resolve(w) : resolve(here, w), fence.path),
  );
}

// `cat > notes.md <<'EOF' … EOF` only writes its body to a file: the quoted
// delimiter turns off expansion and nothing runs it, so prose such as
// "SEA / EUR" in there is not a path. Bodies fed to anything else
// (`bash <<'EOF'`, `cat <<'EOF' | sh`) or left unquoted (`$(…)` expands) stay checked.
const HEREDOC = /^([^\n]*<<-?[ \t]*(['"])([A-Za-z_][\w-]*)\2[^\n]*)\n[\s\S]*?\n[ \t]*\3[ \t]*$/gm;

function isDataSink(header) {
  const segment = header.split(/&&|\|\||;/).find((s) => s.includes('<<')) ?? '';
  return /^\s*(?:cat|tee)\b/.test(segment) && !segment.includes('|');
}

function stripDataHeredocs(cmd) {
  return cmd.replace(HEREDOC, (whole, header) => (isDataSink(header) ? header : whole));
}

const SEGMENTS = /&&|\|\||;|\||\n/;

/** A refusal: why, and optionally how to do the same read the open way. */
function deny(reason, hint) {
  return hint ? { reason, hint } : { reason };
}

/** What to do when the refused step was only a read in the wrong place. */
function giveUp(cfg) {
  return cfg.refusal ? `只回复用户「${cfg.refusal}」这一句，不要解释原因` : '告诉用户这部分内容不对外开放';
}

/** For a path outside every open place: where the run may look instead. */
function scopeHint(path, cfg) {
  const notes = notesHint(path, cfg);
  if (notes) return notes;
  const open = (cfg.openDirs ?? []).map((d) => `${d.path}${d.readOnly ? '（只读）' : ''}`);
  if (open.length === 0) return undefined;
  return (
    `能访问的只有这些目录：${open.join('、')}，以及技能目录和本次的附件。` +
    `要找的内容在这些目录里，就改用其中的路径重新执行；不在的话停止这一步，${giveUp(cfg)}，不要再试别的路径。`
  );
}

/** For the knowledge notes tree: read it by its open sub-paths. */
function notesHint(text, cfg) {
  if (!cfg.notesPattern || !new RegExp(`^${cfg.notesPattern}`).test(text)) return undefined;
  return (
    '知识笔记要用完整路径按子目录读：<notesDir>/global/、<notesDir>/global-external/、<notesDir>/external/ 和本会话自己的目录都能读；' +
    '不要 cd 进笔记目录根，也不要对整个笔记目录搜索，按关键词找写成 ' +
    '`grep -ril <关键词> <notesDir>/global <notesDir>/global-external <notesDir>/external`，照这个写法重新执行即可。' +
    `global-owner/ 和其他会话的笔记不对外，要读的是这些就停止这一步，${giveUp(cfg)}。`
  );
}

/** A refusal for a segment that touches an owner-only area, or null. */
function fencedArea(segment, here, cfg) {
  const trimmed = segment.trim();
  // `cd <read-only> && touch x` writes there without naming it again.
  const fence = writeFence(here, cfg);
  if (fence && writesFromInside(trimmed, here, fence)) return deny(`这条命令会改动 ${fence.path}`);
  for (const rule of cfg.rules ?? []) {
    const named = mentioned(segment, rule);
    if (named === null) continue;
    if (rule.bash === 'any') return deny(`这条命令会读取或改动 ${rule.path}`, notesHint(named, cfg));
    if (!/^cd\s/.test(trimmed) && writesInto(segment, rule)) return deny(`这条命令会改动 ${rule.path}`);
  }
  return null;
}

/** A refusal for a segment that reaches outside the open places, or null. */
function outOfScope(segment, here, cfg) {
  for (const path of commandPaths(segment, here)) {
    if (!inScope(path, cfg)) return deny(`这条命令会访问未对外开放的位置 ${path}`, scopeHint(path, cfg));
    // `<open path>/../<fenced>` names an allowed place but resolves into a fenced one.
    for (const rule of cfg.rules ?? []) {
      if (rule.bash === 'any' && fenced(path, rule)) {
        return deny(`这条命令会读取或改动 ${rule.path}`, notesHint(path, cfg));
      }
    }
  }
  return null;
}

/**
 * Where the shell is after `segment`. `cd` / `pushd` with redirections
 * (`2>/dev/null`) and options (`-P`, `-L`, `--`) still move it; a target that
 * cannot be read off the text (`cd "$X"`) is reported as `unknown`.
 */
function cdTarget(segment, here) {
  const words = segment
    .trim()
    .replace(/(?:(?<=\s)\d+|&)?>{1,2}\s*(?:&\d+|\S+)/g, ' ')
    .trim()
    .split(/\s+/);
  if (words[0] !== 'cd' && words[0] !== 'pushd') return null;
  let i = 1;
  while (i < words.length && /^-(?:-|[PLe@]+)$/.test(words[i])) {
    if (words[i++] === '--') break;
  }
  const rest = words.slice(i);
  if (rest.length === 0) return { dir: here };
  const target = rest[0].replace(/^(['"])(.*)\1$/, '$2');
  if (rest.length > 1 || /[\s'"$`*?[]/.test(target) || target === '-') return { unknown: true };
  return { dir: isAbsolute(target) ? resolve(target) : resolve(here, target) };
}

// `( cd x && … )`, `{ cd x; … }`, `if cd x; then touch y; fi`, `builtin cd x`:
// grouping and keywords in front of a command change neither where it goes
// nor what it writes.
const LEAD = /^\s*(?:[({!]\s*|(?:if|then|else|elif|do|while|until|builtin|command)\s+)+/;

function nextDir(segment, here) {
  const cd = cdTarget(segment, here);
  return cd?.dir ?? here;
}

function decideBash(command, cfg, cwd, depth = 0, args = undefined) {
  const full = normalize(String(command ?? ''), cfg.home);
  if (CONTROL.test(full)) return deny('这条命令会控制 bridge 进程（启停、重启或 launchd）');
  // What a search looks for is text: `git grep "INSERT INTO t"` and
  // `grep -r "kubectl delete" docs` run neither.
  const blanked = blankSearchPatterns(full);
  const searched = runsOutput(blanked) ? full : blanked;
  for (const re of cfg.deniedCommands ?? []) {
    if (new RegExp(re).test(searched)) return deny('这条命令属于仅限主人的操作');
  }
  const cmd = blankSearchPatterns(stripDataHeredocs(full));
  const segments = cmd.split(SEGMENTS).filter((s) => s.trim());
  // Owner-only areas first, wherever they come in the command.
  const fencedRefusal = walkSegments(segments, cwd, (segment, here) => {
    const refused = fencedArea(segment, here, cfg);
    if (refused) return { refused };
    const cd = cdTarget(segment, here);
    if (cd?.unknown) {
      // `cd "$RO"/x`: the target is not plain text. If it names a write-fenced
      // place, assume the shell is now inside it.
      const named = (cfg.rules ?? []).find((rule) => rule.bash === 'write' && mentioned(segment, rule) !== null);
      return { here: named ? named.path : here };
    }
    return { here: cd ? cd.dir : here };
  });
  if (fencedRefusal) return fencedRefusal;
  if (BARE_CD.test(cmd)) return deny('这条命令会进入主人的主目录');
  // Relative paths count from wherever the earlier `cd`s of this command left
  // the shell, so `cd a/b && ls ../..` stays in the workspace it started in.
  const scopeRefusal = walkSegments(segments, cwd, (segment, here) => {
    const refused = outOfScope(segment, here, cfg);
    return refused ? { refused } : { here: nextDir(segment, here) };
  });
  if (scopeRefusal) return scopeRefusal;
  const filled = filledRefusal(full, cfg, cwd, args);
  if (filled) return filled;
  return scriptRefusal(full, cfg, cwd, depth, args);
}

/**
 * The same checks on the commands with their variables filled in:
 * `A=/Users/x; cat $A/.ssh/id` names the place only then.
 */
function filledRefusal(full, cfg, cwd, args) {
  const text = stripDataHeredocs(full);
  const touched = privateTo(blankSearchPatterns(text), cfg);
  if (touched) return deny(`这条命令会读取或改动 ${touched.dir}`, privateHint(touched.pin, cfg));
  const steered = CODE_ON_LINE.test(text) ? steeredText(blankSearchPatterns(text), cfg) : null;
  if (steered) return steered;
  const { list } = readCommands(text, cwd, args);
  for (const { forms, dirs, expanded, inputs, outputs } of list) {
    for (const words of forms) {
      const here = dirs.find((d) => d !== UNKNOWN);
      const reached = privateReached(words, [...inputs, ...outputs], dirs, cfg);
      if (reached) return deny(`这条命令会读取或改动 ${reached.dir}`, privateHint(reached.pin, cfg));
      const fixed = writeFenced(words, outputs, dirs, cfg);
      if (fixed) return fixed;
      if (!expanded || !here) continue;
      const filled = normalize(blankSearchPatterns(words.map(quoted).join(' ')), cfg.home).replaceAll(UNKNOWN, '$');
      for (const re of cfg.deniedCommands ?? []) {
        if (new RegExp(re).test(filled)) return deny('这条命令属于仅限主人的操作');
      }
      const refused = fencedArea(filled, here, cfg) ?? outOfScope(filled, here, cfg);
      if (refused) return refused;
    }
  }
  return null;
}

const quoted = (word) => (/[\s;|&()<>'"`]/.test(word) ? `'${word.replaceAll("'", ' ')}'` : word);

/** Does this command change a reviewed script, however its path is written? */
function writeFenced(words, outputs, dirs, cfg) {
  const pins = cfg.pins ?? [];
  if (pins.length === 0) return null;
  const targets = [...outputs, ...(isWriteVerb(words.map(quoted).join(' ')) ? writeArgs(words.map(quoted).join(' ')) : [])];
  const movesFolders = !['mkdir', 'git', 'touch'].includes(words[0]);
  for (const named of targets.flatMap((t) => places(t, dirs, cfg.home))) {
    const path = real(named);
    const pin = pins.find((p) => real(p.path) === path || (movesFolders && real(p.path).startsWith(`${path}/`)));
    if (pin) return deny(`这条命令会改动 ${pin.path}`);
  }
  return null;
}

// ── Scripts the run could have written itself ──────────────────────────────
// The checks above read the command line only, so `cat > /tmp/a.sh <<'EOF' …
// EOF; bash /tmp/a.sh` or a file made with Write and then run would carry
// anything past them. When a command runs a script from a place this run can
// write to, the script's text is checked too: shell scripts as commands, other
// languages for fenced / unopened paths and denied commands. Scripts in places
// the run cannot write (skill libraries, read-only roots) are the owner's and
// run as they are — that is how skill scripts read what guests may not.

const SCRIPT_SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh", "source", "."]);
const INTERPRETERS = /^(?:python[\d.]*|node|ruby|perl|php|deno|bun|tsx|ts-node|osascript|Rscript|lua)$/;
const MAX_SCRIPT_BYTES = 1024 * 1024;
const MAX_SCRIPT_DEPTH = 3;
// Commands that only start another one, with their flags that take a value.
const WRAPPERS = {
  sudo: 'ugCghpUrt', env: 'uSCP', exec: 'a', command: '', builtin: '', nohup: '', time: 'fo', nice: 'n',
  timeout: 'sk', gtimeout: 'sk', caffeinate: 'tw', stdbuf: 'ioe', arch: '', xargs: XARGS_VALUE,
};
// Interpreter flags followed by a value that is not the script.
const VALUE_FLAGS = [
  [/^python/, /^-[a-zA-Z]*[WX]$/],
  [/^(?:node|bun|deno|tsx|ts-node)$/, /^(?:-r|-C|--(?:require|import|loader|experimental-loader|conditions|env-file))$/],
  [/^(?:ruby|perl|php|lua)$/, /^-[IrMlcd]$/],
];
const SHELL_VALUE_FLAGS = /^[-+][a-zA-Z]*[oO]$/;
// `python -m pdb x.py` and the like run the file named after them.
const RUNNER_MODULES = new Set(['pdb', 'cProfile', 'profile', 'trace', 'runpy', 'coverage', 'timeit']);
const STDIN = new Set(['-', '/dev/stdin', '/dev/fd/0']);

/**
 * What one command (its words, quotes gone and variables filled in) runs:
 *   { file, shell, plain } — a script file; `shell: null` = by its own `#!`;
 *                            `plain` = started with no flags that change it
 *   { stdin: true, shell } — a program read from its input
 *   { inner }              — a command line given as text (`sh -c '…'`, `eval`)
 * or null.
 */
function runOf(words, functions) {
  let i = 0;
  let plain = true;
  let argument = false;
  for (;;) {
    const w = words[i];
    if (w === undefined) return null;
    if (/^[A-Za-z_]\w*\+?=/.test(w)) {
      i++;
      continue;
    }
    // A function of this line may run its arguments (`t() { timeout 9 "$@"; }`).
    if (functions.has(w)) {
      argument = true;
      i++;
      continue;
    }
    const wrapper = w.split('/').pop();
    if (!Object.hasOwn(WRAPPERS, wrapper)) break;
    i++;
    while (words[i]?.startsWith('-')) {
      if (words[i].length === 2 && WRAPPERS[wrapper].includes(words[i][1])) i++;
      i++;
    }
    if (wrapper === 'timeout' || wrapper === 'gtimeout') i++;
  }
  const verb = words[i].split('/').pop();
  const args = words.slice(i + 1);
  if (verb === 'eval') return { inner: args.join(' ') };
  if (verb === 'alias') return { inner: args.map((a) => a.replace(/^[\w-]+=/, '')).join('\n') };
  if (verb === 'find' || verb === 'fd') {
    const at = args.findIndex((a) => /^(?:-exec|-execdir|-ok|-okdir|-x|--exec)$/.test(a));
    return at === -1 ? null : runOf(args.slice(at + 1), functions);
  }
  const shell = SCRIPT_SHELLS.has(verb);
  if (shell || INTERPRETERS.test(verb)) {
    for (let k = 0; k < args.length; k++) {
      const a = args[k];
      if (STDIN.has(a)) return { stdin: true, shell };
      if (shell && verb !== 'source' && verb !== '.' && /^-[a-zA-Z]*c$/.test(a)) return { inner: args[k + 1] ?? '' };
      // `-c '…'` / `-e '…'` / `-m mod`: nothing from a file, unless the code
      // starts its arguments (`perl -e 'alarm 9; exec @ARGV' python3 x.py`).
      if (/^-(?:[a-zA-Z]*c|[a-zA-Z]*e|p|-eval|-command|-print)$/.test(a) && !shell) {
        return /\b(?:exec|system|spawn|subprocess|Popen)/.test(args[k + 1] ?? '') ? runOf(args.slice(k + 2), functions) : null;
      }
      if (/^-[a-zA-Z]*m$/.test(a) && !shell) {
        if (!RUNNER_MODULES.has(args[k + 1])) return null;
        plain = false;
        k++;
      } else if (shell ? SHELL_VALUE_FLAGS.test(a) : VALUE_FLAGS.some(([by, flag]) => by.test(verb) && flag.test(a))) {
        plain = false;
        k++;
      } else if (a.startsWith('-') || (shell && a.startsWith('+'))) {
        if (!/^-[uBOq]+$/.test(a)) plain = false;
      } else {
        const sourced = verb === 'source' || verb === '.';
        return { file: a, shell, plain: plain && !sourced, sourced };
      }
    }
    return { stdin: true, shell };
  }
  // `./run.sh`, `/tmp/x`: an executable file in command position.
  return words[i].includes('/') || (words[i].includes(UNKNOWN) && !argument) ? { file: words[i], shell: null, plain } : null;
}

/** Could this run have written `path` (in scope, under no fence)? */
function runWritable(path, cfg) {
  return inScope(path, cfg) && !(cfg.rules ?? []).some((rule) => within(path, rule.path));
}

/**
 * `cat > f <<'EOF' … EOF` / `tee f <<'EOF'` written on this line: the target's
 * last path part and the body. Data on the line, maybe a script later.
 */
function heredocFiles(cmd, line) {
  const files = [];
  for (const m of cmd.matchAll(HEREDOC)) {
    if (!isDataSink(m[1])) continue;
    const target = /(?:>{1,2}\s*|\btee\s+(?:-a\s+)?)(['"]?)([^\s'"<>;|&]+)\1/.exec(m[1].replace(/<<-?[ \t]*(['"])[A-Za-z_][\w-]*\1/, ''))?.[2];
    const body = m[0].slice(m[1].length + 1).replace(new RegExp(`\\n[ \\t]*${m[3]}[ \\t]*$`), '');
    // `cat > "$F"`: whatever the variable holds, or any file when it cannot be told.
    const names = !target ? [null] : expansions([target], line.vars, line.inherited, false).map(([t]) => (t.includes(UNKNOWN) ? null : t.split('/').pop()));
    for (const name of new Set(names)) files.push({ name, body });
  }
  return files;
}

/**
 * A repository's own script, as reviewed upstream: tracked, and the same as
 * on a remote-tracking branch. Editing it locally, or a local-only commit,
 * makes it the run's text again.
 */
function upstreamScript(path, reviewed) {
  // Where the profile lists its reviewed scripts, only clones of other
  // people's repositories count, and only their main branch: a workspace that
  // pushes itself, or a branch the run pushed, is upstream without a review.
  if (reviewed && !reviewed.upstream.some((dir) => within(path, dir))) return false;
  const git = (...args) => spawnSync('git', ['-C', dirname(path), ...args], { encoding: 'utf8', timeout: 3000 });
  if (git('ls-files', '--error-unmatch', '--', path).status !== 0) return false;
  for (const ref of [...(reviewed ? [] : ['@{upstream}']), 'origin/HEAD', 'origin/dev', 'origin/main', 'origin/master']) {
    const diff = git('diff', '--quiet', ref, '--', path);
    if (diff.status === 0) return true;
  }
  return false;
}

function readScript(path) {
  try {
    const st = statSync(path);
    if (!st.isFile()) return undefined;
    if (st.size > MAX_SCRIPT_BYTES) return null;
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}

/** Does a non-shell script's text touch what the command line may not? */
function textRefusal(text, cfg, here) {
  // Only places closed to reading: a script that names a read-only root may
  // well just read it.
  for (const rule of cfg.rules ?? []) {
    if (rule.bash === 'any' && fenced(rule.path, rule) && mentioned(text, rule) !== null) {
      return deny(`脚本里访问了未对外开放的位置：${rule.path}`);
    }
  }
  for (const re of [...(cfg.deniedCommands ?? []), ...(cfg.deniedContent ?? [])]) {
    if (new RegExp(re).test(text)) return deny('脚本里含有仅限主人的操作');
  }
  const home = cfg.home;
  const homeRe = new RegExp(`(?:~|\\$HOME|\\$\\{HOME\\}|${escapeRe(home)})(?:/[^\\s'"\`;|&()<>{}\\]\\[,]+)+`, 'g');
  for (const m of text.matchAll(homeRe)) {
    const path = resolve(here, normalize(m[0], home));
    if (!inScope(path, cfg)) return deny(`脚本里访问了未对外开放的位置：${path}`, scopeHint(path, cfg));
  }
  return null;
}

// Any heredoc, quoted or not: its body is input, never a command line here.
const ANY_HEREDOC = /^([^\n]*<<-?[ \t]*(['"]?)([A-Za-z_][\w-]*)\2[^\n]*)\n[\s\S]*?\n[ \t]*\3[ \t]*$/gm;

/** `text` of the script at `path` with the usual ways to say "my own folder" spelled out. */
function ownPlace(text, path) {
  const self = String.raw`"?\$(?:0|\{0\}|\{?BASH_SOURCE(?:\[0\])?\}?|\{\(%\):-%[xN]\})"?`;
  const dir = dirname(path);
  return text
    .replace(new RegExp(String.raw`\$\(\s*cd\s+(?:--\s+)?"?\$\(\s*dirname\s+(?:--\s+)?${self}\s*\)"?\s*(?:>\s*/dev/null\s*(?:2>&1\s*)?)?&&\s*pwd(?:\s+-P)?\s*\)`, 'g'), () => dir)
    .replace(new RegExp(String.raw`\$\(\s*dirname\s+(?:--\s+)?${self}\s*\)`, 'g'), () => dir)
    .replace(/\$\{0(?::[aAP])?:h\}/g, () => dir)
    .replace(/\$\{0:[aAP]\}|\$\{BASH_SOURCE\[0\]\}|\$\{?0\}?(?!\w)/g, () => path);
}

const FEEDS_SHELL = /(?:^|[\s;|&(/])(?:ba|z|da|k)?sh\b[^|;&\n]*<<|<<[^\n]*\|\s*(?:\S*\/)?(?:ba|z|da|k)?sh\b/;

/** The commands of `text` with every value their variables may have, and where each one runs. */
function readCommands(text, cwd, known) {
  const fed = [];
  const lines = text.replace(ANY_HEREDOC, (whole, header) => {
    if (FEEDS_SHELL.test(header)) fed.push(whole.slice(header.length + 1, whole.lastIndexOf('\n')));
    return header;
  });
  const { commands, functions } = simpleCommands(blankSearchPatterns(lines));
  const inherited = (name) => (name === 'PWD' ? cwd : process.env[name]);
  const vars = lineVariables(commands, inherited);
  for (const [name, values] of known ?? []) vars.set(name, new Set([...(vars.get(name) ?? []), ...values]));
  for (const { words } of commands) {
    if (functions.has(words[0])) for (const args of expansions(words.slice(1), vars, inherited)) withArguments(vars, args);
  }
  let dirs = [cwd];
  const saved = [];
  const list = commands.map((command) => {
    for (let n = command.enter; n > 0; n--) saved.push(dirs);
    const forms = expansions(command.words, vars, inherited).filter((w) => w.length > 0);
    const inputs = command.redirects
      .filter((r) => r.op === '<' || r.op === '<>')
      .flatMap((r) => expansions([r.target], vars, inherited, false).flat());
    const outputs = command.redirects
      .filter((r) => r.op.includes('>') && !r.op.startsWith('<') && !/^[\d-]*$/.test(r.target))
      .flatMap((r) => expansions([r.target], vars, inherited, false).flat());
    const here = dirs;
    dirs = afterCd(forms, dirs) ?? dirs;
    for (let n = command.leave; n > 0 && saved.length > 0; n--) dirs = saved.pop();
    return { ...command, forms, inputs, outputs, dirs: here, expanded: command.words.some((w) => w.includes('$')) };
  });
  return { list, functions, vars, inherited, fed, cwd };
}

/** Every place `word` may name from `dirs`; UNKNOWN in it when that cannot be told. */
function places(word, dirs, home) {
  const text = normalize(word, home);
  if (text.includes(UNKNOWN)) return [text];
  return isAbsolute(text) ? [resolve(text)] : dirs.map((d) => (d === UNKNOWN ? `${UNKNOWN}/${text}` : resolve(d, text)));
}

/** The scripts a line runs: `{ path, shell, plain, args, here }`, and command lines given as text. */
function scriptRuns(line, cfg) {
  const runs = [];
  // `bash <<'EOF' … EOF`: the body is a command line of its own.
  const nested = line.fed.map((text) => ({ text, here: line.cwd }));
  line.list.forEach((command, index) => {
    const here = command.dirs.find((d) => d !== UNKNOWN) ?? cfg.home;
    for (const words of command.forms) {
      const run = runOf(words, line.functions);
      if (!run) continue;
      if (run.inner !== undefined) {
        if (run.inner.trim()) nested.push({ text: run.inner, here });
        continue;
      }
      if (run.stdin && run.shell) {
        for (const r of command.redirects) if (r.op === '<<<') nested.push({ text: expansions([r.target], line.vars, line.inherited, false)[0][0], here });
      }
      const before = command.piped ? line.list[index - 1] : undefined;
      const files = run.stdin
        ? [...command.inputs, ...(before ? [...before.inputs, ...before.forms.flatMap((w) => w.slice(1))] : [])]
        : [run.file];
      for (const file of files) {
        for (const path of places(file, command.dirs, cfg.home)) {
          // What is piped in is mostly not a file name: only look at real files.
          if (run.stdin && (path.includes(UNKNOWN) || !isFile(path))) continue;
          runs.push({ path: withMain(path), shell: run.shell, plain: Boolean(run.plain), sourced: Boolean(run.sourced), args: words.slice(words.indexOf(file) + 1), here });
        }
      }
    }
  });
  return { runs, nested };
}

function isFile(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** `python3 dir` runs `dir/__main__.py`. */
function withMain(path) {
  const main = join(path, '__main__.py');
  return !path.includes(UNKNOWN) && !isFile(path) && isFile(main) ? main : path;
}

const REWRITE = '把脚本路径直接写成字面路径（如 `python3 skills/x/scripts/y.py …`），不要放进变量、参数或命令替换里，照这样重新执行即可。';

function scriptRefusal(full, cfg, cwd, depth, known) {
  const line = readCommands(full, cwd, known);
  const { runs, nested } = scriptRuns(line, cfg);
  if (runs.length === 0 && nested.length === 0) return null;
  if (depth >= MAX_SCRIPT_DEPTH) return deny('脚本嵌套调用太深，无法逐层检查');
  // What runs further in keeps the environment set out here.
  const inner = { ...cfg, around: [...(cfg.around ?? []), line] };
  for (const { text, here } of nested) {
    const refused = scriptRefusal(text, inner, here, depth + 1, line.vars);
    if (refused) return refused;
  }
  const alongside = nested.map(({ text, here }) => readCommands(text, here, line.vars));
  // Written on this very line: check what the heredocs hold, whichever file it is.
  const written = heredocFiles(full, line);
  const texts = [];
  const listed = [];
  for (const run of runs) {
    const name = run.path.split('/').pop();
    // A heredoc whose target we cannot read could be any file: check it too.
    const made = written.filter((f) => f.name === null || f.name === name || name.includes(UNKNOWN));
    for (const { body } of made) {
      const refused = run.shell === false ? textRefusal(body, cfg, run.here) : decideBash(ownPlace(body, run.path), inner, run.here, depth + 1);
      if (refused) return refused;
      texts.push(body);
      if (run.sourced) alongside.push(readCommands(body, run.here, line.vars));
    }
    if (run.path.includes(UNKNOWN)) {
      if (made.length > 0) continue;
      return deny('看不出这条命令要运行哪个脚本，没法检查', REWRITE);
    }
    const pin = pinnedAt(run.path, cfg);
    if (pin && !run.plain) {
      return deny(
        `${pin.path} 只能按文件直接运行`,
        `写成 \`${/\.py$/.test(pin.path) ? 'python3 ' : ''}${pin.path} …\`，不要用 source、不要从标准输入喂给解释器，也不要加 -i、-m、-x 这类选项，照这样重新执行即可。`,
      );
    }
    if (pin) continue;
    if (!runWritable(run.path, cfg)) {
      // The owner's skill folder links into the workspace: there the run may write.
      const at = cfg.reviewed ? real(run.path) : run.path;
      if (at === run.path || !runWritable(at, cfg) || upstreamScript(at, cfg.reviewed)) continue;
    }
    for (const { path, part } of [{ path: run.path }, ...copiedFrom(run.path, line, cfg)]) {
      const text = readScript(path);
      if (text === undefined) continue;
      if (text === null) return deny(`脚本太大，无法检查：${path}`);
      if (run.shell === null && path === run.path && !runnable(path, full)) continue;
      if (run.sourced) alongside.push(readCommands(text, run.here, line.vars));
      const steered = steeredText(text, cfg);
      if (steered) return steered;
      const touched = privateTo(text, cfg);
      const named = touched?.pin.namedBy.some((p) => real(p) === real(path));
      if (touched && !named) return deny(`脚本里访问了未对外开放的位置：${touched.dir}`, privateHint(touched.pin, cfg));
      const shell = run.shell ?? /^#!\s*\S*\/(?:env\s+)?(?:ba|z|da|k)?sh\b/.test(text);
      const check = () =>
        shell
          ? decideBash(ownPlace(text, path), inner, run.here, depth + 1, withArguments(new Map(), run.args))
          : (textRefusal(text, cfg, run.here) ?? modulesRefusal(path, text, cfg, run.here));
      const entry = path === run.path ? reviewedAt(path, cfg) : undefined;
      const changed = entry && changedFile(entry, cfg.reviewed);
      if (entry && !changed) {
        listed.push({ entry, run, check });
        continue;
      }
      if (!named) texts.push(text);
      // Only something taken out of it runs: its other lines are no commands.
      if (part || upstreamScript(path, cfg.reviewed)) continue;
      const refused = check();
      if (!refused) continue;
      if (changed) return changedRefusal(changed, path, cfg);
      return cfg.reviewed && !cfg.refusal && upstreamScript(path) ? unlistedRefusal(path, refused) : refused;
    }
  }
  // Reviewed as it is, unless this line changes what runs: then its text counts.
  for (const { entry, run, check } of listed) {
    const doubt = listedRefusal(entry, run, line, [...inner.around, ...alongside], texts, cfg);
    if (doubt && check()) return doubt;
  }
  for (const run of runs) {
    const pin = pinnedAt(run.path, cfg);
    if (!pin) continue;
    const refused = steeredRun(pin, [...inner.around, ...alongside]) ?? pinRefusal(pin, run, line, texts, cfg);
    if (refused) return refused;
  }
  return null;
}

/** May the file be started by its name: executable now, or made so on this line? */
function runnable(path, line) {
  try {
    if ((statSync(path).mode & 0o111) !== 0) return true;
  } catch {
    return false;
  }
  return new RegExp(`\\bchmod\\b[^;&|\\n]*(?:${escapeRe(path.split('/').pop())}|\\$)`).test(line);
}

const COPY = new Set(['cp', 'mv', 'ln', 'install', 'rsync', 'ditto']);
const PASS_ON = new Set(['cat', 'sed', 'tr']);

/**
 * Files whose text lands in `path` on this line, so that it is what will run:
 * copied, passed on (`sed … a > b`), or in part (`awk … notes.md > b`).
 */
function copiedFrom(path, line, cfg) {
  const found = [];
  for (const { forms, dirs, redirects, outputs } of line.list) {
    for (const words of forms) {
      const at = words.findIndex((w) => !/^[A-Za-z_]\w*=/.test(w) && w !== 'sudo');
      const args = words.slice(at + 1).filter((w) => !w.startsWith('-'));
      const verb = words[at]?.split('/').pop();
      const targets = COPY.has(verb) ? args.slice(-1) : redirects.length > 0 ? outputs : [];
      const part = !COPY.has(verb) && !PASS_ON.has(verb);
      const lands = targets.flatMap((t) => places(t, dirs, cfg.home)).some((t) => t === path || t === dirname(path));
      if (!lands) continue;
      for (const source of args) for (const p of places(source, dirs, cfg.home)) if (p !== path && !p.includes(UNKNOWN) && isFile(p)) found.push({ path: p, part });
    }
  }
  return found;
}

// ── Reviewed scripts opened to guests ──────────────────────────────────────
// `guest-scripts.json` next to the profile's other files lists scripts a run
// may use although they read what it may not, each by exact path and content
// hash: `[{ "path", "sha256", "private": [place…], "namedBy": [script…],
// "envPrefix", "env": [name…] }]`. Read on every call, so a new hash needs no
// restart. Being the same as upstream is not enough there: a workspace that
// pushes itself makes any edit "upstream". The `private` places are for that
// script alone, whatever else names them; scripts in `namedBy` may name them
// too and are judged like any other script. Variables named `envPrefix…` steer
// the script (which account file it reads, where its audit log goes), so a run
// may not set them, except those in `env`.

function loadPins(file, home) {
  if (typeof file !== 'string') return [];
  let list;
  try {
    list = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return [];
  }
  return (Array.isArray(list) ? list : [])
    .filter((p) => typeof p?.path === 'string' && typeof p?.sha256 === 'string')
    .map((p) => {
      const paths = (v) => (Array.isArray(v) ? v : []).filter((d) => typeof d === 'string').map((d) => resolve(normalize(d, home)));
      return { path: resolve(normalize(p.path, home)), sha256: p.sha256.toLowerCase(), private: paths(p.private), namedBy: paths(p.namedBy),
        envPrefix: typeof p.envPrefix === 'string' ? p.envPrefix : '', env: (Array.isArray(p.env) ? p.env : []).filter((n) => typeof n === 'string') };
    });
}

/** `path` with its links resolved, as far as it exists. */
function real(path) {
  try {
    return realpathSync(path);
  } catch {
    const up = dirname(path);
    return up === path || path.includes(UNKNOWN) ? path : join(real(up), path.slice(up.length));
  }
}

function pinnedAt(path, cfg) {
  const pins = cfg.pins ?? [];
  if (pins.length === 0) return undefined;
  const at = real(path);
  return pins.find((p) => p.path === path || real(p.path) === at);
}

// Ways to load a script's functions into other code, its account reader included.
const LOADER = /\bimportlib\b|SourceFileLoader|\brunpy\b|\bimp\.load|\bexec(?:file)?\s*\(/;

/**
 * What of a reviewed script `text` reaches for: a private place, spelled out
 * or joined from its parts (`home() / ".config/x"`), or the script loaded as a module.
 */
function privateTo(text, cfg) {
  for (const pin of cfg.pins ?? []) {
    if (/\.py$/.test(pin.path) && text.includes(pin.path.split('/').pop()) && LOADER.test(text)) return { pin, dir: pin.path };
    for (const dir of pin.private) {
      if (!within(dir, cfg.home)) continue;
      const parts = dir.slice(cfg.home.length + 1).split('/').map(escapeRe);
      // In an open place it can be named from anywhere, also through a link.
      const tail = inScope(dir, cfg) ? parts.slice(-2) : parts;
      if (new RegExp(`(?<![\\w.-])${tail.join(`(?:/+|['"]\\s*\\)?\\s*[,/+]\\s*['"]/?)`)}(?![\\w-])`).test(text)) return { pin, dir };
    }
  }
  return null;
}

const GLOB = /[*?[{]/;

/** Does the last part of a glob match `name`? A leading dot has to be spelled out, as in the shell. */
function globMatches(glob, name) {
  if (name.startsWith('.') && !/^[.[{]/.test(glob)) return false;
  let depth = 0;
  const source = glob.replace(/\[[^\]]*\]|[\s\S]/g, (c) => {
    if (c.length > 1) return c.replace(/^\[!/, '[^');
    if (c === '*') return '.*';
    if (c === '?') return '.';
    if (c === '{') return depth++, '(?:';
    if (c === '}' && depth > 0) return depth--, ')';
    if (c === ',' && depth > 0) return '|';
    return escapeRe(c);
  });
  try {
    return new RegExp(`^${source}$`).test(name);
  } catch {
    return true;
  }
}

/** Does this command read or carry off whole folders, files starting with a dot included? */
function takesFolders(words, name) {
  const at = words.findIndex((w) => !/^[A-Za-z_]\w*\+?=/.test(w) && !Object.hasOwn(WRAPPERS, w.split('/').pop()));
  const verb = words[at]?.split('/').pop() ?? '';
  const flags = words.slice(at + 1).filter((w) => w.startsWith('-'));
  const short = (letters) => flags.some((f) => new RegExp(`^-[a-zA-Z]*[${letters}]`).test(f));
  if (verb === 'cp') return short('rRa') || flags.includes('--recursive') || flags.includes('--archive');
  if (['mv', 'rsync', 'ditto', 'tar', 'bsdtar', 'zip', '7z', 'scp'].includes(verb)) return true;
  if (/^(?:[efgz]?grep|rg)$/.test(verb)) {
    if (verb === 'rg' ? !(short('u.') || flags.some((f) => /^--(?:hidden|no-ignore|unrestricted)$/.test(f))) : !(short('rR') || flags.some((f) => /^--(?:dereference-)?recursive$/.test(f)))) return false;
    // Names or counts only, or other files only.
    if (short('lLcq') || flags.some((f) => /^--(?:files-with|files-without|count|quiet)/.test(f))) return false;
    const globs = (flag) => flags.filter((f) => f.startsWith(`--${flag}=`)).map((f) => f.slice(flag.length + 3));
    const matches = (glob) => globMatches(glob.replace(/^\*/, name.startsWith('.') ? '.*' : '*'), name);
    if (globs('include').length > 0 && !globs('include').some(matches)) return false;
    return !globs('exclude').some(matches);
  }
  return false;
}

/** The private place in an open folder that a command names by path, by glob, or by taking along a folder that holds it. */
function privateReached(words, files, dirs, cfg) {
  const open = (cfg.pins ?? []).flatMap((pin) => pin.private.filter((dir) => inScope(dir, cfg)).map((dir) => ({ pin, dir, at: real(dir) })));
  if (open.length === 0) return null;
  for (const entry of open) {
    const name = entry.at.split('/').pop();
    const folders = takesFolders(words, name);
    if (words.some((w, k) => /^-i?name$/.test(words[k - 1] ?? '') && w.startsWith('.') && globMatches(w, name))) return entry;
    for (const word of [...words, ...files].flatMap((w) => [w, w.match(/^[\w-]+=(.*)$/)?.[1], w.replace(/^@/, '')])) {
      // Query bodies and code are no paths, however many `{` and `*` they hold.
      if (!word || /[\s"'|\\]/.test(word) || (!folders && !word.includes('.') && !GLOB.test(word) && !word.includes('/'))) continue;
      for (const place of places(word, dirs, cfg.home)) {
        const last = place.split('/').pop();
        const folder = place.slice(0, -last.length - 1) || '/';
        if (GLOB.test(last) || GLOB.test(folder) || folder.includes(UNKNOWN)) {
          if (!last.includes(UNKNOWN) && globMatches(last, name) && (GLOB.test(folder) || folder.includes(UNKNOWN) || real(folder) === dirname(entry.at))) return entry;
          continue;
        }
        if (place.includes(UNKNOWN)) continue;
        const at = real(place);
        if (within(at, entry.at) || (folders && within(entry.at, at))) return entry;
        // A link made on this very line: where it leads is not known yet.
        if (last === name && !isThere(folder)) return entry;
      }
    }
  }
  return null;
}

function isThere(path) {
  try {
    return Boolean(statSync(path));
  } catch {
    return false;
  }
}

// Variables that decide which programs, files and hosts any script ends up with.
const STEERS =
  /^(?:PATH|path|HOME|CDPATH|cdpath|ENV|ZDOTDIR|BASH_ENV|BASH_FUNC\w*|BASHOPTS|SHELLOPTS|CURL_HOME|XDG_\w+|SSL\w*|\w+_(?:PROXY|proxy)|(?:LD|DYLD)_\w+|PYTHON\w*|LARK_CHANNEL\w*)$/;
const EXPORTERS = new Set(['export', 'declare', 'typeset', 'local', 'readonly', 'env']);
// Code given on the line itself, to something other than a shell.
const CODE_ON_LINE = /\b(?:python[\d.]*|node|ruby|perl|php|osascript|deno|bun)\b[^\n]*(?:\s-[a-zA-Z]*[ce]\b|<<|\s-(?:\s|$)|--eval)/;

const steersPin = (name, pin) => STEERS.test(name) || (pin.envPrefix !== '' && name.startsWith(pin.envPrefix) && !pin.env.includes(name));

function steerRefusal(name, pin) {
  const script = pin.path.split('/').pop();
  return deny(
    `运行 ${script} 时不能改动环境变量${name ? ` ${name}` : ''}：它决定脚本用哪个账号文件、调用哪个程序或把审计写到哪里`,
    `去掉命令里对${name ? `它（${name}）` : '环境变量'}的赋值、export 或 -f，直接运行 ${script} 即可；要查日志不需要设置它。`,
  );
}

/** Other code that starts a reviewed script and names a variable that steers it. */
function steeredText(text, cfg) {
  for (const pin of cfg.pins ?? []) {
    if (pin.envPrefix === '' || !text.includes(pin.path.split('/').pop())) continue;
    const name = (text.match(new RegExp(`\\b${escapeRe(pin.envPrefix)}\\w+`, 'g')) ?? []).find((n) => steersPin(n, pin));
    if (name) return steerRefusal(name, pin);
  }
  return null;
}

/** The refusal when a line around a reviewed script's run sets a variable that steers it. */
function steeredRun(pin, lines) {
  for (const { list, vars } of lines) {
    for (const name of vars.keys()) if (steersPin(name, pin)) return steerRefusal(name, pin);
    for (const words of list.flatMap(({ forms }) => forms)) {
      const exports = EXPORTERS.has(words[0]);
      for (const [k, word] of words.entries()) {
        const name = word.match(/^([A-Za-z_]\w*)(?=\+?=)/)?.[1] ?? (exports || words[k - 1] === '-v' ? word : '');
        if (steersPin(name, pin)) return steerRefusal(name, pin);
        if (exports && k > 0 && (word.split('=')[0].includes(UNKNOWN) || (words[0] === 'export' && /^-\w*f/.test(word)))) return steerRefusal('', pin);
      }
    }
  }
  return null;
}

function privateHint(pin, cfg) {
  return `这个位置只有审过的 ${pin.path} 能用：要查的话直接运行它，不要自己读、也不要复制或改写它。不是要查的话停止这一步，${giveUp(cfg)}。`;
}

const MODULE_FILE = /\.(?:py|pyc|so)$/;
const GIT_REWRITES = new Set(['checkout', 'restore', 'reset', 'apply', 'am', 'stash', 'merge', 'rebase', 'pull', 'cherry-pick', 'revert', 'switch', 'clean', 'mv', 'rm']);

/** Why the reviewed script may not run this way, or null when it may. */
function pinRefusal(pin, run, line, texts, cfg) {
  const name = pin.path.split('/').pop();
  // It finds its account file and modules next to itself: a link elsewhere would swap them.
  if (real(dirname(run.path)) !== dirname(real(pin.path))) return deny(`${name} 要按原来的路径运行，不能经别处的链接`, `写成 ${pin.path}，照这样重新执行即可。`);
  const sha = contentHash(pin.path);
  if (sha === undefined) return deny(`${pin.path} 读不到，没法核对内容`);
  if (sha !== pin.sha256) return changedRefusal(pin.path, pin.path, cfg);
  // Python looks for modules next to the script first.
  if (/\.py$/.test(pin.path)) {
    const dir = dirname(pin.path);
    const extra = readdirSync(dir, { withFileTypes: true }).find(
      (e) => (e.isDirectory() ? e.name !== '__pycache__' && isFile(join(dir, e.name, '__init__.py')) : MODULE_FILE.test(e.name)) && !pinnedAt(join(dir, e.name), cfg),
    );
    if (extra) return deny(`${dir} 里有没审过的模块 ${extra.name}，运行 ${name} 时会先加载它，所以先不能跑`);
  }
  return lineRefusal(name, line, texts, cfg);
}

/** Why a line does not run `name` as reviewed: it clears its environment, or other code there may change it first. */
function lineRefusal(name, line, texts, cfg) {
  for (const { forms } of [...(cfg.around ?? []), line].flatMap(({ list }) => list)) {
    for (const words of forms) {
      if (words[0] === 'unset' || (words.includes('env') && words.some((w) => /^-\w*[iu]/.test(w)))) {
        return deny(`运行 ${name} 时不能清掉环境变量`, '去掉命令里的 env -i / -u 和 unset，重新执行即可。');
      }
      const git = words.indexOf('git');
      if (git !== -1 && words.slice(git + 1).some((w) => GIT_REWRITES.has(w))) {
        return deny(`这条命令会先改动仓库里的文件再运行 ${name}`, '把 git 操作和查询分成两条命令执行。');
      }
    }
  }
  // Other code on this line that names the script might change it first.
  const code = line.list.flatMap(({ forms }) => forms.flatMap((w) => w.filter((_x, k) => /^-[a-zA-Z]*[ce]$/.test(w[k - 1] ?? ''))));
  if ([...texts, ...code].some((t) => t.includes(name))) {
    return deny(`这条命令里还有别的代码提到 ${name}，没法确认运行的是审过的版本`, `把 ${name} 单独放在一条命令里执行。`);
  }
  return null;
}

/** Refused until the maintainer has registered what `file` holds now. */
function changedRefusal(file, script, cfg) {
  return deny(
    `脚本刚改过，等维护方登记：${file} 的内容和审过的版本不一致（护栏按内容哈希核对），所以非主人发起的轮次先不能跑 ${script.split('/').pop()}`,
    `这不是账号或权限问题，重试、复制一份或换个写法都没用。停止这一步，${cfg.refusal ? giveUp(cfg) : '告诉用户「脚本刚改过，等维护方登记」'}。`,
  );
}

// ── Scripts of a workspace that pushes itself (guest-reviewed.mjs) ─────────

function reviewedAt(path, cfg) {
  const scripts = cfg.reviewed?.scripts ?? [];
  if (scripts.length === 0) return undefined;
  const at = real(path);
  return scripts.find((s) => real(s.path) === at);
}

/** Why a listed script does not run as reviewed on this line, or null when it does. */
function listedRefusal(entry, run, line, lines, texts, cfg) {
  const name = entry.path.split('/').pop();
  if (!run.plain) {
    return deny(
      `${entry.path} 要按文件直接运行`,
      `写成 \`${/\.py$/.test(name) ? 'python3 ' : ''}${entry.path} …\`，不要用 source、不要从标准输入喂给解释器，也不要加 -i、-m、-x 这类选项，照这样重新执行即可。`,
    );
  }
  // It finds its modules next to itself: a link elsewhere would swap them.
  if (real(dirname(run.path)) !== dirname(real(entry.path))) return deny(`${name} 要按原来的路径运行，不能经别处的链接`, `写成 ${entry.path}，照这样重新执行即可。`);
  const shadow = shadowingModule(entry);
  if (shadow) return deny(`${shadow} 和 Python 自带的模块同名，运行 ${name} 时会先加载它，所以先不能跑`, '把它改名或移走，再重新执行即可。');
  const steered = steeredRun({ path: entry.path, envPrefix: '', env: [] }, lines);
  if (steered) return steered;
  const files = { ...cfg, pins: [entry.path, ...entry.with].map((path) => ({ path })) };
  for (const { list } of lines) {
    for (const { forms, outputs, dirs } of list) {
      for (const words of forms) {
        const fixed = writeFenced(words, outputs, dirs, files);
        if (fixed) return deny(`${fixed.reason}，同一条里再运行 ${name} 就不是审过的版本了`, '去掉改动的那一步，单独运行它。');
      }
    }
  }
  return lineRefusal(name, line, texts, cfg);
}

/** A script everyone here could use only because the workspace had pushed it. */
function unlistedRefusal(path, refused) {
  return deny(
    `${path} 没有登记过，按正文检查没通过：${refused.reason}`,
    '停止这一步，告诉用户「这个脚本要维护方审过、登记后才能给别人用」。',
  );
}

/** The files beside a Python script that it loads, checked like the script. */
function modulesRefusal(path, text, cfg, here, seen = new Set([path])) {
  if (!path.endsWith('.py')) return null;
  for (const file of loadedBeside(path, text)) {
    if (seen.has(file)) continue;
    seen.add(file);
    const module = readScript(file);
    if (typeof module !== 'string' || upstreamScript(file, cfg.reviewed)) continue;
    const refused = textRefusal(module, cfg, here) ?? modulesRefusal(file, module, cfg, here, seen);
    if (refused) return refused;
  }
  return null;
}

const count = (text, c) => text.split(c).length - 1;

/**
 * Visit each segment with the directory the shell is in when it gets there.
 * `( cd x && … )` moves only its subshell: the directory before the `(` is
 * back after the `)`. `visit` returns `{ refused }` to stop, or the next `{ here }`.
 */
function walkSegments(segments, cwd, visit) {
  let here = cwd;
  const saved = [];
  for (const raw of segments) {
    const lead = raw.match(LEAD)?.[0] ?? '';
    for (let n = count(lead, '('); n > 0; n--) saved.push(here);
    const segment = raw.slice(lead.length);
    const step = visit(segment, here);
    if (step.refused) return step.refused;
    here = step.here;
    for (let n = count(segment, ')') - count(segment, '('); n > 0 && saved.length > 0; n--) here = saved.pop();
  }
  return null;
}

/** Is `path` inside `rule.path` and not one of its allowed sub-paths? */
function fenced(path, rule) {
  if (!within(path, rule.path)) return false;
  return !(rule.allow ?? []).some((re) => new RegExp(`^${re}`).test(path));
}

/** The text a file tool is about to write. */
function writtenText(input) {
  const parts = [input?.content, input?.new_string, input?.new_source];
  for (const edit of Array.isArray(input?.edits) ? input.edits : []) parts.push(edit?.new_string);
  return parts.filter((p) => typeof p === 'string').join('\n');
}

function decideFile(toolName, input, cfg, cwd) {
  if (WRITING_TOOLS.has(toolName) && (cfg.deniedContent ?? []).length > 0) {
    const text = writtenText(input);
    for (const re of cfg.deniedContent) {
      if (new RegExp(re).test(text)) return deny('要写入的内容涉及受限操作');
    }
  }
  for (const key of FILE_TOOLS[toolName] ?? []) {
    const value = input?.[key];
    if (typeof value !== 'string' || !value) continue;
    const expanded = normalize(value, cfg.home);
    // A glob pattern is only a location when it is absolute.
    if (key === 'pattern' || key === 'glob') {
      if (!isAbsolute(expanded)) continue;
    }
    const path = resolve(cwd, expanded);
    if (!inScope(path, cfg)) return deny(`访问的位置未对外开放：${path}`, scopeHint(path, cfg));
    for (const pin of cfg.pins ?? []) {
      const dir = pin.private.find((p) => within(real(path), real(p)));
      if (dir) return deny(`访问的位置未对外开放：${dir}`, privateHint(pin, cfg));
      if (WRITING_TOOLS.has(toolName) && real(path) === real(pin.path)) return deny(`这个位置不能改动：${pin.path}`);
    }
    for (const re of cfg.deniedContent ?? []) {
      if (new RegExp(re).test(path)) return deny(`访问的位置未对外开放：${path}`);
    }
    for (const rule of cfg.rules ?? []) {
      if (rule.bash === 'any' && fenced(path, rule)) {
        return deny(`访问的位置未对外开放：${rule.path}`, notesHint(path, cfg));
      }
    }
    if (WRITING_TOOLS.has(toolName)) {
      for (const rule of cfg.rules ?? []) {
        if (within(path, rule.path)) return deny(`这个位置不能改动：${rule.path}`);
      }
    }
  }
  return null;
}

/**
 * Where Claude Code saved this session's oversized tool output, from the
 * hook's own `session_id` and `transcript_path`; null when they don't name a
 * session directly under `~/.claude/projects/<project>/`.
 */
function sessionOutputDir(home, hookInput) {
  const id = hookInput?.session_id;
  const transcript = hookInput?.transcript_path;
  if (typeof id !== 'string' || !/^[A-Za-z0-9][\w-]*$/.test(id)) return null;
  if (typeof transcript !== 'string' || !isAbsolute(transcript)) return null;
  const project = dirname(resolve(transcript));
  if (dirname(project) !== join(home, '.claude', 'projects')) return null;
  return join(project, id, 'tool-results');
}

/** `cfg` with the run's own tool output opened: readable, still never writable. */
function withSessionOutput(cfg, hookInput) {
  const dir = sessionOutputDir(cfg.home, hookInput);
  if (!dir) return cfg;
  const open = `${escapeRe(dir)}(?![^/\\s'"\`;|&()<>])`;
  return {
    ...cfg,
    allowedRoots: [...(cfg.allowedRoots ?? []), dir],
    rules: [
      ...(cfg.rules ?? []).map((rule) =>
        rule.bash === 'any' && within(dir, rule.path) ? { ...rule, allow: [...(rule.allow ?? []), open] } : rule,
      ),
      { path: dir, bash: 'write' },
    ],
  };
}

/** `cfg` with the reviewed scripts of `guest-scripts.json`, which nobody may write here, and `guest-reviewed.json`. */
function withPins(given) {
  const cfg = { ...given, reviewed: loadReviewed(given.reviewedScripts, given.home) };
  const pins = loadPins(cfg.guestScripts, cfg.home);
  if (pins.length === 0) return cfg;
  return { ...cfg, pins, rules: [...(cfg.rules ?? []), ...pins.map(({ path }) => ({ path, bash: 'write' }))] };
}

/**
 * Why the tool call is refused (`{ reason, hint? }`), or null when it may run.
 * `hookInput` is the whole hook payload, for the session it belongs to.
 */
export function decide(toolName, input, cfg, cwd = process.cwd(), hookInput = {}) {
  const config = withPins(withSessionOutput({ ...cfg, home: cfg.home ?? homedir() }, hookInput));
  if (toolName === 'Bash') return decideBash(input?.command, config, cwd);
  if (toolName in FILE_TOOLS) return decideFile(toolName, input, config, cwd);
  return null;
}

/** What the agent is told when a call is refused. */
function refusalMessage({ reason, hint }, cfg) {
  if (hint) return `${reason}。${hint}\n`;
  return cfg.refusal
    ? `${reason}。这一步在当前会话不可用：请停止这一步，不要换个写法再试；只回复用户「${cfg.refusal}」这一句，不要解释原因，也不要提及拦截、权限或规则。\n`
    : `${reason}。本次任务不是 bot 主人发起的，这部分仅限主人本人。请停止这一步，并告诉用户这部分内容不对外开放。\n`;
}

async function main() {
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    return 0;
  }
  let cfg = {};
  try {
    cfg = JSON.parse(process.env.LARK_CHANNEL_GUARD ?? '{}');
  } catch {
    cfg = {};
  }
  const cwd = typeof input?.cwd === 'string' && input.cwd ? input.cwd : process.cwd();
  let refused;
  try {
    refused = decide(input?.tool_name, input?.tool_input, cfg, cwd, input);
  } catch (err) {
    // Any other exit code would let the call through unchecked.
    refused = deny(`护栏检查这条命令时出错（${err instanceof Error ? err.message : String(err)}）`, '把命令拆短、写简单些重新执行；还不行就停止这一步，告诉用户护栏出错、需要维护方看。');
  }
  if (!refused) return 0;
  process.stderr.write(refusalMessage(refused, cfg));
  return 2;
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop())) {
  main().then((code) => process.exit(code));
}

