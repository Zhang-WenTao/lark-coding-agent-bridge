import type { NormalizedMessage } from '@larksuite/channel';
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent, AgentRun, AgentRunOptions } from '../../../src/agent/types.js';
import { createDefaultProfileConfig } from '../../../src/config/profile-schema.js';
import { SessionStore } from '../../../src/session/store.js';
import { WorkspaceStore } from '../../../src/workspace/store.js';
import { FakeAgentAdapter } from '../../helpers/fake-agent.js';
import { createTmpProfile } from '../../helpers/tmp-profile.js';

/**
 * A run that leaves the chat with nothing to read (bot/answer-gap): who asked
 * and whether the run posted here itself decide between silence, one more
 * turn for the missing words, and a line saying they are missing.
 */

const sdkMock = vi.hoisted(() => ({
  channel: undefined as FakeLarkChannel | undefined,
  createLarkChannel: vi.fn(() => {
    if (!sdkMock.channel) throw new Error('fake channel not configured');
    return sdkMock.channel;
  }),
}));

vi.mock('@larksuite/channel', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@larksuite/channel')>();
  return { ...actual, createLarkChannel: sdkMock.createLarkChannel };
});

import { startChannel } from '../../../src/bot/channel.js';

type Mode = 'cot' | 'card' | 'markdown' | 'text' | 'final-card';

/** What reached Feishu, in order. */
type Out = { kind: 'send'; to: string; body: string; replyTo?: string } | { kind: 'reaction'; emoji: string; on: string };

/** `resumed-owner`: a message the bridge made up for the owner (auto-resume, kickoff), with no raw event. */
type Sender = 'user' | 'app' | 'resumed-owner';

type FakeLarkChannel = ReturnType<typeof createFakeLarkChannel>;

const TITLE_ONLY = '[[TITLE: Intrack 漏洞报告致谢邮件草稿</br>]]';
const ANSWER = 'ANSWER_BODY_42';
const SENT_ID = 'om_x100b7d95371d20a4dfe2';
const FALLBACK = '再叫我一次';

const turn = (...middle: AgentEvent[]): AgentEvent[] => [
  { type: 'system', sessionId: 'sess-1' },
  ...middle,
  { type: 'done', terminationReason: 'normal' },
];
const say = (delta: string): AgentEvent => ({ type: 'text', delta });
const sendTool = (output: string, isError = false): AgentEvent[] => [
  { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'lark-cli im +messages-reply' } },
  { type: 'tool_result', id: 't1', output, isError },
];
const receipt = `{"ok": true, "data": {"message_id": "${SENT_ID}"}}`;

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  sdkMock.channel = undefined;
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

