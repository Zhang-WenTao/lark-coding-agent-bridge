// Scripts of a workspace that pushes itself, trusted by content.
//
// `guest-reviewed.json` in the profile's folder:
//   { "upstream": [folder…], "scripts": [{ "path", "sha256", "with": [path…] }] }
// Where it exists, being the same as upstream counts only for clones under
// `upstream` (other people's repositories, reviewed on their main branch). A
// script listed here runs as reviewed while its own content and that of every
// file it loads (`with`) have the listed hash; any other script is checked by
// its text. bridge-guard.mjs reads the list on every call; the maintainer
// writes it with guest-scripts.mjs. No run can: it lies in the profile's folder.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

const strings = (v) => (Array.isArray(v) ? v : []).filter((s) => typeof s === 'string');

/** The list, or undefined where there is none. One that cannot be read opens nothing. */
export function loadReviewed(file, home) {
  if (typeof file !== 'string' || !existsSync(file)) return undefined;
  const full = (p) => resolve(p.replace(/^~(?=\/|$)/, home));
  let list;
  try {
    list = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    list = {};
  }
  return {
    upstream: strings(list?.upstream).map(full),
    scripts: (Array.isArray(list?.scripts) ? list.scripts : [])
      .filter((s) => typeof s?.path === 'string' && typeof s?.sha256 === 'string')
      .map((s) => ({ path: full(s.path), sha256: s.sha256.toLowerCase(), with: strings(s.with).map(full) })),
  };
}

export function contentHash(path) {
  try {
    return createHash('sha256').update(readFileSync(path)).digest('hex');
  } catch {
    return undefined;
  }
}

/** The file that keeps `entry` from running as reviewed: itself or one it loads, changed since. */
export function changedFile(entry, reviewed) {
  return [entry.path, ...entry.with].find((path) => {
    const listed = reviewed.scripts.find((s) => s.path === path);
    return !listed || contentHash(path) !== listed.sha256;
  });
}

const MODULE = /^(.+?)(?:\.[\w-]+)?\.(?:py|pyc|so)$/;

/** A module in `entry`'s folder that Python would load in place of one of its own. */
export function shadowingModule(entry) {
  if (!entry.path.endsWith('.py')) return undefined;
  const dir = dirname(entry.path);
  const found = readdirSync(dir, { withFileTypes: true }).find((e) => {
    const name = e.isDirectory() ? (existsSync(join(dir, e.name, '__init__.py')) ? e.name : undefined) : e.name.match(MODULE)?.[1];
    return name !== undefined && PYTHON_OWN.has(name) && join(dir, e.name) !== entry.path;
  });
  return found && join(dir, found.name);
}

