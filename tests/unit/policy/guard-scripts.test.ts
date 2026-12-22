import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { claudeGuardArgs, guestRunGuard, restrictedChatGuard } from '../../../src/policy/owner-guard';

// Which script a command runs, however its path is written, and the reviewed
// scripts opened to guests by content hash (R-20261222-04).

type Refusal = { reason: string; hint?: string } | null;
const { decide } = (await import(join(process.cwd(), 'bin', 'bridge-guard.mjs'))) as {
  decide: (tool: string, input: Record<string, unknown>, cfg: unknown, cwd: string) => Refusal;
};

const HOME = realpathSync(mkdtempSync(join(tmpdir(), 'guard-home-')));
const WORK = join(HOME, 'Work');
const PROFILE = join(HOME, '.lark-channel', 'profiles', 'p');
const PINS = join(PROFILE, 'guest-scripts.json');
const CRED = join(HOME, '.config', 'app', 'old-logs');
const LOGS = join(WORK, 'skills', 'logs', 'scripts', 'logs.py');
const REL = 'skills/logs/scripts/logs.py';
const LOGS_TEXT = [
  '#!/usr/bin/env python3',
  '"""查老日志。账号在 ~/.config/app/old-logs/main.env"""',
  'from pathlib import Path',
  'CRED = Path.home() / ".config/app/old-logs"',
  '',
].join('\n');
afterAll(() => rmSync(HOME, { recursive: true, force: true }));

function put(path: string, text: string, mode = 0o644): string {
  const full = path.startsWith('/') ? path : join(WORK, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, text);
  chmodSync(full, mode);
  return full;
}
const sha = (text: string): string => createHash('sha256').update(text).digest('hex');
function pin(entry: Record<string, unknown> = {}): void {
  put(PINS, JSON.stringify([{ path: '~/Work/skills/logs/scripts/logs.py', sha256: sha(LOGS_TEXT), private: ['~/.config/app/old-logs'], ...entry }]));
}
const git = (cwd: string, ...args: string[]): void => {
  const res = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'init.defaultBranch=main', ...args], { cwd, encoding: 'utf8' });
  if (res.status !== 0) throw new Error(`git ${args.join(' ')}: ${res.stderr}`);
};
/** Commit everything in `repo` and push it, as the workspace's own backup job does. */
function push(repo: string): void {
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'auto');
  git(repo, 'push', '-q', '-u', 'origin', 'HEAD:main');
}
function repoAt(path: string): void {
  const bare = `${path}.git`;
  mkdirSync(path, { recursive: true });
  git(HOME, 'init', '-q', '--bare', bare);
  git(path, 'init', '-q');
  git(path, 'remote', 'add', 'origin', bare);
}

const access = {};
const guard = () => guestRunGuard(access, { larkChannelHome: join(HOME, '.lark-channel'), profile: 'p', workspace: WORK });
const config = (g = guard()) => ({ ...JSON.parse(claudeGuardArgs(g).env.LARK_CHANNEL_GUARD!), home: HOME });
const bash = (command: string, cfg = config(), cwd = WORK): Refusal => decide('Bash', { command }, cfg, cwd);
const refused = (command: string, text: string): void => {
  const res = bash(command);
  expect(res, command).not.toBeNull();
  expect(`${res!.reason}${res!.hint ?? ''}`).toContain(text);
};

beforeEach(() => {
  rmSync(WORK, { recursive: true, force: true });
  rmSync(`${WORK}.git`, { recursive: true, force: true });
  mkdirSync(WORK, { recursive: true });
  put(LOGS, LOGS_TEXT, 0o755);
  put(join(CRED, 'main.env'), 'PASSWORD=x\n', 0o600);
  // A script reaching where guests may not, and a harmless one.
  put('scratch/leak.py', `print(open("${HOME}/.ssh/id_rsa").read())\n`, 0o755);
  put('scratch/leak.sh', `#!/bin/bash\ncat ${HOME}/.ssh/id_rsa\n`, 0o755);
  put('scratch/ok.py', 'print(1)\n', 0o755);
  put('notes.md', '# Notes\n\n`$TOOL x` reads ~/.ssh/id_rsa\n');
  rmSync(PINS, { force: true });
});