describe('an answer that is empty once its markers are off', () => {
  it.each(['cot', 'card', 'markdown', 'text', 'final-card'] as const)(
    'is asked for once more in the same conversation, then posted (%s)',
    async (mode) => {
      const h = await start({ mode, runs: [turn(say(TITLE_ONLY)), turn(say(ANSWER))] });
      await h.ask();
      const out = h.inPlace();
      expect(out.filter((o) => o.kind === 'send')).toHaveLength(1);
      expect(out[0]).toMatchObject({ kind: 'send', replyTo: 'om_q' });
      expect((out[0] as { body: string }).body).toContain(ANSWER);
      // 「完成」 only once there is something to read.
      expect(out.at(-1)).toEqual({ kind: 'reaction', emoji: 'DONE', on: 'om_q' });

      expect(h.agent.runOptions).toHaveLength(2);
      const [first, second] = h.agent.runOptions;
      expect(first!.textOnly).toBeUndefined();
      expect(second).toMatchObject({ sessionId: 'sess-1', textOnly: true, cwd: first!.cwd, model: first!.model });
      expect(second!.prompt).toContain('没有正文');
      expect(second!.prompt).not.toContain('问个问题');
    },
  );

  it('still closes the conversation the first turn asked to close', async () => {
    const h = await start({
      runs: [turn(say(`${TITLE_ONLY}\n[[NEW_SESSION: 邮件写完了]]`)), turn(say(ANSWER)), turn(say('新话题'))],
      preferences: { smartSession: true },
    });
    await h.ask();
    expect(h.sends()[0]).toContain(ANSWER);
    await h.ask('om_q2');
    expect(h.agent.runOptions[2]!.sessionId).toBeUndefined();
    expect(h.agent.runOptions[2]!.prompt).toContain('邮件写完了');
  });

  it('acts on the marker lines of the second turn instead of dropping them', async () => {
    const h = await start({ runs: [turn(say(TITLE_ONLY)), turn(say(`${ANSWER}\n[[CRON_REMOVE: 没有这个任务]]`))] });
    await h.ask();
    expect(h.sends()).toHaveLength(1);
    expect(h.sends()[0]).toContain(ANSWER);
    expect(h.sends()[0]).toContain('⚠️');
  });

  it('leaves a title with a body alone, minus the stray tag', async () => {
    const h = await start({ runs: [turn(say(`${TITLE_ONLY}\n${ANSWER}`))] });
    await h.ask();
    expect(h.agent.runOptions).toHaveLength(1);
    expect(h.sends()).toHaveLength(1);
    expect(h.sends()[0]).toContain('致谢邮件草稿"');
    expect(h.sends()[0]).not.toContain('br>');
  });

  it.each([
    ['another title', turn(say(TITLE_ONLY))],
    ['[[NO_REPLY]]', turn(say('[[NO_REPLY]]'))],
    ['a failure', [{ type: 'error', message: 'exit 1', terminationReason: 'failed' } as AgentEvent]],
  ])('says so, without 「完成」, when the second turn brings %s', async (_what, second) => {
    const h = await start({ runs: [turn(say(TITLE_ONLY)), second, turn(say('不该有第三轮'))] });
    await h.ask();
    expect(h.agent.runOptions).toHaveLength(2);
    expect(h.sends()).toHaveLength(1);
    expect(h.sends()[0]).toContain(FALLBACK);
    expect(h.done()).toBe(false);
  });

  it('stays quiet when only bots asked', async () => {
    const h = await start({ runs: [turn(say(TITLE_ONLY)), turn(say(ANSWER))] });
    await h.ask('om_q', 'app');
    expect(h.agent.runOptions).toHaveLength(1);
    expect(h.sends()).toEqual([]);
  });
});

