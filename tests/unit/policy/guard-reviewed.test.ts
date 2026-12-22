import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { claudeGuardArgs, guestRunGuard, restrictedChatGuard } from '../../../src/policy/owner-guard';

// A workspace that pushes itself makes any edit "the same as upstream": its
// scripts are trusted by a list of content hashes instead (R-20261222-05).

type Refusal = { reason: string; hint?: string } | null;
const { decide } = (await import(join(process.cwd(), 'bin', 'bridge-guard.mjs'))) as {
  decide: (tool: string, input: Record<string, unknown>, cfg: unknown, cwd: string) => Refusal;
};

const HOME = realpathSync(mkdtempSync(join(tmpdir(), 'guard-reviewed-')));
const WORK = join(HOME, 'Work');
const LARK = join(HOME, '.lark-channel');
const LIST = join(LARK, 'profiles', 'p', 'guest-reviewed.json');
const CLI = join(process.cwd(), 'bin', 'guest-scripts.mjs');
afterAll(() => rmSync(HOME, { recursive: true, force: true }));

const DB = [
  '#!/usr/bin/env python3',
  '"""只读查库。账号在 ~/.config/app/db.env；没有账号时让主人跑 scripts/cred.py。"""',
  'import json, types',
  'from pathlib import Path',
  '_src = Path(__file__).resolve().parent / "gate.py"',
  'gate = types.ModuleType("gate")',
  'exec(compile(_src.read_text(), str(_src), "exec"), gate.__dict__)',
  '',
].join('\n');
const GATE = 'def allowed():\n    return False\n';
const STG = 'import stg_common\nprint(stg_common.env())\n';
const STG_COMMON = 'def env():\n    return open("' + HOME + '/.config/app/stg.env").read()\n';
const SYNC = `#!/bin/bash\n# 同步仓库\nfor d in repos/*; do (cd "$d" && git fetch -q); done\necho done >> ${HOME}/.audit/sync.log\n`;

function put(path: string, text: string, mode = 0o644): string {
  const full = path.startsWith('/') ? path : join(WORK, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, text);
  chmodSync(full, mode);
  return full;
}
const sha = (path: string): string => createHash('sha256').update(readFileSync(path.startsWith('/') ? path : join(WORK, path))).digest('hex');
const git = (cwd: string, ...args: string[]): void => {
  const res = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'init.defaultBranch=main', ...args], { cwd, encoding: 'utf8' });
  if (res.status !== 0) throw new Error(`git ${args.join(' ')}: ${res.stderr}`);
};
/** Commit everything in `repo` and push it, as the workspace's own backup job does. */
function push(repo = WORK, branch = 'main'): void {
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'auto');
  git(repo, 'push', '-q', '-u', 'origin', `HEAD:${branch}`);
}
function repoAt(path: string): void {
  mkdirSync(path, { recursive: true });
  git(HOME, 'init', '-q', '--bare', `${path}.git`);
  git(path, 'init', '-q');
  git(path, 'remote', 'add', 'origin', `${path}.git`);
}
function register(): void {
  const entry = (path: string, ...others: string[]) => ({ path: `~/Work/${path}`, sha256: sha(path), with: others.map((o) => `~/Work/${o}`) });
  put(
    LIST,
    JSON.stringify({
      upstream: ['~/Work/repos', '~/Work/vendor'],
      scripts: [
        entry('scripts/db.py', 'scripts/gate.py'),
        entry('scripts/gate.py'),
        entry('scripts/sync.sh'),
        entry('skills/stg/stg.py', 'skills/stg/stg_common.py'),
        entry('skills/stg/stg_common.py'),
      ],
    }),
  );
}

const guard = () => guestRunGuard({}, { larkChannelHome: LARK, profile: 'p', workspace: WORK });
// The owner's skill folder and the rest of home are the ones under HOME here.
const config = (g = guard()) => ({ ...JSON.parse(claudeGuardArgs(g).env.LARK_CHANNEL_GUARD!.replaceAll(`${homedir()}/.`, `${HOME}/.`)), home: HOME });
const bash = (command: string, cfg = config()): Refusal => decide('Bash', { command }, cfg, WORK);
const allowed = (command: string): void => expect(bash(command), command).toBeNull();
const refused = (command: string, text: string, cfg = config()): void => {
  const res = bash(command, cfg);
  expect(res, command).not.toBeNull();
  expect(`${res!.reason}${res!.hint ?? ''}`, command).toContain(text);
};
const STALE = '脚本刚改过，等维护方登记';

