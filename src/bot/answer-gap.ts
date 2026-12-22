import type { LarkChannel } from '@larksuite/channel';
import { finalAnswerState, noReplyIn, stripSessionMarker, type RunState } from '../card/run-state';
import { renderText } from '../card/text-renderer';
import { log } from '../core/logger';

/*
 * A finished run whose answer leaves the chat with nothing to read. Someone
 * who called the bot gets an answer or a line on where it went: `[[NO_REPLY]]`
 * is taken at its word only when the run really posted here, and an answer
 * that is empty once its marker lines are off is a slip, not a choice. The
 * channel then asks for the missing words once, in the same conversation.
 */

/** What a finished run left the chat with. */
export type AnswerGap =
  | { kind: 'answered' }
  /** Nothing but marker lines (a `[[TITLE…]]` alone), or no text at all. */
  | { kind: 'empty' }
  | { kind: 'no-reply' }
  /** `[[NO_REPLY: 原因]]`: kept out of this chat on purpose; the owner is told why. */
  | { kind: 'withheld'; reason: string };

/** Read `raw` (markers included) as the reader of the chat would; `shown` is the reply's own filter. */
export function answerGap(raw: RunState, shown: (state: RunState) => RunState): AnswerGap {
  const cut = finalAnswerState(raw);
  // The bridge's own lines (account switch, supplement) are no answer.
  const own = { ...cut, blocks: cut.blocks.filter((b) => b.kind === 'text' && !b.note) };
  if (renderText(shown(own)).trim()) return { kind: 'answered' };
  for (const block of [...stripSessionMarker(own).blocks].reverse()) {
    const marker = block.kind === 'text' ? noReplyIn(block.content) : undefined;
    if (marker) return marker.reason ? { kind: 'withheld', reason: marker.reason } : { kind: 'no-reply' };
  }
  return { kind: 'empty' };
}

/** Any message id in a tool's output; a wrong catch costs one lookup. */
const MESSAGE_ID_RE = /om_[A-Za-z0-9]{12,}/g;
const MAX_LOOKUPS = 20;
/** The bridge host's clock against Feishu's. */
const CLOCK_SLACK_MS = 60_000;

/** Message ids the run's tools printed, those most likely to be a send first. */
export function printedMessageIds(raw: RunState): string[] {
  const perTool = raw.blocks
    .flatMap((b) => (b.kind === 'tool' && b.tool.output ? [[...new Set(b.tool.output.match(MESSAGE_ID_RE) ?? [])]] : []))
    .filter((ids) => ids.length > 0)
    .reverse();
  // A send prints one id, a listing prints many.
  perTool.sort((a, b) => a.length - b.length);
  return [...new Set(perTool.flat())].slice(0, MAX_LOOKUPS);
}

interface RawMessage {
  chat_id?: string;
  thread_id?: string;
  root_id?: string;
  parent_id?: string;
  create_time?: string;
  deleted?: boolean;
  sender?: { id?: string };
}

/**
 * Whether the run itself posted where it was asked: in this chat (and topic),
 * or right under one of the messages it answers — a reply there may open a
 * topic of its own, and the asker still finds it. Goes by the message ids its
 * tools printed, each looked up: having called a send command proves nothing.
 * Whatever can't be told counts as not posted.
 */
export async function postedInPlace(
  channel: Pick<LarkChannel, 'fetchRawMessage'>,
  raw: RunState,
  where: { chatId: string; threadId?: string; askedIds: readonly string[]; appId: string; since: number },
): Promise<boolean> {
  const posted = async (id: string): Promise<boolean> => {
    try {
      const [item] = (await channel.fetchRawMessage(id)) as RawMessage[];
      if (!item || item.deleted || item.sender?.id !== where.appId || item.chat_id !== where.chatId) return false;
      if (Number(item.create_time) < where.since - CLOCK_SLACK_MS) return false;
      if ((item.thread_id || undefined) === where.threadId) return true;
      return [item.root_id, item.parent_id].some((id) => id !== undefined && where.askedIds.includes(id));
    } catch (err) {
      log.warn('outbound', 'posted-lookup-failed', { err: err instanceof Error ? err.message : String(err) });
      return false;
    }
  };
  for (const id of printedMessageIds(raw)) {
    if (await posted(id)) return true;
  }
  return false;
}