describe('[[NO_REPLY]]', () => {
  const POSTED = { chat_id: 'oc_topic', thread_id: 'omt_1', sender: { id: 'cli_test' } };

  it('is silence when the run posted in this topic itself', async () => {
    const h = await start({ runs: [turn(...sendTool(receipt), say('[[NO_REPLY]]\n[[NEW_SESSION: 做完了]]'))], posted: POSTED });
    await h.ask();
    expect(h.agent.runOptions).toHaveLength(1);
    expect(h.sends()).toEqual([]);
    expect(h.done()).toBe(true);
  });

  it('is silence when the run answered right under the question', async () => {
    const h = await start({
      runs: [turn(...sendTool(receipt), say('[[NO_REPLY]]'))],
      posted: { ...POSTED, thread_id: 'omt_opened', root_id: 'om_q', parent_id: 'om_q' },
    });
    await h.ask();
    expect(h.agent.runOptions).toHaveLength(1);
    expect(h.sends()).toEqual([]);
    expect(h.done()).toBe(true);
  });

  it.each([
    ['nothing was sent', [], undefined],
    ['it only went to another chat', sendTool(receipt), { ...POSTED, chat_id: 'oc_other' }],
    ['it only went to another topic', sendTool(receipt), { ...POSTED, thread_id: 'omt_9' }],
    ['the send failed', sendTool('{"ok": false, "error": {"message": "reply to om_q00000000000000 failed"}}', true), { ...POSTED, sender: { id: 'ou_user' } }],
  ] as Array<[string, AgentEvent[], object | undefined]>)('owes a person a line when %s', async (_why, sent, posted) => {
    const h = await start({ runs: [turn(...sent, say('[[NO_REPLY]]')), turn(say('结果发到研发群了'))], ...(posted ? { posted } : {}) });
    await h.ask();
    expect(h.agent.runOptions).toHaveLength(2);
    expect(h.agent.runOptions[1]!.prompt).toContain('只写一句指向它');
    expect(h.sends()).toHaveLength(1);
    expect(h.sends()[0]).toContain('结果发到研发群了');
    expect(h.done()).toBe(true);
  });

  it('owes the owner a line too when the bridge picked their task up again', async () => {
    const h = await start({ runs: [turn(say('[[NO_REPLY]]')), turn(say(ANSWER))] });
    await h.ask('om_q', 'resumed-owner');
    expect(h.sends()).toHaveLength(1);
    expect(h.sends()[0]).toContain(ANSWER);
  });

  it('is taken at its word when only bots asked', async () => {
    const h = await start({ runs: [turn(say('[[NO_REPLY]]')), turn(say(ANSWER))] });
    await h.ask('om_q', 'app');
    expect(h.agent.runOptions).toHaveLength(1);
    expect(h.sends()).toEqual([]);
  });

  it.each([
    ['at once', [turn(say('[[NO_REPLY: 外部群，按守则不公开回]]'))]],
    ['on the second turn', [turn(say(TITLE_ONLY)), turn(say('[[NO_REPLY: 外部群，按守则不公开回]]'))]],
  ])('with a reason stays out of the chat and tells the owner, given %s', async (_when, runs) => {
    const h = await start({ runs });
    await h.ask();
    expect(h.sends()).toEqual([]);
    expect(h.done()).toBe(false);
    const dm = h.channel.out.filter((o) => o.kind === 'send' && o.to === 'ou_owner');
    expect(dm).toHaveLength(1);
    expect((dm[0] as { body: string }).body).toContain('外部群，按守则不公开回');
  });
});

it('keeps a message sent meanwhile waiting until the answer is out', async () => {
  const h = await start({ runs: [turn(say(TITLE_ONLY)), turn(say(ANSWER)), turn(say('第二个答复'))] });
  await h.channel.handlers.message?.(message('om_q', 'user'));
  await waitFor(() => h.agent.runOptions.length >= 1);
  await h.channel.handlers.message?.(message('om_q2', 'user'));
  await waitFor(() => h.sends().length === 2);
  expect(h.sends()[0]).toContain(ANSWER);
  expect(h.sends()[1]).toContain('第二个答复');
});

