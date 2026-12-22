import type { LarkChannel, NormalizedMessage } from '@larksuite/channel';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { extractUserInputText, parseBridgePromptRequest } from '../../../src/agent/prompt';
import { externalHints } from '../../../src/policy/external-hint';
import { fetchChatContext, type ChatContextPlan } from '../../../src/bot/chat-context';
import { buildPrompt, toPromptContextMessage } from '../../../src/bot/prompt-build';
import type { QuotedContext } from '../../../src/bot/quote';
import { log } from '../../../src/core/logger';

const OURS = 'tenant_ours';
const THEIRS = 'tenant_theirs';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function channelWith(get: (params: unknown) => Promise<unknown>): { channel: LarkChannel; get: ReturnType<typeof vi.fn> } {
  const fn = vi.fn(get);
  return { channel: { rawClient: { im: { v1: { chat: { get: fn } } } } } as unknown as LarkChannel, get: fn };
}

function msg(id: string, sender: { name?: string; type?: string; tenant?: string; own?: string | null } | undefined, chatType = 'group'): NormalizedMessage {
  return {
    messageId: id,
    chatId: 'oc_1',
    chatType,
    senderId: `ou_${id}`,
    senderName: sender?.name ?? id,
    content: `text ${id}`,
    rawContentType: 'text',
    resources: [],
    mentions: [],
    ...(sender
      ? {
          raw: {
            ...(sender.own === null ? {} : { tenant_key: sender.own ?? OURS }),
            sender: {
              sender_id: { open_id: `ou_${id}` },
              sender_type: sender.type ?? 'user',
              ...(sender.tenant ? { tenant_key: sender.tenant } : {}),
            },
          },
        }
      : {}),
  } as unknown as NormalizedMessage;
}

