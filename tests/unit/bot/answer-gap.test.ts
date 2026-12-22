import { describe, expect, it, vi } from 'vitest';
import type { AgentEvent } from '../../../src/agent/types';
import { answerGap, postedInPlace, printedMessageIds } from '../../../src/bot/answer-gap';
import { initialState, reduce, stripControlMarkers, type RunState } from '../../../src/card/run-state';

const done: AgentEvent = { type: 'done', terminationReason: 'normal' };
const run = (events: AgentEvent[]): RunState => [...events, done].reduce(reduce, initialState);
const text = (delta: string): AgentEvent => ({ type: 'text', delta });
const tool = (id: string, output: string, isError = false): AgentEvent[] => [
  { type: 'tool_use', id, name: 'Bash', input: { command: 'lark-cli im +messages-send' } },
  { type: 'tool_result', id, output, isError },
];

describe('answerGap', () => {
  const gap = (events: AgentEvent[]) => answerGap(run(events), stripControlMarkers);

  it('takes text as an answer, with or without marker lines around it', () => {
    expect(gap([text('张三，查完了')])).toEqual({ kind: 'answered' });
    expect(gap([text('[[TITLE: 主题</br>]]\n正文\n[[NEW_SESSION]]')])).toEqual({ kind: 'answered' });
    // Stopped short of an answer: what it said before the tool call went out.
    expect(gap([text('我先看一下'), ...tool('t1', 'ok')])).toEqual({ kind: 'answered' });
  });

  it('calls marker lines alone, or nothing at all, empty', () => {
    expect(gap([text('我先看一下'), ...tool('t1', 'ok'), text('[[TITLE: 致谢邮件草稿</br>]]')])).toEqual({ kind: 'empty' });
    expect(gap([text('[[TITLE: 主题]]\n[[NEW_SESSION: 做完了]]')])).toEqual({ kind: 'empty' });
    expect(gap([])).toEqual({ kind: 'empty' });
    expect(gap([{ type: 'account', label: 'b', switchedFrom: 'a' } as AgentEvent, text('[[TITLE: 主题]]')])).toEqual({ kind: 'empty' });
  });

  it('tells a plain [[NO_REPLY]] from one with a reason', () => {
    expect(gap([text('我先看一下'), ...tool('t1', 'ok'), text('[[NO_REPLY]]')])).toEqual({ kind: 'no-reply' });
    expect(gap([text('[[NO_REPLY]]\n[[NEW_SESSION: 做完了]]')])).toEqual({ kind: 'no-reply' });
    expect(gap([text('[[NO_REPLY: 外部群，不公开回]]')])).toEqual({ kind: 'withheld', reason: '外部群，不公开回' });
  });
});

describe('postedInPlace', () => {
  const NOW = 1_790_000_000_000;
  const ID = 'om_x100b7d95371d20a4';
  const where = { chatId: 'oc_a', threadId: 'omt_1', askedIds: ['om_q'], appId: 'cli_me', since: NOW };
  const mine = { chat_id: 'oc_a', thread_id: 'omt_1', create_time: String(NOW + 5000), sender: { id: 'cli_me' } };
  const check = (item: object | Error | undefined, events = tool('t1', `{"message_id": "${ID}"}`), at: object = where) => {
    const fetchRawMessage = vi.fn(async () => {
      if (item instanceof Error) throw item;
      return item ? [item] : [];
    });
    return postedInPlace({ fetchRawMessage } as never, run(events), at as typeof where);
  };

  it('needs a message of ours, in this chat and topic, from this run', async () => {
    expect(await check(mine)).toBe(true);
    expect(await check({ ...mine, chat_id: 'oc_b' })).toBe(false);
    expect(await check({ ...mine, thread_id: 'omt_2' })).toBe(false);
    expect(await check({ ...mine, sender: { id: 'ou_someone' } })).toBe(false);
    expect(await check({ ...mine, create_time: String(NOW - 3_600_000) })).toBe(false);
    expect(await check({ ...mine, deleted: true })).toBe(false);
  });

  it('does not take a message in a topic for one in the chat itself', async () => {
    const inChat = { chatId: 'oc_a', askedIds: ['om_q'], appId: 'cli_me', since: NOW };
    const { thread_id: _topic, ...plain } = mine;
    expect(await check(plain, undefined, inChat)).toBe(true);
    expect(await check(mine, undefined, inChat)).toBe(false);
    // …unless that topic hangs under the very message being answered.
    expect(await check({ ...mine, root_id: 'om_q', parent_id: 'om_q' }, undefined, inChat)).toBe(true);
    expect(await check({ ...mine, root_id: 'om_other' }, undefined, inChat)).toBe(false);
  });

  it('counts what it cannot tell as not posted', async () => {
    expect(await check(new Error('99991400'))).toBe(false);
    expect(await check(undefined)).toBe(false);
    expect(await check(mine, tool('t1', '{"ok": true}'))).toBe(false);
    expect(await check(mine, [])).toBe(false);
  });

  it('looks at likely sends before listings, and at a bounded number', () => {
    const listing = Array.from({ length: 30 }, (_, i) => `om_listed${String(i).padStart(12, '0')}`).join('\\n');
    const ids = printedMessageIds(run([...tool('t1', `[{"text":"${ID}\\n"}]`), ...tool('t2', listing)]));
    expect(ids[0]).toBe(ID);
    expect(ids).toHaveLength(20);
  });
});