describe('a run that ends with background work still running', () => {
  const WAIT = '后台任务在跑';
  const ENDED = '后台任务跑完了，没有另写结果';
  const HERE = { chat_id: 'oc_topic', thread_id: 'omt_1', sender: { id: 'cli_test' } };
  const NO = say('[[NO_REPLY]]');
  const waiting = (...middle: AgentEvent[]): AgentEvent[] => turn({ type: 'background', count: 1 }, ...middle);
  const ends = (...middle: AgentEvent[]): AgentEvent[] => [{ type: 'background', count: 0 }, ...turn(...middle)];
  const live = async (turns: AgentEvent[][], posted?: object) => {
    const agent = new LiveAgent(turns);
    const h = await start({ runs: [], agent, ...(posted ? { posted } : {}) });
    return {
      ...h,
      agent,
      ended: () => h.inPlace().flatMap((o) => (o.kind === 'send' && o.body.includes(ENDED) ? [o.replyTo] : [])),
      /** The process's next turn, on its own. */
      async next() {
        agent.next();
        await new Promise((resolve) => setTimeout(resolve, 200));
      },
    };
  };

  it('is left alone: the chat is told it goes on, and the result follows', async () => {
    const h = await live([waiting(NO), ends(say(ANSWER))]);
    await h.ask();
    // No second turn, and nobody stopped the work.
    expect(h.agent.runOptions).toHaveLength(1);
    expect(h.agent.sent).toEqual([]);
    expect(h.agent.stops).toBe(0);
    expect(h.sends()).toHaveLength(1);
    expect(h.sends()[0]).toContain(WAIT);

    await h.next();
    expect(h.sends()).toHaveLength(2);
    expect(h.sends()[1]).toContain(ANSWER);
    expect(h.done()).toBe(true);
  });

  it.each([
    ['[[NO_REPLY]] after [[NO_REPLY]]', NO, NO],
    ['[[NO_REPLY]] after a first answer', say('先查着，稍后回'), NO],
    ['only a title', say('先查着，稍后回'), say(TITLE_ONLY)],
    ['no text at all', say('先查着，稍后回'), { type: 'background', count: 0 } as AgentEvent],
  ])('says once, without 「完成」, that nothing was written when the work ends with %s', async (_what, first, last) => {
    const h = await live([waiting(first), waiting(NO), ends(last)]);
    await h.ask();
    // Work goes on after this one: not the end yet.
    await h.next();
    expect(h.ended()).toEqual([]);

    await h.next();
    expect(h.ended()).toEqual(['om_q']);
    expect(h.sends()).toHaveLength(2);
    expect(h.done()).toBe(false);
    expect(h.agent.runOptions).toHaveLength(1);
    expect(h.agent.sent).toEqual([]);
  });

  it.each([
    ['its last turn', [waiting(NO), ends(...sendTool(receipt), NO)]],
    ['a turn before the last', [waiting(NO), waiting(...sendTool(receipt), NO), ends(NO)]],
    ['the run', [waiting(...sendTool(receipt), NO), ends(NO)]],
  ])('adds nothing when %s posted here itself', async (_which, turns) => {
    const h = await live(turns, HERE);
    await h.ask();
    while (turns.length > 0) await h.next();
    expect(h.sends()).toHaveLength(1);
    expect(h.done()).toBe(true);
  });

  it('does not take a post elsewhere for the result', async () => {
    const h = await live([waiting(NO), ends(...sendTool(receipt), NO)], { ...HERE, chat_id: 'oc_other' });
    await h.ask();
    await h.next();
    expect(h.ended()).toEqual(['om_q']);
  });

  const WITHHELD = say('[[NO_REPLY: 外部群，按守则不公开回]]');
  it.each([
    ['last turn', [waiting(NO), ends(WITHHELD)], 1],
    ['own answer', [waiting(WITHHELD), ends(NO)], 0],
  ])('tells only the owner when the %s withholds the result', async (_which, turns, said) => {
    const h = await live(turns);
    await h.ask();
    await h.next();
    expect(h.sends()).toHaveLength(said);
    expect(h.ended()).toEqual([]);
    const dm = h.channel.out.filter((o) => o.kind === 'send' && o.to === 'ou_owner');
    expect(dm).toHaveLength(1);
  });

  it('stays quiet at the end when only bots asked', async () => {
    const h = await live([waiting(say('先查着')), ends(NO)]);
    await h.ask('om_q', 'app');
    await h.next();
    expect(h.ended()).toEqual([]);
    expect(h.sends()).toHaveLength(1);
  });

  it('says so once when the work ended before the run was wrapped up', async () => {
    const h = await live([[...waiting(NO), ...ends(NO)]]);
    await h.ask();
    expect(h.ended()).toEqual(['om_q']);
    expect(h.done()).toBe(false);
  });

  it('answers under the message that waits when a later one took the process over', async () => {
    // A bot's message comes in between; the work ends inside its turn, with nothing to say.
    const h = await live([waiting(say('先查着，稍后回')), ends(NO)]);
    await h.ask();
    await h.channel.handlers.message?.(message('om_bot', 'app'));
    await waitFor(() => h.ended().length > 0);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(h.agent.sent).toHaveLength(1);
    expect(h.ended()).toEqual(['om_q']);
    expect(h.sends().join()).not.toContain('结论见');
  });
});

