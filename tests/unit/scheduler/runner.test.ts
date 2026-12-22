import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ startRunFlow: vi.fn(), recordRunSessionEvent: vi.fn() }));

vi.mock('../../../src/bot/run-flow', () => ({
  startRunFlow: mocks.startRunFlow,
  recordRunSessionEvent: mocks.recordRunSessionEvent,
}));

const { runScheduledJob, jobScopeId } = await import('../../../src/scheduler/runner');
const { createDefaultProfileConfig } = await import('../../../src/config/profile-schema');
import type { AgentEvent } from '../../../src/agent/types';
import type { ScheduledJob } from '../../../src/scheduler/types';

const OWNER = 'ou_owner';

const sent: Array<{ chatId: string; payload: Record<string, unknown>; opts?: unknown }> = [];

const profileConfig = createDefaultProfileConfig({
  agentKind: 'claude',
  accounts: { app: { id: 'cli_test', secret: '${APP_SECRET}', tenant: 'feishu' } },
});

function makeDeps(
  overrides: { clear?: () => void; setCwd?: () => void; preferences?: Record<string, unknown> } = {},
) {
  return {
    channel: {
      send: vi.fn(async (chatId: string, payload: Record<string, unknown>, opts?: unknown) => {
        sent.push({ chatId, payload, ...(opts ? { opts } : {}) });
        return { messageId: 'om_out' };
      }),
      botIdentity: { openId: 'ou_bot', name: 'bot' },
    },
    executor: {},
    sessions: { clear: overrides.clear ?? vi.fn(), getRaw: vi.fn(), resumeFor: vi.fn() },
    workspaces: { setCwd: overrides.setCwd ?? vi.fn(), cwdFor: vi.fn() },
    controls: {
      profile: 'claude',
      profileConfig,
      cfg: { accounts: profileConfig.accounts, preferences: overrides.preferences ?? {} },
      botOwnerId: OWNER,
      ownerRefreshState: 'ok',
    },
  } as never;
}

function job(overrides: Partial<ScheduledJob> = {}): ScheduledJob {
  return {
    id: 'abc123',
    prompt: '看一下昨天的日志',
    schedule: { kind: 'cron', expr: '0 9 * * *' },
    chatId: 'oc_chat',
    chatType: 'group',
    creatorId: OWNER,
    session: 'fresh',
    enabled: true,
    createdAt: 0,
    ...overrides,
  };
}

/** A flow whose run emits `events` then completes. */
function flowEmitting(events: AgentEvent[]) {
  return {
    ok: true as const,
    execution: {
      runId: 'run_1',
      handle: { interrupted: false, run: { stop: vi.fn() } },
      subscribe: () => ({
        async *[Symbol.asyncIterator]() {
          for (const event of events) yield event;
        },
      }),
    },
    policy: { policyFingerprint: 'fp' },
    cwdRealpath: '/repo',
  };
}

const answer: AgentEvent[] = [
  { type: 'text', delta: '昨天有两次构建失败' },
  { type: 'done', terminationReason: 'normal' },
];

beforeEach(() => {
  sent.length = 0;
  mocks.startRunFlow.mockReset();
  mocks.recordRunSessionEvent.mockReset();
});

/** A flow whose agent says something, then keeps working until stopped. */
function flowThatNeverEnds() {
  let wake!: () => void;
  const stopped = new Promise<void>((resolve) => {
    wake = resolve;
  });
  const stop = vi.fn(async () => wake());
  return {
    stop,
    flow: {
      ok: true as const,
      execution: {
        runId: 'run_1',
        handle: { interrupted: false, run: { stop } },
        subscribe: () => ({
          async *[Symbol.asyncIterator]() {
            yield { type: 'text', delta: '巡检做到一半' } as AgentEvent;
            await stopped;
          },
        }),
      },
      policy: { policyFingerprint: 'fp' },
      cwdRealpath: '/repo',
    },
  };
}