const IMPORT = /(?:^|[;:])[ \t]*(?:from[ \t]+\.*(\w+)[\w.]*[ \t]+import\b|import[ \t]+([\w.]+(?:[ \t]+as[ \t]+\w+)?(?:[ \t]*,[ \t]*[\w.]+(?:[ \t]+as[ \t]+\w+)?)*))/gm;
const IMPORT_CALL = /\b(?:import_module|__import__)\(\s*['"](\w+)/g;
const NAMED_FILE = /['"]([\w-]+\.py)['"]/g;

/** Files beside the Python script `path` that its `text` loads: imported, or read by name (`"gate.py"`). */
export function loadedBeside(path, text) {
  const dir = dirname(path);
  const names = [
    ...[...text.matchAll(IMPORT)].flatMap((m) => (m[1] ? [m[1]] : m[2].split(',').map((n) => n.trim().split(/[.\s]/)[0]))),
    ...[...text.matchAll(IMPORT_CALL)].map((m) => m[1]),
  ];
  const files = [...text.matchAll(NAMED_FILE)].map((m) => m[1]);
  const found = new Set();
  for (const name of new Set(names)) {
    if (existsSync(join(dir, `${name}.py`))) found.add(join(dir, `${name}.py`));
    else if (existsSync(join(dir, name, '__init__.py'))) {
      for (const f of readdirSync(join(dir, name))) if (f.endsWith('.py')) found.add(join(dir, name, f));
    }
  }
  for (const file of files) if (existsSync(join(dir, file))) found.add(join(dir, file));
  found.delete(path);
  return [...found];
}

const STARTED = /[\w./~${}"-]*?([\w-]+\.(?:py|sh|zsh|bash|mjs|js|rb|pl))\b/g;

/** Files the shell script `path` names outside its comments, beside it or by a path from `root`. */
export function startedByShell(path, text, root) {
  const lines = text.split('\n').filter((l) => !/^\s*#/.test(l));
  const found = new Set();
  for (const m of lines.join('\n').matchAll(STARTED)) {
    for (const full of [join(dirname(path), basename(m[1])), resolve(root, m[0].replace(/["']/g, ''))]) {
      if (full !== path && existsSync(full)) found.add(realpathSync(full));
    }
  }
  return [...found];
}

// Module names of Python itself (3.9 to 3.12). A file with one of these names
// next to a script is loaded instead, even when only a library asks for it.
const PYTHON_OWN = new Set(
  `
__future__ _abc _aix_support _ast _asyncio _bisect _blake2 _bootlocale _bootsubprocess _bz2 _codecs _codecs_cn
_codecs_hk _codecs_iso2022 _codecs_jp _codecs_kr _codecs_tw _collections _collections_abc _compat_pickle _compression
_contextvars _crypt _csv _ctypes _curses _curses_panel _datetime _dbm _decimal _elementtree _frozen_importlib
_frozen_importlib_external _functools _gdbm _hashlib _heapq _imp _io _json _locale _lsprof _lzma _markupbase _md5 _msi
_multibytecodec _multiprocessing _opcode _operator _osx_support _overlapped _peg_parser _pickle _posixshmem
_posixsubprocess _py_abc _pydatetime _pydecimal _pyio _pylong _queue _random _scproxy _sha1 _sha2 _sha3 _signal
_sitebuiltins _socket _sqlite3 _sre _ssl _stat _statistics _string _strptime _struct _symtable _thread
_threading_local _tkinter _tokenize _tracemalloc _typing _uuid _warnings _weakref _weakrefset _winapi _wmi _zoneinfo
abc aifc antigravity argparse array ast asynchat asyncio asyncore atexit audioop base64 bdb binascii binhex bisect
builtins bz2 cProfile calendar cgi cgitb chunk cmath cmd code codecs codeop collections colorsys compileall concurrent
configparser contextlib contextvars copy copyreg crypt csv ctypes curses dataclasses datetime dbm decimal difflib dis
distutils doctest email encodings ensurepip enum errno faulthandler fcntl filecmp fileinput fnmatch formatter
fractions ftplib functools gc genericpath getopt getpass gettext glob graphlib grp gzip hashlib heapq hmac html http
idlelib imaplib imghdr imp importlib inspect io ipaddress itertools json keyword lib2to3 linecache locale logging lzma
mailbox mailcap marshal math mimetypes mmap modulefinder msilib msvcrt multiprocessing netrc nis nntplib nt ntpath
nturl2path numbers opcode operator optparse os ossaudiodev pathlib pdb pickle pickletools pipes pkgutil platform
plistlib poplib posix posixpath pprint profile pstats pty pwd py_compile pyclbr pydoc pydoc_data pyexpat queue quopri
random re readline reprlib resource rlcompleter runpy sched secrets select selectors shelve shlex shutil signal site
smtpd smtplib sndhdr socket socketserver spwd sqlite3 sre_compile sre_constants sre_parse ssl stat statistics string
stringprep struct subprocess sunau symbol symtable sys sysconfig syslog tabnanny tarfile telnetlib tempfile termios
textwrap this threading time timeit tkinter token tokenize tomllib trace traceback tracemalloc tty turtle turtledemo
types typing unicodedata unittest urllib uu uuid venv warnings wave weakref webbrowser winreg winsound wsgiref xdrlib
xml xmlrpc xxsubtype zipapp zipfile zipimport zlib zoneinfo
`.trim().split(/\s+/),
);