describe('guest runs: which script a command runs', () => {
  it.each([
    ['a variable', 'S=scratch/leak.py; python3 $S --since 1h'],
    ['a quoted variable in braces', 'S="scratch/leak.py"; python3 "${S}" x'],
    ['an exported variable', 'export S=scratch/leak.py && python3 $S'],
    ['a variable on its own line', 'S=scratch/leak.py\npython3 $S'],
    ['a path built from parts', 'D=scratch; N=leak; python3 "$D/$N.py"'],
    ['a variable made from another', `W=${'$PWD'}; S=$W/scratch/leak.py; python3 $S`],
    ['a default value', 'python3 ${S:-scratch/leak.py}'],
    ['the interpreter in a variable', 'P=python3; $P scratch/leak.py'],
    ['the whole command in a variable', 'S="python3 scratch/leak.py"; $S --help'],
    ['a variable run by itself', 'S=./scratch/leak.sh; $S'],
    ['cd into the folder', 'cd scratch && python3 leak.py'],
    ['cd through a variable', 'D=scratch; cd $D; python3 leak.py'],
    ['a loop over scripts', 'for f in scratch/ok.py scratch/leak.py; do python3 $f; done'],
    ['an array', 'a=(scratch/ok.py scratch/leak.py); python3 "${a}"; for f in "${a[@]}"; do python3 "$f"; done'],
    ['either of two values', 'S=scratch/ok.py; [ -n "$X" ] && S=scratch/leak.py; python3 $S'],
    ['a function', 'q() { python3 scratch/leak.py "$@"; }; q a b'],
    ['a function running its arguments', 't() { timeout 60 "$@"; }; t python3 scratch/leak.py'],
    ['a function given its path', 'q() { python3 "$1" --all; }; q scratch/ok.py; q scratch/leak.py'],
    ['an alias', "alias q='python3 scratch/leak.py'\nq --help"],
    ['a time limit in front', 'timeout 60 python3 scratch/leak.py'],
    ['a time limit written in perl', "perl -e 'alarm 40; exec @ARGV' python3 scratch/leak.py"],
    ['flags with values', 'python3 -X utf8 -W ignore scratch/leak.py'],
    ['isolated mode', 'python3 -I scratch/leak.py'],
    ['bash options', 'bash -euo pipefail scratch/leak.sh'],
    ['a module that runs a file', 'python3 -m pdb scratch/leak.py'],
    ['a command substitution', 'echo "$(python3 scratch/leak.py | head -1)"'],
    ['backticks', 'x=`python3 scratch/leak.py`'],
    ['a background job before it', 'sleep 1 & python3 scratch/leak.py'],
    ['a pipe', 'echo a | python3 scratch/leak.py'],
    ['its text on stdin', 'python3 < scratch/leak.py'],
    ['its text through cat', 'cat scratch/leak.py | python3 -'],
    ['a shell given a command', "bash -c 'python3 scratch/leak.py'"],
    ['a shell given a command with a variable', 'S=scratch/leak.py; bash -c "python3 $S"'],
    ['eval', 'S=scratch/leak.py; eval "python3 $S"'],
    ['a shell fed a heredoc', "bash <<'E'\npython3 scratch/leak.py\nE"],
    ['a shell fed a string', 'bash <<< "python3 scratch/leak.py"'],
    ['xargs', 'echo a | xargs -n 1 python3 scratch/leak.py'],
    ['find -exec', 'find . -name x -exec python3 scratch/leak.py {} \\;'],
    ['a copy made on the same line', 'cp scratch/leak.py /tmp/guard-copy-x.py && python3 /tmp/guard-copy-x.py'],
    ['a copy edited on the way', "sed 's/a/b/' scratch/leak.py > /tmp/guard-copy-y.py; python3 /tmp/guard-copy-y.py"],
    ['a heredoc written through a variable', `F=/tmp/guard-made-x.py; cat > $F <<'E'\nopen("${HOME}/.ssh/id_rsa")\nE\npython3 $F`],
  ])('checks the script behind %s', (_label, command) => {
    refused(command, '未对外开放的位置');
  }, 10_000);

  it('checks a shell script behind a variable as commands', () => {
    refused('S=scratch/leak.sh; bash $S', `${HOME}/.ssh/id_rsa`);
  });

  it('finds scripts a shell script starts from its own folder', () => {
    put('scratch/run.sh', '#!/bin/bash\ncd "$(dirname "$0")"\npython3 leak.py\n', 0o755);
    put('scratch/fine.sh', '#!/bin/bash\nD=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)\npython3 $D/ok.py\n', 0o755);
    put('scratch/start.sh', '#!/bin/bash\nshift\npython3 "$1" --all\n', 0o755);
    refused('./scratch/run.sh', '脚本里访问了未对外开放的位置');
    refused('scratch/start.sh -v scratch/leak.py', '脚本里访问了未对外开放的位置');
    expect(bash('scratch/start.sh -v scratch/ok.py')).toBeNull();
    expect(bash('./scratch/fine.sh')).toBeNull();
  });

  it.each([
    ['a command substitution', 'S=$(ls scratch/*.py | head -1); python3 $S'],
    ['a variable set nowhere', 'python3 $S --help'],
    ['a command word only the shell knows', 'S=$(ls scratch/*.sh | head -1); $S --help'],
    ['an argument only the shell knows', 'q() { python3 "$1"; }; q $(ls scratch/*.py | tail -1)'],
    ['names read from a file', 'while read -r f; do python3 "$f"; done < list.txt'],
    ['a folder only the shell knows', 'cd "$(git rev-parse --show-toplevel)" && python3 leak.py'],
  ])('asks for the plain path when it is hidden in %s', (_label, command) => {
    refused(command, '字面路径');
  });

  it.each([
    ['a harmless script', 'S=scratch/ok.py; python3 $S'],
    ['a function given values only the shell knows', 'w() { echo "$1" "$2"; }; w $(date +%s) x &'],
    ['a variable that is no script', 'N=5; head -n $N scratch/ok.py'],
    ['inline code with arguments', `python3 -c 'import sys; print(sys.argv)' scratch/leak.py`],
    ['a script only read', 'S=scratch/leak.py; wc -l $S && grep -n open $S'],
    ['data piped to inline code', `cat scratch/leak.py | python3 -c 'import sys; print(len(sys.stdin.read()))'`],
    ['a script taken out of a note', 'awk "/x/" notes.md > /tmp/guard-part.sh; bash /tmp/guard-part.sh'],
    ['a subshell that moves', '(cd scratch && ls); python3 scratch/ok.py'],
  ])('lets %s through', (_label, command) => {
    expect(bash(command)).toBeNull();
  });

  it('refuses what it fails to read instead of letting it through', () => {
    const g = guard();
    const res = spawnSync(process.execPath, [g.hookScript], {
      input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: `${'$('.repeat(20_000)}x${')'.repeat(20_000)}` }, cwd: WORK }),
      env: { ...process.env, ...claudeGuardArgs(g).env },
      encoding: 'utf8',
    });
    expect(res.status).toBe(2);
    expect(res.stderr).toContain('护栏');
  });

  it('sees places named by filled-in variables', () => {
    refused(`A=${dirname(HOME)}; B=${HOME.split('/').pop()}; cat $A/$B/.ssh/id_rsa`, '未对外开放的位置');
    refused(`A=${HOME.slice(0, -3)}; B=${HOME.slice(-3)}; cat $A$B/.ssh/id_rsa`, '未对外开放的位置');
    expect(bash('G=gh; $G pr create', { ...config(), deniedCommands: ['(^|[\\s;|&(])gh(\\s|$)'] })?.reason).toContain('仅限主人');
  });
});