describe('whether a group is external', () => {
  it('asks Feishu at once for a group it has not seen, then remembers the answer', async () => {
    const { channel, get } = channelWith(async () => ({ data: { external: true } }));
    const hints = externalHints(channel);
    expect(await hints.group('oc_new')).toBe(true);
    expect(await hints.group('oc_new')).toBe(true);
    expect(get).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledWith({ path: { chat_id: 'oc_new' } });
    // One set of answers per channel, whoever asks.
    expect(externalHints(channel)).toBe(hints);
  });

  it('asks again after a while: a group can be opened to other tenants later', async () => {
    vi.useFakeTimers();
    let external = false;
    const { channel, get } = channelWith(async () => ({ data: { external } }));
    const hints = externalHints(channel);
    expect(await hints.group('oc_1')).toBe(false);
    external = true;
    vi.advanceTimersByTime(31 * 60_000);
    expect(await hints.group('oc_1')).toBe(true);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('says unknown and warns when Feishu refuses or leaves the field out, and never throws', async () => {
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
    expect(await externalHints(channelWith(async () => Promise.reject(new Error('99991672'))).channel).group('oc_1')).toBe('unknown');
    expect(await externalHints(channelWith(async () => ({ data: {} })).channel).group('oc_1')).toBe('unknown');
    expect(await externalHints({} as LarkChannel).group('oc_1')).toBe('unknown');
    expect(warn.mock.calls.filter(([phase, event]) => phase === 'external' && event === 'group-unknown')).toHaveLength(3);
  });

  it('waits two seconds at most, and uses the answer once it does arrive', async () => {
    vi.useFakeTimers();
    vi.spyOn(log, 'warn').mockImplementation(() => {});
    let answer: (value: unknown) => void = () => {};
    const { channel, get } = channelWith(() => new Promise((resolve) => (answer = resolve)));
    const hints = externalHints(channel);
    const first = hints.group('oc_1');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await first).toBe('unknown');
    // Still out: the next message neither waits again nor asks twice.
    expect(await hints.group('oc_1')).toBe('unknown');
    expect(get).toHaveBeenCalledTimes(1);
    answer({ data: { external: true } });
    await vi.advanceTimersByTimeAsync(0);
    expect(await hints.group('oc_1')).toBe(true);
  });

  it('does not make every message wait while lookups fail, and tries again a minute later', async () => {
    vi.useFakeTimers();
    vi.spyOn(log, 'warn').mockImplementation(() => {});
    let up = false;
    const { channel, get } = channelWith(async () => (up ? { data: { external: true } } : Promise.reject(new Error('down'))));
    const hints = externalHints(channel);
    expect(await hints.group('oc_1')).toBe('unknown');
    expect(await hints.group('oc_1')).toBe('unknown');
    expect(get).toHaveBeenCalledTimes(1);
    up = true;
    vi.advanceTimersByTime(61_000);
    expect(await hints.group('oc_1')).toBe(true);
  });

  it.each([
    { was: true, now: true, why: 'an external group stays one' },
    { was: false, now: 'unknown', why: 'outsiders may have joined since' },
  ])('says $now when a group known as external=$was is due and cannot be read again: $why', async ({ was, now }) => {
    vi.useFakeTimers();
    vi.spyOn(log, 'warn').mockImplementation(() => {});
    let up = true;
    const { channel } = channelWith(async () => (up ? { data: { external: was } } : Promise.reject(new Error('down'))));
    const hints = externalHints(channel);
    expect(await hints.group('oc_1')).toBe(was);
    up = false;
    vi.advanceTimersByTime(29 * 60_000);
    expect(await hints.group('oc_1')).toBe(was);
    vi.advanceTimersByTime(2 * 60_000);
    expect(await hints.group('oc_1')).toBe(now);
  });
});

describe('an outsider seen in a group remembered as not external', () => {
  const ours = () => msg('a', { tenant: OURS });
  const theirs = () => msg('b', { tenant: THEIRS });
  const setup = async (answers: Array<boolean | Error>) => {
    const { channel, get } = channelWith(async () => {
      const next = answers.shift();
      if (next === undefined || next instanceof Error) throw next ?? new Error('asked too often');
      return { data: { external: next } };
    });
    const hints = externalHints(channel);
    await hints.group('oc_1');
    vi.advanceTimersByTime(60_000);
    return { hints, get };
  };

  it('has the group read again at once, for the asker or for someone in the messages around', async () => {
    vi.useFakeTimers();
    const asker = await setup([false, true]);
    expect((await asker.hints.factsFor([ours(), theirs()])).chat).toBe(true);
    expect(asker.get).toHaveBeenCalledTimes(2);

    const around = await setup([false, true]);
    const facts = await around.hints.read([ours()]);
    expect(facts.chat).toBe(false);
    expect((await around.hints.settle(facts, [undefined, 'unknown', true])).chat).toBe(true);
  });

  it('says unknown when that cannot be read, to the next colleague too', async () => {
    vi.useFakeTimers();
    vi.spyOn(log, 'warn').mockImplementation(() => {});
    const { hints } = await setup([false, new Error('down')]);
    expect((await hints.factsFor([theirs()])).chat).toBe('unknown');
    expect((await hints.factsFor([ours()])).chat).toBe('unknown');
  });

  it('leaves a remembered answer alone when only colleagues are seen, and does not ask twice in one turn', async () => {
    vi.useFakeTimers();
    const calm = await setup([false]);
    expect((await calm.hints.factsFor([ours()])).chat).toBe(false);
    expect(calm.get).toHaveBeenCalledTimes(1);

    // Read in this very turn: that is Feishu's answer, whoever is in the group.
    const { channel, get } = channelWith(async () => ({ data: { external: false } }));
    expect((await externalHints(channel).factsFor([theirs()])).chat).toBe(false);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('keeps to two seconds altogether when both the sender and the group have to be looked up', async () => {
    vi.useFakeTimers();
    vi.spyOn(log, 'warn').mockImplementation(() => {});
    let calls = 0;
    const { channel } = channelWith(() => (calls++ === 0 ? Promise.resolve({ data: { external: false } }) : new Promise(() => {})));
    Object.assign(channel, { fetchRawMessage: () => new Promise((resolve) => setTimeout(() => resolve([{ sender: { tenant_key: THEIRS } }]), 1_500)) });
    const hints = externalHints(channel);
    await hints.group('oc_1');
    vi.advanceTimersByTime(60_000);
    let chat: unknown;
    void hints.factsFor([msg('a', {})]).then((facts) => (chat = facts.chat));
    await vi.advanceTimersByTimeAsync(1_990);
    expect(chat).toBeUndefined();
    await vi.advanceTimersByTimeAsync(20);
    expect(chat).toBe('unknown');
  });

  it('has no group to read in a private chat', async () => {
    const { channel, get } = channelWith(async () => ({ data: { external: true } }));
    expect(await externalHints(channel).factsFor([msg('a', { tenant: THEIRS }, 'p2p')])).not.toHaveProperty('chat');
    expect(get).not.toHaveBeenCalled();
  });
});

describe('whether a sender is from another tenant', () => {
  const hints = () => externalHints(channelWith(async () => ({ data: {} })).channel);

  it('compares the sender with the tenant the event was sent to', () => {
    expect(hints().sender(msg('a', { tenant: OURS }))).toBe(false);
    expect(hints().sender(msg('b', { tenant: THEIRS }))).toBe(true);
    expect(hints().sender(msg('c', { tenant: THEIRS, type: 'app' }))).toBe(true);
  });

  it('says unknown and warns when the tenant is missing; a message the bridge made itself has no sender to judge', () => {
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
    expect(hints().sender(msg('a', {}))).toBe('unknown');
    expect(hints().sender(msg('b', { tenant: OURS, own: null }))).toBe('unknown');
    expect(warn).toHaveBeenCalledTimes(2);
    expect(hints().sender(msg('c', undefined))).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('remembers our tenant for messages that do not carry it (edits, history)', () => {
    const h = hints();
    expect(h.tenant(THEIRS)).toBe('unknown');
    h.sender(msg('a', { tenant: OURS }));
    expect(h.sender(msg('b', { tenant: THEIRS, own: null }))).toBe(true);
    expect(h.tenant(OURS)).toBe(false);
    expect(h.tenant(THEIRS)).toBe(true);
    expect(h.tenant(undefined)).toBe('unknown');
  });
});

describe('a pushed message that comes without the sender’s tenant', () => {
  const withFetch = (fetchRawMessage: (id: string) => Promise<unknown>) => {
    const fn = vi.fn(fetchRawMessage);
    const { channel } = channelWith(async () => ({ data: {} }));
    return { hints: externalHints(Object.assign(channel, { fetchRawMessage: fn }) as unknown as LarkChannel), fetch: fn };
  };

  it('is looked up by its id, and only then', async () => {
    const { hints, fetch } = withFetch(async (id) => [{ message_id: id, sender: { tenant_key: id === 'b' ? THEIRS : OURS } }]);
    const batch = [msg('a', { tenant: OURS }), msg('b', {}), msg('c', {}), msg('d', undefined)];
    await hints.lookUpSenders(batch);
    expect(fetch.mock.calls.map(([id]) => id)).toEqual(['b', 'c']);
    expect(batch.map((m) => hints.sender(m))).toEqual([false, true, false, undefined]);
  });

  it('stays unknown when that fails too', async () => {
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
    const { hints } = withFetch(async () => Promise.reject(new Error('gone')));
    const one = msg('a', {});
    await hints.lookUpSenders([one]);
    expect(hints.sender(one)).toBe('unknown');
    expect(warn.mock.calls.map(([, event]) => event)).toEqual(['sender-lookup-failed', 'sender-unknown']);
  });

  it('holds the turn for two seconds at most', async () => {
    vi.useFakeTimers();
    vi.spyOn(log, 'warn').mockImplementation(() => {});
    const { hints } = withFetch(() => new Promise(() => {}));
    const one = msg('a', {});
    const done = hints.lookUpSenders([one]);
    await vi.advanceTimersByTimeAsync(2_000);
    await done;
    expect(hints.sender(one)).toBe('unknown');
  });
});

describe('people of other tenants in the messages read back', () => {
  it('marks them, and leaves our own colleagues as they are', async () => {
    const { channel } = channelWith(async () => ({ data: {} }));
    const item = (id: string, tenant?: string) => ({
      message_id: id, msg_type: 'text', create_time: '1760000000000', body: { content: '{"text":"hi"}' },
      sender: { id: `ou_${id}`, id_type: 'open_id', sender_type: 'user', ...(tenant ? { tenant_key: tenant } : {}) },
    });
    const fake = Object.assign(channel, { botIdentity: { openId: 'ou_bot', name: 'Bridge' }, getChatMembers: async () => [] });
    Object.assign(fake.rawClient.im.v1, { message: { list: async () => ({ data: { items: [item('m1', OURS), item('m2', THEIRS), item('m3')] } }) } });
    const { messages } = await fetchChatContext(fake, { container: 'chat', containerId: 'oc_1', window: 'recent', untilMs: 1_760_000_001_000, maxMessages: 10, excludeOwn: false } as ChatContextPlan, { chatId: 'oc_1' });
    const h = externalHints(channel);
    h.learn(msg('a', { tenant: OURS }));
    const shown = Object.fromEntries(messages.map((m) => [m.messageId, toPromptContextMessage(m, h)]));
    expect(shown.m1).not.toHaveProperty('senderExternal');
    expect(shown.m2).toMatchObject({ senderExternal: true });
    expect(shown.m3).toMatchObject({ senderExternal: 'unknown' });
    expect(JSON.stringify(shown)).not.toContain('tenant_');
  });
});

describe('the hint in the prompt', () => {
  const build = (batch: NormalizedMessage[], chat?: boolean | 'unknown', quotes: QuotedContext[] = []) => {
    const h = externalHints(channelWith(async () => ({ data: {} })).channel);
    return buildPrompt(batch, [], quotes, undefined, undefined, undefined, undefined, false, undefined, { chat, hints: h });
  };
  const context = (prompt: string) => section(prompt, 'bridge_context') as Record<string, unknown>;

  it('states both facts for a group, as Feishu reports them', () => {
    expect(context(build([msg('a', { tenant: THEIRS })], true))).toMatchObject({ chatExternal: true, senderExternal: true });
    expect(context(build([msg('a', { tenant: OURS })], false))).toMatchObject({ chatExternal: false, senderExternal: false });
    expect(context(build([msg('a', { tenant: OURS })], true))).toMatchObject({ chatExternal: true, senderExternal: false });
  });

  it('writes unknown instead of leaving it out', () => {
    vi.spyOn(log, 'warn').mockImplementation(() => {});
    expect(context(build([msg('a', {})], 'unknown'))).toMatchObject({ chatExternal: 'unknown', senderExternal: 'unknown' });
  });

  it('has no group fact in a private chat, and nothing at all without hints', () => {
    const direct = context(build([msg('a', { tenant: THEIRS }, 'p2p')]));
    expect(direct).toMatchObject({ senderExternal: true });
    expect(direct).not.toHaveProperty('chatExternal');
    const plain = context(buildPrompt([msg('a', { tenant: THEIRS })], []));
    expect(plain).not.toHaveProperty('senderExternal');
    expect(plain).not.toHaveProperty('chatExternal');
  });

  it('marks each message of a merged batch, and the labels still read back as labels', () => {
    vi.spyOn(log, 'warn').mockImplementation(() => {});
    const prompt = build(
      [msg('a', { name: '张三', tenant: OURS }), msg('b', { name: 'Bart', tenant: THEIRS }), msg('c', { name: 'Eve' }), msg('d', { name: 'Bot', type: 'app', tenant: THEIRS })],
      true,
    );
    const text = (section(prompt, 'user_input') as { text: string }).text;
    expect(text).toContain('[张三 (user)]: text a');
    expect(text).toContain('[Bart (user, 外部)]: text b');
    expect(text).toContain('[Eve (user, 租户未知)]: text c');
    expect(text).toContain('[Bot (bot, 外部)]: text d');
    expect(extractUserInputText(prompt)).toBe('text a\n\ntext b\n\ntext c\n\ntext d');
    expect(parseBridgePromptRequest(prompt)).toMatchObject({ mixedSenders: true });
    // Two messages of one outside person are still one speaker.
    const one = build([msg('a', { name: 'Bart', tenant: THEIRS }), msg('b', { name: 'Bart', tenant: THEIRS })], true);
    expect(parseBridgePromptRequest(one)).toMatchObject({ mixedSenders: false, text: 'text a\n\ntext b' });
  });

  it('marks quoted messages only when the author is not ours', () => {
    const quote = (id: string, senderTenant?: string): QuotedContext => ({
      messageId: id, senderId: 'ou_q', createdAt: '', content: 'q', rawContentType: 'text', ...(senderTenant ? { senderTenant } : {}),
    });
    const quotes = section(build([msg('a', { tenant: OURS })], true, [quote('q1', OURS), quote('q2', THEIRS), quote('q3')]), 'quoted_messages') as Array<Record<string, unknown>>;
    expect(quotes[0]).not.toHaveProperty('senderExternal');
    expect(quotes[1]).toMatchObject({ senderExternal: true });
    expect(quotes[2]).toMatchObject({ senderExternal: 'unknown' });
    expect(JSON.stringify(quotes)).not.toContain('tenant_');
  });
});

function section(prompt: string, tag: string): unknown {
  const match = prompt.match(new RegExp(`<${tag}>\\n([\\s\\S]*?)\\n</${tag}>`));
  if (!match) throw new Error(`missing section ${tag}`);
  return JSON.parse(match[1] ?? 'null') as unknown;
}
