import type { LarkChannel, NormalizedMessage } from '@larksuite/channel';
import { log } from '../core/logger';

/** As Feishu reports it; `'unknown'` when it could not be read. */
export type External = boolean | 'unknown';

/** A group can be opened to other tenants later, so an answer is re-read after this long. */
const GROUP_TTL_MS = 30 * 60_000;
/** The most a turn waits for the answer. */
const LOOKUP_TIMEOUT_MS = 2_000;
/** After a failed or late lookup, turns go on without waiting for this long. */
const RETRY_AFTER_MS = 60_000;

/** What a turn is told: the group's flag (none in a private chat), and the hints to judge senders by. */
export interface ExternalFacts {
  chat?: External;
  hints: ExternalHints;
}

/** {@link ExternalFacts} read, not yet checked against the people seen in the conversation. */
export interface ExternalReading extends ExternalFacts {
  batch: readonly NormalizedMessage[];
  /** When the reading began, and what is left of the time a turn may wait. */
  since: number;
  waitMs: number;
}

/**
 * Who in a conversation is outside our tenant (外部群 / 外部联系人), told to the
 * agent as plain facts: it blocks nothing, and how to answer is the business of
 * the working directory's own rules. A group's flag comes from
 * `im.v1.chat.get`, asked for on the first message from it; a sender's tenant
 * is in the message itself, or looked up by its id when the push left it out.
 */
export class ExternalHints {
  private readonly groups = new Map<string, { external: boolean; at: number }>();
  private readonly reading = new Map<string, Promise<boolean | undefined>>();
  private readonly retryAt = new Map<string, number>();
  /** Tenants of pushed messages that came without one, looked up by id. */
  private readonly lookedUp = new WeakMap<NormalizedMessage, string>();
  /** Our own tenant: the one events are delivered to. */
  private own: string | undefined;

  constructor(private readonly channel: LarkChannel) {}

  /** Everything a turn needs when its batch is all there is to see (a supplement, an edit). */
  async factsFor(batch: readonly NormalizedMessage[]): Promise<ExternalFacts> {
    return this.settle(await this.read(batch), []);
  }

  /** Start reading for a batch; {@link settle} it once the messages around are known. Never throws. */
  async read(batch: readonly NormalizedMessage[]): Promise<ExternalReading> {
    for (const msg of batch) this.learn(msg);
    const since = Date.now();
    const chatId = groupOf(batch);
    const [chat] = await Promise.all([chatId ? this.group(chatId) : undefined, this.lookUpSenders(batch)]);
    const waitMs = Math.max(0, LOOKUP_TIMEOUT_MS - (Date.now() - since));
    return { ...(chat !== undefined ? { chat } : {}), hints: this, batch, since, waitMs };
  }

  /**
   * An outsider in a group remembered as not external means the memory is out
   * of date: forget it and ask again. An answer from this very turn stands —
   * that is what Feishu says. `around`: authors of history and quotes.
   */
  async settle(reading: ExternalReading, around: ReadonlyArray<External | undefined>): Promise<ExternalFacts> {
    const { chat, batch, since, waitMs } = reading;
    const facts: ExternalFacts = { ...(chat !== undefined ? { chat } : {}), hints: this };
    const chatId = groupOf(batch);
    if (chat !== false || !chatId) return facts;
    if (!around.includes(true) && !batch.some((m) => this.judge(m) === true)) return facts;
    if ((this.groups.get(chatId)?.at ?? 0) >= since) return facts;
    this.groups.delete(chatId);
    return { ...facts, chat: await this.group(chatId, waitMs) };
  }

  /**
   * Whether Feishu marks the group as external. Never throws, and never holds
   * a turn for long. When it is due and cannot be read, only "external" is
   * still taken for true: people of other tenants may have joined since.
   */
  async group(chatId: string, timeoutMs = LOOKUP_TIMEOUT_MS): Promise<External> {
    const known = this.groups.get(chatId);
    if (known && Date.now() - known.at < GROUP_TTL_MS) return known.external;
    const waited = Date.now() >= (this.retryAt.get(chatId) ?? 0);
    const read = waited ? await inTime(this.readGroup(chatId), timeoutMs) : undefined;
    if (read !== undefined) return read;
    if (waited) this.retryAt.set(chatId, Date.now() + RETRY_AFTER_MS);
    log.warn('external', 'group-unknown', { chatId, waited, lastKnown: known?.external });
    return known?.external || 'unknown';
  }