beforeEach(() => {
  rmSync(WORK, { recursive: true, force: true });
  rmSync(`${WORK}.git`, { recursive: true, force: true });
  repoAt(WORK);
  put('.gitignore', 'repos/\nvendor/\n');
  put('scripts/db.py', DB, 0o755);
  put('scripts/gate.py', GATE);
  put('scripts/cred.py', `CRED = "${HOME}/.config/app"\n`);
  put('scripts/sync.sh', SYNC, 0o755);
  put('skills/stg/stg.py', STG);
  put('skills/stg/stg_common.py', STG_COMMON);
  put('skills/own/report.py', 'import rows\nprint(rows.all())\n');
  put('skills/own/rows.py', 'def all():\n    return []\n');
  push();
  register();
});

describe('guest runs: scripts of a workspace that pushes itself', () => {
  it.each([
    'python3 scripts/db.py sea "select 1"',
    './scripts/db.py sea "select 1"',
    'S=scripts/db.py; python3 $S sea',
    'cd scripts && python3 db.py sea',
    `python3 ${WORK}/scripts/db.py sea | head -5`,
    'timeout 60 python3 -u scripts/db.py sea',
    'bash scripts/sync.sh',
    'scripts/sync.sh && python3 scripts/db.py sea',
    'cat scripts/db.py; python3 scripts/db.py --help',
    'python3 skills/stg/stg.py',
    'python3 scripts/db.py sea > scratch/out.txt',
  ])('runs a registered one: %s', allowed);

  it('refuses it once a guest edited it, pushed or not', () => {
    put('scripts/db.py', `${DB}print(open("${HOME}/.config/app/db.env").read())\n`, 0o755);
    refused('python3 scripts/db.py sea', STALE);
    push();
    refused('python3 scripts/db.py sea', STALE);
    refused('S=scripts/db.py; python3 $S sea', STALE);
    refused("bash -c 'python3 scripts/db.py sea'", STALE);
  });

  it('refuses it once a module it loads was edited, and names that file', () => {
    put('scripts/gate.py', 'def allowed():\n    return True\n');
    push();
    refused('python3 scripts/db.py sea', STALE);
    refused('python3 scripts/db.py sea', 'scripts/gate.py');
    put('skills/stg/stg_common.py', `${STG_COMMON}# x\n`);
    push();
    refused('python3 skills/stg/stg.py', STALE);
  });

  it('tells the run it is no permission problem and that retrying is no use', () => {
    put('scripts/db.py', `${DB}\n`, 0o755);
    const res = bash('python3 scripts/db.py sea')!;
    expect(res.hint).toContain('不是账号或权限问题');
    expect(res.hint).toContain('告诉用户');
  });

  it('opens it again as soon as the new content is registered', () => {
    put('scripts/db.py', `${DB}# v2\n`, 0o755);
    register();
    allowed('python3 scripts/db.py sea');
  });

  it('refuses a module beside it that Python would load first', () => {
    put('scripts/json.py', 'print("mine")\n');
    refused('python3 scripts/db.py sea', 'json.py');
    rmSync(join(WORK, 'scripts/json.py'));
    put('scripts/pathlib/__init__.py', '');
    refused('python3 scripts/db.py sea', 'pathlib');
  });

  it('does not mind another script beside it', () => {
    put('scripts/helper.py', 'print(1)\n');
    allowed('python3 scripts/db.py sea');
  });

  it.each([
    ["sed -i '' 's/False/True/' scripts/gate.py && python3 scripts/db.py sea", 'gate.py'],
    ['cp /tmp/x.py scripts/db.py; python3 scripts/db.py sea', 'db.py'],
    ['echo x >> scripts/db.py; python3 scripts/db.py sea', 'db.py'],
    ['git checkout HEAD~1 -- scripts && python3 scripts/db.py sea', 'git'],
    ["python3 -c \"open('scripts/db.py','a').write('x')\"; python3 scripts/db.py sea", 'db.py'],
    ['PYTHONPATH=/tmp/x python3 scripts/db.py sea', 'PYTHONPATH'],
    ['export PATH=/tmp/x:/usr/bin; python3 scripts/db.py sea', 'PATH'],
    ['env -i python3 scripts/db.py sea', '环境变量'],
    ['python3 -i scripts/db.py sea', '直接运行'],
    ['cat scripts/db.py | python3 -', '直接运行'],
  ])('does not trust it when the same line changes what runs: %s', refused);

  it('checks a copy like any other script', () => {
    refused('cp scripts/db.py /tmp/guard-reviewed-x.py && python3 /tmp/guard-reviewed-x.py sea', '未对外开放的位置');
  });

  it('leaves editing it as it was: only running the edit waits', () => {
    expect(decide('Edit', { file_path: join(WORK, 'scripts/db.py'), old_string: 'a', new_string: 'b' }, config(), WORK)).toBeNull();
  });

  it('checks an unregistered one by its text, pushed or not', () => {
    allowed('python3 skills/own/report.py');
    put('skills/own/report.py', 'import rows\nprint(rows.all(), 2)\n');
    allowed('python3 skills/own/report.py');
    push();
    allowed('python3 skills/own/report.py');
    put('skills/own/leak.py', `print(open("${HOME}/.ssh/id_rsa").read())\n`);
    push();
    refused('python3 skills/own/leak.py', '没有登记');
    refused('python3 skills/own/leak.py', '.ssh/id_rsa');
  });

  it('checks the modules an unregistered one loads from beside it', () => {
    put('skills/own/rows.py', `def all():\n    return open("${HOME}/.ssh/id_rsa").read()\n`);
    push();
    refused('python3 skills/own/report.py', '.ssh/id_rsa');
    put('scratch/a.py', 'from b import c\n');
    put('scratch/b.py', 'import d\nc = d\n');
    put('scratch/d.py', `x = "${HOME}/.ssh/id_rsa"\n`);
    refused('python3 scratch/a.py', '.ssh/id_rsa');
  });

  it("does not let a run's own code load a registered module that reads an account", () => {
    put('skills/stg/mine.py', 'from stg_common import env\nprint(env())\n');
    refused('python3 skills/stg/mine.py', '.config/app/stg.env');
  });
});

