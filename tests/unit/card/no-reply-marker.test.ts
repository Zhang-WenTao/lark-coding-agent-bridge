import { describe, expect, it } from 'vitest';
import {
  initialState,
  isNoReplyText,
  NO_REPLY_MARKER,
  noReplyIn,
  stripControlMarkers,
  stripNoReply,
  type RunState,
} from '../../../src/card/run-state';

const withText = (content: string, extra: Partial<RunState> = {}): RunState => ({
  ...initialState,
  blocks: [{ kind: 'text', content, streaming: false }],
  ...extra,
});

describe('NO_REPLY marker', () => {
  it('recognises the marker, with surrounding whitespace', () => {
    expect(isNoReplyText(NO_REPLY_MARKER)).toBe(true);
    expect(isNoReplyText(`\n  ${NO_REPLY_MARKER}\n`)).toBe(true);
  });

  it('treats a streaming prefix as the marker so no progress card opens early', () => {
    expect(isNoReplyText('[[')).toBe(true);
    expect(isNoReplyText('[[NO_RE')).toBe(true);
  });

  it('does not swallow real answers', () => {
    expect(isNoReplyText('')).toBe(false);
    expect(isNoReplyText('卡片已发出')).toBe(false);
    expect(isNoReplyText(`说明 ${NO_REPLY_MARKER}`)).toBe(false);
    expect(isNoReplyText('[link](x)')).toBe(false);
    expect(isNoReplyText('[')).toBe(false);
  });

  it('reads the reason, in either colon, and only from the marker', () => {
    expect(noReplyIn(NO_REPLY_MARKER)).toEqual({});
    expect(noReplyIn('[[NO_REPLY: 外部群，按守则不公开回]]')).toEqual({ reason: '外部群，按守则不公开回' });
    expect(noReplyIn('[[NO_REPLY：见 [ANTELOPE-12] 单]]')).toEqual({ reason: '见 [ANTELOPE-12] 单' });
    expect(noReplyIn('[[NO_REPLY: ]]')).toEqual({});
    expect(noReplyIn('先看一下\n[[NO_REPLY: 外部群]]')).toEqual({ reason: '外部群' });
    expect(noReplyIn('用 [[NO_REPLY: 原因]] 就不会回')).toBeUndefined();
    expect(noReplyIn('结论在这\n[[NO_REPLY]]')).toBeUndefined();
    expect(noReplyIn('[[NO_REPLY_X]]')).toBeUndefined();
  });

  it('never shows a broken or half-streamed marker', () => {
    for (const text of ['[[NO_REPLY: 外部群', '[[NO_REPLY: 外部群]', '[[NO_REPLY', '[[NO_REPLY]', '[[NO_REPLY: 外部\n群]]']) {
      expect(stripNoReply(withText(text)).blocks, text).toEqual([]);
    }
    const live = (content: string) =>
      stripNoReply({ ...initialState, blocks: [{ kind: 'text', content, streaming: true }] }).blocks[0];
    for (const tail of ['[[', '[[NO_', '[[NO_REPLY', '[[NO_REPLY]]']) {
      expect(live(`正文\n${tail}`), tail).toMatchObject({ content: '正文' });
    }
    expect(live('正文\n[[NO_REPLY: 外')).toBeUndefined();
  });

  it('keeps an answer that ends on the plain marker, without the marker', () => {
    expect(stripNoReply(withText(`本小时没有新增。\n\n${NO_REPLY_MARKER}`)).blocks).toMatchObject([
      { content: '本小时没有新增。\n' },
    ]);
  });

  it('works next to the other marker lines', () => {
    for (const text of [`[[TITLE: 主题]]\n${NO_REPLY_MARKER}`, `${NO_REPLY_MARKER}\n[[NEW_SESSION: 做完了]]`]) {
      expect(stripControlMarkers(withText(text)).blocks, text).toEqual([]);
    }
  });

  it('says nothing about background work either when the answer is withheld', () => {
    expect(stripNoReply(withText('[[NO_REPLY: 外部群]]', { background: 2 })).background).toBe(0);
    expect(stripNoReply(withText(NO_REPLY_MARKER, { background: 2 })).background).toBe(2);
  });

  it('strips marker-only text blocks and final text', () => {
    const stripped = stripNoReply(withText(NO_REPLY_MARKER, { finalText: NO_REPLY_MARKER }));
    expect(stripped.blocks).toEqual([]);
    expect(stripped.finalText).toBeUndefined();
  });

  it('keeps tool blocks and normal text untouched', () => {
    const state: RunState = {
      ...initialState,
      blocks: [
        { kind: 'tool', tool: { id: 't1', name: 'Bash', input: {}, status: 'done' } },
        { kind: 'text', content: '正常回答', streaming: false },
      ],
      finalText: '正常回答',
    };
    expect(stripNoReply(state)).toBe(state);
  });
});