  /**
   * Whether a message's sender belongs to another tenant. Undefined for a
   * message the bridge made itself (auto-resume and the like): nobody sent it.
   */
  sender(msg: NormalizedMessage): External | undefined {
    this.learn(msg);
    const external = this.judge(msg);
    if (external === 'unknown') log.warn('external', 'sender-unknown', { chatId: msg.chatId, msgId: msg.messageId });
    return external;
  }

  private judge(msg: NormalizedMessage): External | undefined {
    const sender = rawSender(msg);
    return sender ? this.tenant(sender.tenant_key || this.lookedUp.get(msg)) : undefined;
  }

  /** Before {@link sender}: fetch the messages whose push left the sender's tenant out. Never throws. */
  async lookUpSenders(batch: readonly NormalizedMessage[]): Promise<void> {
    const missing = batch.filter((m) => rawSender(m) && !rawSender(m)?.tenant_key);
    if (missing.length === 0) return;
    await inTime(
      Promise.all(
        missing.map(async (m) => {
          try {
            const [item] = await this.channel.fetchRawMessage(m.messageId);
            const tenant = (item?.sender as { tenant_key?: unknown } | undefined)?.tenant_key;
            if (typeof tenant === 'string' && tenant) this.lookedUp.set(m, tenant);
          } catch (err) {
            log.warn('external', 'sender-lookup-failed', { msgId: m.messageId, err: err instanceof Error ? err.message : String(err) });
          }
        }),
      ),
    );
  }

  /** Take our own tenant from a pushed message; do this before judging history, which does not carry it. */
  learn(msg: NormalizedMessage): void {
    const own = (msg.raw as { tenant_key?: unknown } | undefined)?.tenant_key;
    if (typeof own === 'string' && own) this.own = own;
  }

  /** The same for a tenant read off a message fetched from the API (history, quotes). */
  tenant(key: unknown): External {
    if (typeof key !== 'string' || !key || !this.own) return 'unknown';
    return key !== this.own;
  }

  /** One lookup per group at a time; a late answer still counts for the next message. */
  private readGroup(chatId: string): Promise<boolean | undefined> {
    const running = this.reading.get(chatId);
    if (running) return running;
    const read = (async () => {
      try {
        const res = await this.channel.rawClient.im.v1.chat.get({ path: { chat_id: chatId } });
        const external = (res as { data?: { external?: unknown } } | undefined)?.data?.external;
        if (typeof external !== 'boolean') return undefined;
        this.groups.set(chatId, { external, at: Date.now() });
        return external;
      } catch (err) {
        log.warn('external', 'group-lookup-failed', { chatId, err: err instanceof Error ? err.message : String(err) });
        return undefined;
      } finally {
        this.reading.delete(chatId);
      }
    })();
    this.reading.set(chatId, read);
    return read;
  }
}

function groupOf(batch: readonly NormalizedMessage[]): string | undefined {
  return batch.find((m) => m.chatType !== 'p2p')?.chatId;
}

function rawSender(msg: NormalizedMessage): { tenant_key?: unknown } | undefined {
  return (msg.raw as { sender?: { tenant_key?: unknown } } | undefined)?.sender;
}

/** The result, or undefined once a turn has waited long enough. */
async function inTime<T>(work: Promise<T>, timeoutMs = LOOKUP_TIMEOUT_MS): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), timeoutMs);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

const byChannel = new WeakMap<LarkChannel, ExternalHints>();

/** The hints of a connection; messages, supplements and scheduled jobs share what was read. */
export function externalHints(channel: LarkChannel): ExternalHints {
  let hints = byChannel.get(channel);
  if (!hints) byChannel.set(channel, (hints = new ExternalHints(channel)));
  return hints;
}