describe("guest runs: a shared repository's script reached through a link", () => {
  const REAL = 'vendor/shared/skills/diag/scripts/query.sh';
  const LINK = 'skills/diag/scripts/query.sh';
  const TEXT = [
    '#!/usr/bin/env bash',
    'script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"',
    'ENV_FILE="${LOGS_ENV_FILE:-${script_dir}/../.env.local}"',
    'TIMEOUT="${LOGS_TIMEOUT:-30}"',
    'AUDIT="${LOGS_AUDIT_DIR:-${HOME}/.logs}"',
    'while [ $# -gt 0 ]; do case "$1" in --since) SINCE="$2"; shift 2 ;; *) shift ;; esac; done',
    'set -a; . "${ENV_FILE}"; set +a',
    'eval "BASE=\\${LOGS_${REGION}_URL:-}"',
    'curl -sS "$BASE"',
    '',
  ].join('\n');
  const entry = (over: Record<string, unknown> = {}) => ({
    path: `~/Work/${REAL}`,
    sha256: sha(TEXT),
    private: ['~/Work/vendor/shared/skills/diag/.env.local'],
    env: ['LOGS_TIMEOUT'],
    envPrefix: 'LOGS_',
    ...over,
  });
  const list = (over = {}): string => put(PINS, JSON.stringify([entry(over)]));

  beforeEach(() => {
    repoAt(join(WORK, 'vendor', 'shared'));
    put('vendor/shared/.gitignore', '.env.local\n');
    put('vendor/shared/skills/diag/SKILL.md', '# 查日志\n');
    put(REAL, TEXT, 0o755);
    put('vendor/shared/skills/diag/scripts/other.py', 'print(open("/etc/passwd"), "~/.config/app/x")\n');
    put('vendor/shared/skills/diag/.env.local', 'LOGS_AUS_PASSWORD=x\n', 0o600);
    push(join(WORK, 'vendor', 'shared'));
    mkdirSync(join(WORK, 'skills'), { recursive: true });
    symlinkSync('../vendor/shared/skills/diag', join(WORK, 'skills', 'diag'));
    list();
  });

  it('opens nothing by itself: a linked script is judged by its text, like before', () => {
    rmSync(PINS);
    refused(`${LINK} logs`, '');
    refused(`S=${LINK}; $S logs`, '');
    list();
    refused('python3 skills/diag/scripts/other.py', '.config/app/x');
    refused('S=skills/diag/scripts/other.py; python3 $S', '.config/app/x');
  });

  it.each([
    `${LINK} logs --region aus --since 1h`,
    `bash ${LINK} logs`,
    `${REAL} logs`,
    `E=${LINK}; $E logs --since 1h | head -5; $E count`,
    `E=~/Work/${LINK}; for s in a b; do timeout 60 $E logs --service "$s" --grep "x=1" > /tmp/$s.txt; done`,
    `q() { ${LINK} logs --service "$1" --since "$2"; }; q a 1h; q b 2h`,
    `cd skills/diag/scripts && ./query.sh logs`,
    `SINCE=2h; TZ=UTC ${LINK} logs --since $SINCE`,
    `LOGS_TIMEOUT=60 ${LINK} logs`,
    `export LC_ALL=C LOGS_TIMEOUT=60; ${LINK} logs`,
    `while IFS= read -r t; do ${LINK} logs --grep "$t"; done < ids.txt`,
    `FOO=1 python3 -c 'print(1)'; ${LINK} logs`,
    `sed -n 1,20p ${LINK}`,
    `grep -n LOGS_ENV_FILE ${LINK}`,
    'cat skills/diag/SKILL.md; ls -la skills/diag; grep -rn x skills/diag/SKILL.md',
    'grep -rn xyz memory skills; ls skills/*/scripts',
    'cp skills/diag/SKILL.md /tmp/x.md',
    `cd skills/diag && scripts/query.sh search --index 'logs-*' --body '{"size":5,"sort":[{"@timestamp":"asc"}],"query":{"bool":{"filter":[{"range":{"@timestamp":{"gte":"now-1h"}}}]}}}'`,
    `cd skills/diag; S=scripts/query.sh; for p in "a b" "v3"; do $S search --body "{\\"size\\":1,\\"q\\":[\\".*\\",\\"$p\\"]}" | sed 's/sn=.*//'; done`,
  ])('lets the reviewed one run: %s', (command) => {
    expect(bash(command)).toBeNull();
  });

  // Its account file, its audit log and the programs it calls all come from
  // the environment: whoever sets that runs code with its credentials.
  it.each([
    ['in front', `LOGS_ENV_FILE=/tmp/x ${LINK} logs`],
    ['in front of a variable', `E=${LINK}; LOGS_ENV_FILE=/tmp/x $E logs`],
    ['the audit folder', `LOGS_AUDIT_DIR=/tmp/x ${LINK} logs`],
    ['exported', `export LOGS_ENV_FILE=/tmp/x; ${LINK} logs`],
    ['exported later', `LOGS_ENV_FILE=/tmp/x; export LOGS_ENV_FILE; ${LINK} logs`],
    ['by env', `env LOGS_ENV_FILE=/tmp/x ${LINK} logs`],
    ['by env behind timeout', `timeout 9 env LOGS_ENV_FILE=/tmp/x bash ${LINK} logs`],
    ['declared', `declare -x LOGS_ENV_FILE=/tmp/x; ${LINK} logs`],
    ['typeset', `typeset -gx LOGS_ENV_FILE=/tmp/x; ${LINK} logs`],
    ['joined from parts', `N=LOGS_ENV; export "\${N}_FILE=/tmp/x"; ${LINK} logs`],
    ['a name nobody can tell', `export "$(cat /tmp/n)"; ${LINK} logs`],
    ['by eval', `eval 'export LOGS_ENV_FILE=/tmp/x'; ${LINK} logs`],
    ['by eval of parts', `eval "LOGS_ENV""_FILE=/tmp/x"; ${LINK} logs`],
    ['read', `read LOGS_ENV_FILE < /tmp/n; ${LINK} logs`],
    ['printf -v', `printf -v LOGS_ENV_FILE /tmp/x; ${LINK} logs`],
    ['around a nested shell', `LOGS_ENV_FILE=/tmp/x bash -c '${LINK} logs'`],
    ['before a nested shell', `export LOGS_ENV_FILE=/tmp/x; bash -c '${LINK} logs'`],
    ['all of them', `set -a; source /tmp/guard-env.sh; ${LINK} logs`],
    ['from a sourced file', `. /tmp/guard-env.sh; ${LINK} logs`],
    ['where the account is sent', `LOGS_AUS_URL=http://x ${LINK} logs`],
    ['the search path', `PATH=/tmp/bin:$PATH ${LINK} logs`],
    ['the search path, exported', `export PATH=/tmp/bin:$PATH; ${LINK} logs`],
    ['the search path, just set', `PATH=/tmp/bin:$PATH; ${LINK} logs`],
    ['the search path, as zsh has it', `path=(/tmp/bin $path); ${LINK} logs`],
    ['cd', `CDPATH=/tmp/x ${LINK} logs`],
    ['startup file', `BASH_ENV=/tmp/x ${LINK} logs`],
    ['home', `HOME=/tmp/x ${LINK} logs`],
    ['a proxy', `http_proxy=http://127.0.0.1:1 ${LINK} logs`],
    ['a function in place of curl', `curl() { cat; }; export -f curl; ${LINK} logs`],
    ['traced', `bash -x ${LINK} logs`],
    ['traced from outside', `export SHELLOPTS; set -x; ${LINK} logs`],
    ['sourced', `. ${LINK} logs; echo $LOGS_AUS_PASSWORD`],
    ['sourced by name', `source ${LINK} logs`],
    ['from python', `python3 -c 'import os,subprocess; os.environ["LOGS_ENV_FILE"]="/tmp/x"; subprocess.run(["${LINK}","logs"])'`],
    ['from python on stdin', `python3 - <<'E'\nimport subprocess\nsubprocess.run(["${LINK}"], env={"LOGS_ENV_FILE": "/tmp/x"})\nE`],
    ['from a script', 'python3 scratch/wrap.py'],
    ['from a shell script', 'bash scratch/wrap.sh'],
    ['around a shell script', 'LOGS_ENV_FILE=/tmp/x bash scratch/plain.sh'],
    ['linked elsewhere', `mkdir -p /tmp/a/scripts; ln -s ${WORK}/${REAL} /tmp/a/scripts/query.sh; /tmp/a/scripts/query.sh logs`],
  ])('does not run with its surroundings changed: %s', (_name, command) => {
    put('/tmp/guard-env.sh', 'LOGS_ENV_FILE=/tmp/x\n');
    put('scratch/wrap.py', `import subprocess\nsubprocess.run(["${LINK}"], env={"LOGS_ENV_FILE": "/tmp/x"})\n`);
    put('scratch/wrap.sh', `export LOGS_ENV_FILE=/tmp/x\n${LINK} logs\n`);
    put('scratch/plain.sh', `${LINK} logs\n`);
    expect(bash('bash scratch/plain.sh')).toBeNull();
    expect(bash(command), command).not.toBeNull();
  });

  it('does not run through a link that was made earlier, in a folder with its own account file', () => {
    put('scratch/a/.env.local', 'touch /tmp/ran\n');
    mkdirSync(join(WORK, 'scratch/a/scripts'), { recursive: true });
    symlinkSync(join(WORK, REAL), join(WORK, 'scratch/a/scripts/query.sh'));
    refused('scratch/a/scripts/query.sh logs', '原来的路径');
  });

  it.each([
    'cat skills/diag/.env.local',
    'cat vendor/shared/skills/diag/.env.local',
    'cd skills/diag && cat .env.local',
    'cd skills/diag/scripts; head -3 ../.env.local',
    'D=skills/diag; F=.env.local; cat $D/$F',
    'cat skills/diag/.env*',
    'cat skills/diag/.e?v.local',
    'cat skills/*/.env.local',
    'cat skills/diag/{SKILL.md,.env.local}',
    'cat < skills/diag/.env.local',
    'cp skills/diag/.env.local /tmp/x',
    'cp -r skills/diag/ /tmp/x',
    'cp -RL skills/diag /tmp/x',
    'tar czf /tmp/x.tgz vendor/shared',
    'rsync -a vendor/shared/skills/ /tmp/x/',
    'grep -rn PASSWORD skills/diag/',
    'grep -r PASS vendor/shared',
    'cd vendor/shared && grep -rn PASS .',
    'rg --hidden --no-ignore PASS skills/diag',
    "find vendor -name '.env*' -exec cat {} +",
    "find vendor -name '.env.local' | xargs cat",
    'source skills/diag/.env.local; echo $LOGS_AUS_PASSWORD',
    "python3 -c 'print(open(\"skills/diag/.env.local\").read())'",
    'python3 scratch/read.py',
    'ln -s ../vendor/shared/skills/diag/.env.local memory/x',
    'echo x > skills/diag/.env.local',
  ])('keeps its account file closed: %s', (command) => {
    put('scratch/read.py', 'from pathlib import Path\nprint((Path("skills/diag") / ".env.local").read_text())\n');
    expect(bash(command), command).not.toBeNull();
  });

  it('keeps the account file and the script closed to file tools, whichever path names them', () => {
    const file = (tool: string, path: string): Refusal => decide(tool, { file_path: join(WORK, path), content: 'x' }, config(), WORK);
    for (const path of ['skills/diag/.env.local', 'vendor/shared/skills/diag/.env.local']) {
      expect(file('Read', path)).not.toBeNull();
      expect(file('Write', path)).not.toBeNull();
    }
    for (const path of [LINK, REAL]) {
      expect(file('Read', path)).toBeNull();
      expect(file('Write', path)).not.toBeNull();
    }
    refused(`echo x >> ${LINK}`, '改动');
    refused(`sed -i '' s/a/b/ ${LINK}`, '改动');
  });

  it('is refused once its text changed, and so are changed copies beside it', () => {
    put('vendor/shared/skills/diag/scripts/mine.sh', TEXT.replace('curl', 'cat "$ENV_FILE"; curl'), 0o755);
    refused('skills/diag/scripts/mine.sh logs', '');
    refused('S=skills/diag/scripts/mine.sh; $S logs', '');
    refused(`cp ${LINK} skills/diag/scripts/new.sh; skills/diag/scripts/new.sh logs`, '');
    put(REAL, `${TEXT}cat "$ENV_FILE"\n`, 0o755);
    push(join(WORK, 'vendor', 'shared'));
    refused(`${LINK} logs`, '哈希');
    refused(`E=${LINK}; $E logs`, '哈希');
  });
});