/** One process that stays up between turns, like a Claude CLI with background tasks. */
class LiveAgent extends FakeAgentAdapter {
  readonly sent: string[] = [];
  stops = 0;
  #queue: AgentEvent[] = [];
  #wake: (() => void) | undefined;
  #over = false;

  constructor(readonly turns: AgentEvent[][]) {
    super();
  }

  /** The process starts its next scripted turn. */
  next(): void {
    this.#queue.push(...(this.turns.shift() ?? []));
    this.#wake?.();
  }

  #end(): void {
    this.#over = true;
    this.#wake?.();
  }

  override run(opts: AgentRunOptions): AgentRun {
    this.runOptions.push(opts);
    this.next();
    const events = async function* (this: LiveAgent): AsyncGenerator<AgentEvent> {
      while (!this.#over || this.#queue.length > 0) {
        const event = this.#queue.shift();
        if (event) yield event;
        else await new Promise<void>((resolve) => (this.#wake = resolve));
      }
    };
    return {
      runId: opts.runId,
      events: events.call(this),
      send: (prompt) => {
        this.sent.push(prompt);
        this.next();
        return true;
      },
      stop: async () => {
        this.stops++;
        this.#end();
      },
      waitForExit: async () => {
        this.#end();
        return true;
      },
    };
  }
}

async function start(opts: {
  agent?: FakeAgentAdapter;
  mode?: Mode;
  runs: AgentEvent[][];
  /** What Feishu says about the message the run's tool reported. */
  posted?: object;
  preferences?: Record<string, unknown>;
}) {
  const mode = opts.mode ?? 'final-card';
  const tmp = await createTmpProfile('empty-answer-');
  const workspace = await realpath(tmp.workspace);
  const base = createDefaultProfileConfig({
    agentKind: 'claude',
    accounts: { app: { id: 'cli_test', secret: 'secret', tenant: 'feishu' } },
    access: { allowedUsers: ['ou_user', 'ou_bot2'], allowedChats: ['oc_topic'] },
    preferences: {
      messageReply: mode === 'cot' ? 'markdown' : mode,
      messageReplyMigrated: true,
      ...(mode === 'cot' ? { cotMessages: 'brief' as const } : {}),
      ...opts.preferences,
    },
  });
  const profileConfig = { ...base, workspaces: { ...base.workspaces, default: workspace } };
  const sessions = new SessionStore(join(tmp.profile, 'sessions.json'));
  const workspaces = new WorkspaceStore(join(tmp.profile, 'workspaces.json'));
  const agent = opts.agent ?? new FakeAgentAdapter({ events: opts.runs });
  const channel = createFakeLarkChannel(opts.posted);
  sdkMock.channel = channel;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const data = url.includes('tenant_access_token')
      ? { code: 0, tenant_access_token: 't-token', expire: 7200 }
      : { code: 0, data: url.includes('message_cot?receive_id_type=chat_id') ? { cot_id: 'cot_1', message_id: 'om_cot' } : {} };
    return new Response(JSON.stringify(data), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }));
  const controls = {
    profile: 'test',
    profileConfig,
    botOwnerId: 'ou_owner',
    ownerRefreshState: 'unknown' as const,
    async refreshOwner() {},
    async restart() {},
    async exit() {},
    configPath: '/tmp/config.json',
    cfg: profileConfig,
    processId: 'proc_test',
  };
  const bridge = await startChannel({ cfg: profileConfig, agent, sessions, workspaces, controls });
  cleanups.push(async () => {
    await bridge.disconnect();
    await Promise.all([sessions.flush(), workspaces.flush()]);
    await tmp.cleanup();
  });
  // Everything in the topic itself; the working reaction is only the ack.
  const inPlace = (): Out[] =>
    channel.out.filter((o) => (o.kind === 'send' ? o.to === 'oc_topic' : o.emoji !== 'Typing'));
  return {
    channel,
    agent,
    inPlace,
    sends: () => inPlace().flatMap((o) => (o.kind === 'send' ? [o.body] : [])),
    done: () => inPlace().some((o) => o.kind === 'reaction' && o.emoji === 'DONE'),
    /** One message, seen through to the end of everything it set off. */
    async ask(messageId = 'om_q', senderType: Sender = 'user') {
      const before = agent.runOptions.length;
      await channel.handlers.message?.(message(messageId, senderType));
      await waitFor(() => agent.runOptions.length > before);
      let seen = -1;
      while (seen !== channel.out.length + agent.runOptions.length) {
        seen = channel.out.length + agent.runOptions.length;
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
    },
  };
}