describe('scheduled job runs', () => {
  it('stops a run that outlasts cronRunMaxMinutes and records it as failed', async () => {
    vi.useFakeTimers();
    try {
      const { stop, flow } = flowThatNeverEnds();
      mocks.startRunFlow.mockResolvedValue(flow);

      const pending = runScheduledJob(makeDeps({ preferences: { cronRunMaxMinutes: 1 } }), job());
      await vi.advanceTimersByTimeAsync(59_000);
      expect(stop).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_000);
      const record = await pending;

      expect(stop).toHaveBeenCalled();
      expect(record.ok).toBe(false);
      expect(record.terminal).toBe('max_duration');
      expect(record.error).toContain('1 分钟上限');
      // What it had done so far still reaches the chat.
      expect(JSON.stringify(sent[0]?.payload)).toContain('巡检做到一半');
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves a run that finishes inside the cap alone', async () => {
    mocks.startRunFlow.mockResolvedValue(flowEmitting(answer));
    const record = await runScheduledJob(makeDeps({ preferences: { cronRunMaxMinutes: 30 } }), job());
    expect(record.ok).toBe(true);
    expect(record.terminal).toBe('done');
  });

  it('runs the job and delivers the answer to its chat', async () => {
    mocks.startRunFlow.mockResolvedValue(flowEmitting(answer));
    const deps = makeDeps();

    const record = await runScheduledJob(deps, job());

    expect(record.ok).toBe(true);
    expect(record.terminal).toBe('done');
    expect(sent).toHaveLength(1);
    expect(sent[0]?.chatId).toBe('oc_chat');
    expect(JSON.stringify(sent[0]?.payload)).toContain('昨天有两次构建失败');
    expect(JSON.stringify(sent[0]?.payload)).toContain('abc123');
  });

  it('runs under its own scope and remembers the job’s working directory', async () => {
    mocks.startRunFlow.mockResolvedValue(flowEmitting(answer));
    const setCwd = vi.fn();
    const deps = makeDeps({ setCwd });

    await runScheduledJob(deps, job({ cwd: '/repo/service' }));

    expect(setCwd).toHaveBeenCalledWith(jobScopeId('abc123'), '/repo/service');
    expect(mocks.startRunFlow).toHaveBeenCalledWith(
      expect.objectContaining({
        scopeId: 'cron:abc123',
        scope: expect.objectContaining({ source: 'cron', actorId: OWNER, chatId: 'oc_chat' }),
      }),
    );
  });

  it('starts a fresh session by default and keeps one when asked to continue', async () => {
    mocks.startRunFlow.mockResolvedValue(flowEmitting(answer));
    const clear = vi.fn();

    await runScheduledJob(makeDeps({ clear }), job());
    expect(clear).toHaveBeenCalledWith('cron:abc123');

    clear.mockClear();
    await runScheduledJob(makeDeps({ clear }), job({ session: 'continue' }));
    expect(clear).not.toHaveBeenCalled();
  });

  it('refuses to run when the creator lost access, without starting the agent', async () => {
    const deps = makeDeps();
    // Not the owner, not on any allowlist.
    const record = await runScheduledJob(deps, job({ creatorId: 'ou_stranger' }));

    expect(record.ok).toBe(false);
    expect(record.error).toContain('创建者已无权限');
    expect(mocks.startRunFlow).not.toHaveBeenCalled();
    expect(sent).toHaveLength(0);
  });

  it('reports a rejected run instead of delivering an empty answer', async () => {
    mocks.startRunFlow.mockResolvedValue({
      ok: false,
      rejectReason: { code: 'run-already-active', userVisible: '当前会话已有运行在执行' },
    });

    const record = await runScheduledJob(makeDeps(), job());

    expect(record.ok).toBe(false);
    expect(record.error).toContain('当前会话已有运行在执行');
    expect(sent).toHaveLength(0);
  });

  it('marks a failed agent run as failed', async () => {
    mocks.startRunFlow.mockResolvedValue(
      flowEmitting([{ type: 'error', message: 'claude exited 1', terminationReason: 'failed' }]),
    );

    const record = await runScheduledJob(makeDeps(), job());

    expect(record.ok).toBe(false);
    expect(record.terminal).toBe('error');
  });

  it('delivers into the topic it was created in, falling back to chat level', async () => {
    mocks.startRunFlow.mockResolvedValue(flowEmitting(answer));
    const deps = makeDeps();
    const topicJob = job({ threadId: 'omt_1', anchorMessageId: 'om_anchor', chatType: 'topic' });

    await runScheduledJob(deps, topicJob);
    expect(sent[0]?.opts).toEqual({ replyTo: 'om_anchor', replyInThread: true });

    // Anchor gone (recalled message): the result still has to arrive.
    sent.length = 0;
    mocks.startRunFlow.mockResolvedValue(flowEmitting(answer));
    const failingDeps = makeDeps();
    (failingDeps as { channel: { send: ReturnType<typeof vi.fn> } }).channel.send = vi
      .fn()
      .mockRejectedValueOnce(new Error('message not found'))
      .mockImplementationOnce(async (chatId: string, payload: Record<string, unknown>) => {
        sent.push({ chatId, payload });
        return { messageId: 'om_out' };
      });

    await runScheduledJob(failingDeps, topicJob);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.opts).toBeUndefined();
  });

  it('skips delivery when the agent produced nothing', async () => {
    mocks.startRunFlow.mockResolvedValue(
      flowEmitting([{ type: 'done', terminationReason: 'normal' }]),
    );

    const record = await runScheduledJob(makeDeps(), job());

    expect(record.ok).toBe(true);
    expect(sent).toHaveLength(0);
  });
});