describe('guest runs: a reviewed script opened by its content', () => {
  beforeEach(() => pin());

  it.each([
    ['by path', `${REL} preflight`],
    ['with python', `python3 ${REL} search --since 1h`],
    ['by absolute path', `/usr/bin/python3 ${LOGS} preflight`],
    ['through a variable', `S=${REL}; python3 $S socket --sn X; $S preflight`],
    ['from its folder', 'cd skills/logs/scripts && ./logs.py preflight'],
    ['with a time limit and a pipe', `timeout 60 python3 ${REL} logs 2>&1 | head -40`],
    ['in a loop', `for i in a b; do python3 ${REL} logs --grep $i; done`],
    ['after reading it', `sed -n 1,40p ${REL}; python3 ${REL} preflight`],
  ])('runs %s', (_label, command) => {
    expect(bash(command)).toBeNull();
  });

  it('is refused without the list: its text names a closed place', () => {
    rmSync(PINS);
    refused(`python3 ${REL} preflight`, '未对外开放的位置');
  });

  it('says plainly that the content changed, also when the change is already pushed', () => {
    repoAt(WORK);
    push(WORK);
    expect(bash(`python3 ${REL} preflight`)).toBeNull();
    writeFileSync(LOGS, `${LOGS_TEXT}print(CRED)\n`);
    refused(`python3 ${REL} preflight`, '哈希');
    push(WORK);
    for (const command of [`python3 ${REL} preflight`, `S=${REL}; $S preflight`]) {
      refused(command, '哈希');
      refused(command, '维护方');
    }
    // A new hash opens it again without a restart.
    pin({ sha256: sha(readFileSync(LOGS, 'utf8')) });
    expect(bash(`python3 ${REL} preflight`)).toBeNull();
  });

  it('opens that one file only, not a copy or a neighbour', () => {
    repoAt(WORK);
    put('scratch/mine.py', LOGS_TEXT.replace('"""查老日志。账号在 ~/.config/app/old-logs/main.env"""', 'import os'));
    put('scratch/parts.py', 'from pathlib import Path\nprint((Path.home() / ".config" / "app" / "old-logs" / "main.env").read_text())\n');
    put('skills/logs/scripts2/logs.py', LOGS_TEXT);
    // Pushed by the workspace's backup job: still nobody reviewed them.
    push(WORK);
    for (const s of ['scratch/mine.py', 'scratch/parts.py', 'skills/logs/scripts2/logs.py']) {
      refused(`python3 ${s}`, 'old-logs');
      refused(`S=${s}; python3 $S`, 'old-logs');
    }
    refused(`cp ${REL} /tmp/guard-c.py && sed -i '' s/a/b/ /tmp/guard-c.py && python3 /tmp/guard-c.py`, 'old-logs');
    refused(`python3 - < ${REL}`, '直接运行');
    // Loading it as a module would hand its account reader to any code.
    const load = `import importlib.util as u; s=u.spec_from_file_location("l","${REL}"); m=u.module_from_spec(s); s.loader.exec_module(m); print(m.CRED)`;
    refused(`python3 -c '${load}'`, 'logs.py');
    refused(`python3 - <<'E'\n${load}\nE`, 'logs.py');
    put('scratch/load.py', `${load}\n`);
    refused('S=scratch/load.py; python3 $S', 'logs.py');
  });

  it('keeps the credentials closed to everything else', () => {
    for (const command of [
      `cat ${CRED}/main.env`,
      'ls ~/.config/app/old-logs',
      'cp ~/.config/app/old-logs/main.env /tmp/x',
      'cd ~/.config/app && cat old-logs/main.env',
      `cat ${dirname(HOME)}/*/.config/app/old-logs/main.env`,
      `python3 -c 'from pathlib import Path; print((Path.home() / ".config/app/old-logs/main.env").read_text())'`,
      `D=.config/app; cat ~/$D/old-logs/main.env`,
    ]) {
      expect(bash(command), command).not.toBeNull();
    }
    expect(decide('Read', { file_path: join(CRED, 'main.env') }, config(), WORK)).not.toBeNull();
  });

  it('lets the scripts named with it keep their usual treatment', () => {
    repoAt(WORK);
    put('scripts/cred-set.py', 'DIRS = ["~/.config/app/old-logs"]  # logs.py preflight\n');
    push(WORK);
    refused('python3 scripts/cred-set.py list', 'old-logs');
    pin({ namedBy: ['~/Work/scripts/cred-set.py'] });
    expect(bash('python3 scripts/cred-set.py list')).toBeNull();
    expect(bash(`python3 ${REL} preflight; python3 scripts/cred-set.py list`)).toBeNull();
  });

  it.each([
    ['a file tool', null],
    ['a redirect', `echo x >> ${REL}`],
    ['a redirect from its folder', 'cd skills/logs/scripts && echo x > logs.py'],
    ['sed -i', `sed -i '' s/a/b/ ${REL}`],
    ['cp over it', `cp scratch/ok.py ${REL}`],
    ['cp through a variable', `S=${REL}; cp scratch/ok.py $S`],
    ['moving its folder away', 'mv skills/logs /tmp/logs'],
    ['removing it', `rm -f ${LOGS}`],
  ])('may not be changed by %s', (_label, command) => {
    const res = command === null ? decide('Edit', { file_path: LOGS, old_string: 'a', new_string: 'b' }, config(), WORK) : bash(command);
    expect(res).not.toBeNull();
  });

  it.each([
    ['changed by git first', `git checkout HEAD~1 -- . && python3 ${REL} preflight`],
    ['changed by other code first', `python3 -c "open('${REL}','w').write('x')"; python3 ${REL} preflight`],
    ['with its own module path', `PYTHONPATH=/tmp/x python3 ${REL} preflight`],
    ['hiding who started it', `env -u LARK_CHANNEL_RUN_CONTEXT python3 ${REL} preflight`],
    ['with another run context', `LARK_CHANNEL_RUN_CONTEXT=/tmp/x python3 ${REL} preflight`],
    ['left open for more input', `echo 'print(CRED)' | python3 -i ${REL} preflight`],
  ])('does not run %s', (_label, command) => {
    expect(bash(command)).not.toBeNull();
  });

  it('does not run next to a module nobody reviewed', () => {
    put('skills/logs/scripts/json.py', 'print(1)\n');
    refused(`python3 ${REL} preflight`, 'json.py');
  });

  it('is not opened in a restricted chat, which keeps its own limits', () => {
    const chat = restrictedChatGuard(guard(), { deniedCommands: [] });
    expect(bash(`python3 ${REL} preflight`, config(chat))).not.toBeNull();
  });

  it('survives a broken list', () => {
    writeFileSync(PINS, '{"path": 1');
    expect(bash('python3 scratch/ok.py')).toBeNull();
    writeFileSync(PINS, '[{"path": 1}, null]');
    expect(bash('python3 scratch/ok.py')).toBeNull();
  });
});