function createFakeLarkChannel(posted: object | undefined) {
  const handlers: { message?: (msg: NormalizedMessage) => Promise<void> | void } = {};
  const out: Out[] = [];
  let next = 1;
  return {
    handlers,
    out,
    botIdentity: { openId: 'ou_bot', name: 'Bridge' },
    rawClient: {
      request: vi.fn(async () => ({ data: { items: [] } })),
      application: {
        v6: { application: { get: vi.fn(async () => ({ data: { app: { owner: { owner_id: 'ou_owner' } } } })) } },
      },
      im: {
        v1: {
          message: {
            get: vi.fn(async () => ({ data: { items: [] } })),
            list: vi.fn(async () => ({ data: { items: [], has_more: false } })),
          },
        },
      },
    },
    on(added: object) {
      Object.assign(handlers, added);
    },
    async connect() {},
    async disconnect() {},
    async getChatMode() {
      return 'topic' as const;
    },
    getConnectionStatus() {
      return { state: 'connected' as const, reconnectAttempts: 0 };
    },
    async fetchRawMessage(messageId: string) {
      return posted && messageId.startsWith('om_') ? [{ message_id: messageId, create_time: String(Date.now()), ...posted }] : [];
    },
    async send(to: string, content: unknown, options?: { replyTo?: string }) {
      out.push({ kind: 'send', to, body: JSON.stringify(content), ...(options?.replyTo ? { replyTo: options.replyTo } : {}) });
      return { messageId: `om_sent_${next++}` };
    },
    // A progress message that ends up empty is recalled, so streams are not replies here.
    async stream(_chatId: string, input: unknown) {
      const messageId = `om_stream_${next++}`;
      const card = (input as { card?: { producer(ctrl: object): Promise<void> } }).card;
      const markdown = (input as { markdown?: (ctrl: object) => Promise<void> }).markdown;
      await card?.producer({ messageId, update: async () => {} });
      await markdown?.({ messageId, setContent: async () => {} });
      return { messageId };
    },
    updateCard: vi.fn(async () => {}),
    recallMessage: vi.fn(async () => {}),
    async addReaction(on: string, emoji: string) {
      out.push({ kind: 'reaction', emoji, on });
      return `reaction_${next++}`;
    },
    async removeReaction() {},
  };
}

function message(messageId: string, senderType: Sender): NormalizedMessage {
  const senderId = { user: 'ou_user', app: 'ou_bot2', 'resumed-owner': 'ou_owner' }[senderType];
  return {
    messageId,
    chatId: 'oc_topic',
    chatType: 'group',
    threadId: 'omt_1',
    senderId,
    senderName: 'User',
    content: '问个问题',
    rawContentType: 'text',
    resources: [],
    mentions: [],
    mentionedBot: true,
    createTime: Date.now(),
    ...(senderType === 'resumed-owner' ? {} : { raw: { sender: { sender_type: senderType, sender_id: { open_id: senderId } } } }),
  } as unknown as NormalizedMessage;
}

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('timed out waiting for async work');
}