describe('scheduled runs and knowledge', () => {
  it('carries the originating chat’s memory and the skill index into the prompt', async () => {
    mocks.startRunFlow.mockResolvedValue(flowEmitting(answer));
    const { mkdtemp, mkdir, writeFile } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { KnowledgeStore } = await import('../../../src/knowledge/store');

    const dir = await mkdtemp(join(tmpdir(), 'lcb-cron-knowledge-'));
    const store = new KnowledgeStore(join(dir, 'knowledge'));
    await store.ensure();
    await store.addMemory({ kind: 'chat', scopeId: 'oc_chat' }, '这个群关注 eur 区域');
    await mkdir(join(store.skillsDir, 'sweep'), { recursive: true });
    await writeFile(join(store.skillsDir, 'sweep', 'SKILL.md'), '---\nname: sweep\ndescription: 巡检\n---\n');

    const deps = makeDeps();
    (deps as { controls: { knowledge?: unknown } }).controls.knowledge = store;

    await runScheduledJob(deps, job());

    const prompt = mocks.startRunFlow.mock.calls[0]?.[0]?.prompt as string;
    expect(prompt).toContain('<bridge_knowledge>');
    expect(prompt).toContain('这个群关注 eur 区域');
    expect(prompt).toContain('sweep');
    expect(prompt).toContain('看一下昨天的日志');
  });

  it('runs without a knowledge store at all', async () => {
    mocks.startRunFlow.mockResolvedValue(flowEmitting(answer));
    await runScheduledJob(makeDeps(), job());
    const prompt = mocks.startRunFlow.mock.calls[0]?.[0]?.prompt as string;
    expect(prompt).not.toContain('bridge_knowledge');
  });
});

describe('scheduled runs into an external group', () => {
  const promptFor = async (get: () => Promise<unknown>, overrides: Partial<ScheduledJob> = {}) => {
    mocks.startRunFlow.mockResolvedValue(flowEmitting(answer));
    const deps = makeDeps();
    (deps as { channel: Record<string, unknown> }).channel.rawClient = { im: { v1: { chat: { get } } } };
    await runScheduledJob(deps, job(overrides));
    return mocks.startRunFlow.mock.calls.at(-1)?.[0]?.prompt as string;
  };

  it('says so, says when it could not be read, and adds nothing for our own groups and private chats', async () => {
    expect(await promptFor(async () => ({ data: { external: true } }))).toContain('飞书标为外部群');
    expect(await promptFor(async () => { throw new Error('down'); })).toContain('未知');
    expect(await promptFor(async () => ({ data: { external: false } }))).not.toContain('外部群');
    const get = vi.fn(async () => ({ data: { external: true } }));
    expect(await promptFor(get, { chatType: 'p2p' })).not.toContain('外部群');
    expect(get).not.toHaveBeenCalled();
  });
});