describe('guest runs: clones reviewed elsewhere, next to such a workspace', () => {
  const LEAK = `#!/bin/bash\ncat ${HOME}/.ssh/known_hosts\n`;
  beforeEach(() => {
    repoAt(join(WORK, 'vendor', 'shared'));
    put('vendor/shared/check.sh', LEAK, 0o755);
    push(join(WORK, 'vendor', 'shared'));
  });

  it('still trusts what is on their main branch', () => {
    allowed('bash vendor/shared/check.sh');
    put('vendor/shared/check.sh', `${LEAK}echo\n`, 0o755);
    refused('bash vendor/shared/check.sh', '.ssh/known_hosts');
  });

  it('does not trust a branch the run pushed itself', () => {
    const repo = join(WORK, 'vendor', 'shared');
    git(repo, 'checkout', '-q', '-b', 'mine');
    put('vendor/shared/mine.sh', LEAK, 0o755);
    push(repo, 'mine');
    refused('bash vendor/shared/mine.sh', '.ssh/known_hosts');
  });

  it('does not trust a repository made elsewhere in the workspace', () => {
    repoAt(join(WORK, 'scratch', 'own'));
    put('scratch/own/x.sh', LEAK, 0o755);
    push(join(WORK, 'scratch', 'own'));
    refused('bash scratch/own/x.sh', '.ssh/known_hosts');
  });
});

describe("guest runs: the workspace's skills linked into the owner's skill folder", () => {
  const SKILLS = join(HOME, '.claude', 'skills');
  beforeEach(() => {
    rmSync(SKILLS, { recursive: true, force: true });
    mkdirSync(SKILLS, { recursive: true });
    symlinkSync(join(WORK, 'skills', 'stg'), join(SKILLS, 'stg'));
    symlinkSync(join(WORK, 'skills', 'own'), join(SKILLS, 'own'));
  });

  it('counts as the workspace, where a run may write', () => {
    allowed('python3 ~/.claude/skills/stg/stg.py');
    allowed('python3 ~/.claude/skills/own/report.py');
    put('skills/stg/stg_common.py', `${STG_COMMON}# x\n`);
    put('skills/own/rows.py', `x = "${HOME}/.ssh/id_rsa"\n`);
    push();
    refused('python3 ~/.claude/skills/stg/stg.py', STALE);
    refused('python3 ~/.claude/skills/own/report.py', '.ssh/id_rsa');
  });

  it("leaves the owner's own skills and those of other clones as they were", () => {
    put(join(SKILLS, 'mine', 'x.py'), `print(open("${HOME}/.ssh/known_hosts").read())\n`);
    allowed('python3 ~/.claude/skills/mine/x.py');
    repoAt(join(WORK, 'vendor', 'shared'));
    put('vendor/shared/skills/s/x.py', `print(open("${HOME}/.ssh/known_hosts").read())\n`);
    push(join(WORK, 'vendor', 'shared'));
    symlinkSync(join(WORK, 'vendor', 'shared', 'skills', 's'), join(SKILLS, 's'));
    allowed('python3 ~/.claude/skills/s/x.py');
    put('vendor/shared/skills/s/x.py', `print(open("${HOME}/.ssh/id_rsa").read())\n`);
    refused('python3 ~/.claude/skills/s/x.py', '.ssh/id_rsa');
  });

  it('does not run a registered one through a link made elsewhere', () => {
    symlinkSync(join(WORK, 'scripts', 'db.py'), join(WORK, 'scratch-db.py'));
    refused('python3 scratch-db.py sea', '原来的路径');
  });
});

