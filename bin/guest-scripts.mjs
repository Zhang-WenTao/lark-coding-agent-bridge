#!/usr/bin/env node
// The maintainer's tool for `guest-reviewed.json` (see guest-reviewed.mjs):
//   guest-scripts.mjs --profile <name> init <folder>…            clones trusted by their main branch
//   guest-scripts.mjs --profile <name> add <script>… [--with a,b] register the content as it is now
//   guest-scripts.mjs --profile <name> remove <script>…
//   guest-scripts.mjs --profile <name> status                     what changed since (exit 1 when any)
// Read a script, and the change this prints, before registering it: guests may
// run it from then on without its text being checked.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { changedFile, contentHash, loadReviewed, loadedBeside, shadowingModule, startedByShell } from './guest-reviewed.mjs';

const home = realpathSync(homedir());
const short = (p) => (p.startsWith(`${home}/`) ? `~${p.slice(home.length)}` : p);

function fail(message) {
  console.error(message);
  process.exit(2);
}

function real(arg) {
  const path = resolve(arg.replace(/^~(?=\/|$)/, home));
  if (!existsSync(path)) fail(`没有这个文件：${arg}`);
  return realpathSync(path);
}

const git = (dir, ...args) => spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', maxBuffer: 1 << 26 });

/** Everything `path` loads or starts from the same workspace, and what that loads in turn. */
function needed(path, root, seen = new Set([path])) {
  const text = readFileSync(path, 'utf8');
  const shell = /\.(?:ba|z)?sh$/.test(path) || /^#!.*sh\b/.test(text);
  const next = path.endsWith('.py') ? loadedBeside(path, text) : shell ? startedByShell(path, text, root) : [];
  for (const file of next) {
    if (seen.has(file)) continue;
    seen.add(file);
    needed(file, root, seen);
  }
  return [...seen].filter((f) => f !== path);
}

/** The change since the registered content, from the repository's history when it is there. */
function showChange(path, sha256) {
  const dir = dirname(path);
  const root = git(dir, 'rev-parse', '--show-toplevel').stdout.trim();
  if (!root) return console.log('  （不在 git 仓库里，看不到改动）');
  const name = relative(realpathSync(root), path);
  const commits = git(root, 'log', '--format=%H', '-n', '200', '--', name).stdout.split('\n').filter(Boolean);
  for (const commit of commits) {
    const old = spawnSync('git', ['-C', root, 'show', `${commit}:${name}`], { maxBuffer: 1 << 26 }).stdout;
    if (createHash('sha256').update(old).digest('hex') === sha256) return console.log(git(root, 'diff', commit, '--', name).stdout);
  }
  console.log('  （登记的版本不在最近 200 次提交里，请看全文）');
}

const args = process.argv.slice(2);
const at = args.indexOf('--profile');
const profile = at === -1 ? undefined : args.splice(at, 2)[1];
const withAt = args.indexOf('--with');
const given = withAt === -1 ? undefined : (args.splice(withAt, 2)[1] ?? '').split(',').filter(Boolean).map(real);
const [verb, ...rest] = args;
if (!profile || !/^[\w-]+$/.test(profile) || !['init', 'add', 'remove', 'status'].includes(verb)) fail('用法：guest-scripts.mjs --profile <name> init|add|remove|status …');
// Registering is the maintainer's review: not for a run, the owner's included.
if (process.env.LARK_CHANNEL_RUN_CONTEXT) fail('登记由维护方在宿主机终端做，agent 的任务里不能用。');

const file = join(process.env.LARK_CHANNEL_HOME ?? join(home, '.lark-channel'), 'profiles', profile, 'guest-reviewed.json');
const list = loadReviewed(file, home) ?? { upstream: [], scripts: [] };

function save() {
  const text = JSON.stringify(
    {
      upstream: list.upstream.map(short),
      scripts: list.scripts
        .sort((a, b) => a.path.localeCompare(b.path))
        .map((s) => ({ path: short(s.path), sha256: s.sha256, ...(s.with.length > 0 ? { with: s.with.map(short) } : {}) })),
    },
    null,
    1,
  );
  writeFileSync(`${file}.tmp`, `${text}\n`, { mode: 0o600 });
  chmodSync(`${file}.tmp`, 0o600);
  renameSync(`${file}.tmp`, file);
}

function put(path, others) {
  const sha256 = contentHash(path);
  const old = list.scripts.find((s) => s.path === path);
  if (old && old.sha256 !== sha256) {
    console.log(`改动 ${short(path)}`);
    showChange(path, old.sha256);
  }
  const entry = { path, sha256, with: others ?? old?.with ?? [] };
  list.scripts = [...list.scripts.filter((s) => s.path !== path), entry];
  return entry;
}

if (verb === 'init') {
  list.upstream = rest.map(real);
  for (const dir of list.upstream) if (!statSync(dir).isDirectory()) fail(`不是目录：${dir}`);
  save();
  console.log(`按主分支信任的仓库目录：${list.upstream.map(short).join('、') || '无'}`);
} else if (verb === 'add') {
  if (rest.length === 0) fail('要登记哪个脚本？');
  for (const path of rest.map(real)) {
    const root = git(dirname(path), 'rev-parse', '--show-toplevel').stdout.trim() || dirname(path);
    const others = given ?? needed(path, root);
    const entry = put(path, others);
    for (const other of others) put(other, list.scripts.find((s) => s.path === other)?.with ?? []);
    const shadow = shadowingModule(entry);
    if (shadow) fail(`没有登记：${short(shadow)} 和 Python 自带的模块同名，会先被加载`);
    console.log(`登记 ${short(path)} ${entry.sha256.slice(0, 12)}${others.length > 0 ? `，连同 ${others.map(short).join('、')}` : ''}`);
  }
  save();
} else if (verb === 'remove') {
  const gone = rest.map((p) => resolve(p.replace(/^~(?=\/|$)/, home)));
  list.scripts = list.scripts.filter((s) => !gone.includes(s.path));
  save();
} else {
  const stale = list.scripts.map((s) => [s, changedFile(s, list) ?? shadowingModule(s)]).filter(([, changed]) => changed);
  for (const [s, changed] of stale) console.log(`${short(s.path)} 等登记${changed === s.path ? '' : `（${short(changed)} 变了）`}`);
  console.log(`登记 ${list.scripts.length} 个，等登记 ${stale.length} 个`);
  if (stale.length > 0) process.exit(1);
}