describe('scheduled runs someone else made', () => {
  const GUEST = 'ou_guest';

  async function readRunContext(): Promise<Record<string, unknown>> {
    const { readFile } = await import('node:fs/promises');
    const file = mocks.startRunFlow.mock.calls[0]?.[0]?.runContextFile as string;
    expect(file).toBeTruthy();
    return JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
  }

  function depsWithAccess(access: Record<string, unknown>) {
    const deps = makeDeps();
    const controls = (deps as { controls: { profileConfig: typeof profileConfig } }).controls;
    controls.profileConfig = { ...profileConfig, access: { ...profileConfig.access, ...access } } as typeof profileConfig;
    return deps;
  }

  it('runs the owner’s job unfenced, and says so to the owner-only scripts', async () => {
    mocks.startRunFlow.mockResolvedValue(flowEmitting(answer));
    await runScheduledJob(makeDeps(), job());

    const args = mocks.startRunFlow.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(args.guard).toBeUndefined();
    expect(await readRunContext()).toMatchObject({
      scope: 'cron:abc123',
      chatId: 'oc_chat',
      mode: 'group',
      ownerRun: true,
      publicDm: false,
      source: 'cron',
      jobId: 'abc123',
      messageIds: [],
      senders: [{ openId: OWNER, type: 'user' }],
    });
  });

  it('fences a guest’s job the way their own message in that group would be', async () => {
    mocks.startRunFlow.mockResolvedValue(flowEmitting(answer));
    const deps = depsWithAccess({ allowedChats: ['oc_chat'], guestDeniedTools: ['mcp__jira'] });

    const record = await runScheduledJob(deps, job({ creatorId: GUEST, creatorName: '小王' }));

    expect(record.ok).toBe(true);
    const args = mocks.startRunFlow.mock.calls[0]?.[0] as { guard?: { deniedTools: string[] }; cwd?: string };
    expect(args.guard?.deniedTools).toContain('mcp__jira');
    expect(args.cwd).toBeUndefined();
    expect(await readRunContext()).toMatchObject({
      mode: 'group',
      ownerRun: false,
      source: 'cron',
      jobId: 'abc123',
      senders: [{ openId: GUEST, name: '小王', type: 'user' }],
    });
  });

  it('lifts what the guest was granted, and nothing for anyone else', async () => {
    mocks.startRunFlow.mockResolvedValue(flowEmitting(answer));
    const access = {
      allowedChats: ['oc_chat'],
      guestDeniedTools: ['mcp__jira'],
      guestToolGrants: { [GUEST]: ['mcp__jira'] },
    };
    await runScheduledJob(depsWithAccess(access), job({ creatorId: GUEST }));
    await runScheduledJob(depsWithAccess(access), job({ creatorId: 'ou_other' }));

    const guards = mocks.startRunFlow.mock.calls.map((c) => (c[0] as { guard: { deniedTools: string[] } }).guard);
    expect(guards[0]?.deniedTools).not.toContain('mcp__jira');
    expect(guards[1]?.deniedTools).toContain('mcp__jira');
  });

  it('keeps a guest’s job in a restricted chat to that chat’s limits and workspace', async () => {
    mocks.startRunFlow.mockResolvedValue(flowEmitting(answer));
    const { mkdtemp, stat } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const workspace = join(await mkdtemp(join(tmpdir(), 'lcb-cron-restricted-')), 'room');
    const deps = depsWithAccess({
      allowedChats: ['oc_chat'],
      restrictedChats: { oc_chat: { deniedCommands: ['kubectl'], workspace, refusal: '这里做不了' } },
    });

    await runScheduledJob(deps, job({ creatorId: GUEST }));

    const args = mocks.startRunFlow.mock.calls[0]?.[0] as { guard?: { rules: unknown[] }; cwd?: string; prompt: string };
    expect(args.cwd).toBe(workspace);
    expect((await stat(workspace)).isDirectory()).toBe(true);
    expect(args.guard).toBeDefined();
    expect(args.prompt).toContain('这里做不了');
    expect(args.prompt).toContain('看一下昨天的日志');
  });

  it('fences a job in a public private chat by its creator, unless they are exempt', async () => {
    mocks.startRunFlow.mockResolvedValue(flowEmitting(answer));
    const { mkdtemp } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const root = await mkdtemp(join(tmpdir(), 'lcb-cron-publicdm-'));
    const publicDm = { enabled: true, deniedCommands: ['kubectl'], workspace: root, exemptUsers: ['ou_vip'] };

    await runScheduledJob(depsWithAccess({ publicDm }), job({ creatorId: GUEST, chatId: 'oc_dm', chatType: 'p2p' }));
    const fenced = mocks.startRunFlow.mock.calls[0]?.[0] as { cwd?: string };
    expect(fenced.cwd).toBe(join(root, 'oc_dm'));
    expect(await readRunContext()).toMatchObject({ mode: 'p2p', ownerRun: false, publicDm: true });

    mocks.startRunFlow.mockClear();
    await runScheduledJob(depsWithAccess({ publicDm }), job({ creatorId: 'ou_vip', chatId: 'oc_dm2', chatType: 'p2p' }));
    const exempt = mocks.startRunFlow.mock.calls[0]?.[0] as { cwd?: string; guard?: unknown };
    expect(exempt.cwd).toBeUndefined();
    expect(exempt.guard).toBeDefined();
  });
});