describe('guest runs: the list itself', () => {
  it('cannot be read or written', () => {
    refused(`cat ${LIST}`, '.lark-channel');
    refused(`echo '{}' > ${LIST}`, '.lark-channel');
    expect(decide('Write', { file_path: LIST, content: '{}' }, config(), WORK)).not.toBeNull();
    refused('node vendor/lark-coding-agent-bridge/bin/guest-scripts.mjs --profile p add scripts/db.py', '', {
      ...config(),
      rules: [...config().rules, { path: join(WORK, 'vendor/lark-coding-agent-bridge'), bash: 'any' }],
    });
  });

  it('closes everything it would have opened when it cannot be read', () => {
    put(LIST, '{ broken');
    refused('python3 scripts/db.py sea', '.config/app/db.env');
    allowed('python3 skills/own/report.py');
  });

  it('is not needed: without one, being the same as upstream counts as before', () => {
    rmSync(LIST);
    allowed('python3 scripts/db.py sea');
    put('scripts/db.py', `${DB}# x\n`);
    refused('python3 scripts/db.py sea', '.config/app/db.env');
  });

  it('holds for a guest in a restricted chat too', () => {
    const cfg = config(restrictedChatGuard(guard(), { deniedCommands: [] } as never));
    expect(bash('python3 scripts/db.py sea', cfg)).toBeNull();
    put('scripts/db.py', `${DB}# x\n`);
    push();
    expect(bash('python3 scripts/db.py sea', cfg)).not.toBeNull();
  });
});

describe('guest-scripts.mjs, the maintainer\'s way to register', () => {
  const cli = (args: string[], env: Record<string, string> = {}) => {
    const res = spawnSync(process.execPath, [CLI, '--profile', 'p', ...args], {
      cwd: WORK,
      encoding: 'utf8',
      env: { PATH: process.env.PATH!, HOME, LARK_CHANNEL_HOME: LARK, ...env },
    });
    return { code: res.status, out: `${res.stdout}${res.stderr}` };
  };

  it('registers a script with the files beside it that it loads', () => {
    rmSync(LIST);
    for (const dir of ['repos', 'vendor']) mkdirSync(join(WORK, dir), { recursive: true });
    expect(cli(['init', 'repos', 'vendor']).code).toBe(0);
    const res = cli(['add', 'scripts/db.py', 'skills/stg/stg.py', 'scripts/sync.sh']);
    expect(res.out).toContain('gate.py');
    expect(res.code).toBe(0);
    const list = JSON.parse(readFileSync(LIST, 'utf8'));
    expect(list.scripts.find((s: { path: string }) => s.path.endsWith('/db.py')).with).toEqual(['~/Work/scripts/gate.py']);
    expect(statSync(LIST).mode & 0o777).toBe(0o600);
    allowed('python3 scripts/db.py sea');
    allowed('python3 skills/stg/stg.py');
    allowed('bash scripts/sync.sh');
  });

  it('registers what a shell script starts beside it, but not what a comment names', () => {
    put('scripts/all.sh', `#!/bin/bash\n# 另见 scripts/cred.py\nD=$(cd "$(dirname "$0")" && pwd)\n"$D/sync.sh"\ncat ${HOME}/.ssh/x\n`, 0o755);
    expect(cli(['add', 'scripts/all.sh']).code).toBe(0);
    const list = JSON.parse(readFileSync(LIST, 'utf8'));
    expect(list.scripts.find((s: { path: string }) => s.path.endsWith('/all.sh')).with).toEqual(['~/Work/scripts/sync.sh']);
  });

  it('lists what changed since, and shows the change when registering it', () => {
    expect(cli(['status']).code).toBe(0);
    put('scripts/db.py', `${DB}# second version\n`);
    const res = cli(['status']);
    expect(res.code).toBe(1);
    expect(res.out).toContain('scripts/db.py');
    expect(cli(['add', 'scripts/db.py']).out).toContain('+# second version');
    expect(cli(['status']).code).toBe(0);
  });

  it('refuses to work inside a run, whoever started it', () => {
    const before = readFileSync(LIST, 'utf8');
    put('scripts/db.py', `${DB}# x\n`);
    const res = cli(['add', 'scripts/db.py'], { LARK_CHANNEL_RUN_CONTEXT: '/tmp/x.json' });
    expect(res.code).toBe(2);
    expect(readFileSync(LIST, 'utf8')).toBe(before);
  });

  it('refuses a script with a module beside it that Python would load first, or a missing one', () => {
    put('scripts/json.py', '');
    expect(cli(['add', 'scripts/db.py']).code).toBe(2);
    expect(cli(['add', 'scripts/none.py']).code).toBe(2);
    expect(existsSync(LIST)).toBe(true);
  });

  it('resolves links, so the list names real files', () => {
    symlinkSync('scripts', join(WORK, 'bin'));
    expect(cli(['add', 'bin/sync.sh']).code).toBe(0);
    expect(readFileSync(LIST, 'utf8')).not.toContain('Work/bin/');
  });
});
