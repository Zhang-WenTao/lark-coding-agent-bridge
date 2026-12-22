import type { NormalizedMessage } from '@larksuite/channel';
import {
  buildAgentPrompt,
  speakerLabel,
  type BridgePromptExternal,
  type BridgePromptInteractiveCard,
  type BridgePromptKnowledge,
  type BridgePromptMention,
  type BridgePromptChatContext,
  type BridgePromptContextMessage,
  type BridgePromptQuotedMessage,
} from '../agent/prompt';
import type { RelevantNotes } from '../knowledge/relevance';
import type { LocalAttachment } from '../media/cache';
import { toPromptAttachment } from '../media/attachment';
import type { ChatMode } from './chat-mode-cache';
import type { ExternalHints } from '../policy/external-hint';
import type { LongRunRequester } from './long-run-notice';
import type { QuotedContext } from './quote';

/*
 * Turning a batch of IM messages into the agent's prompt, and the small
 * readers of a message (sender type and ids, quote target) that the batch
 * handling in channel.ts shares with it. Moved out of channel.ts unchanged.
 */

const BRIDGE_AGENT_INSTRUCTIONS = [
  '你在 bridge 进程中运行，普通 lark-cli 会继承 LARK_CHANNEL=1 并进入 bridge-bound 模式。',
  '不要 unset LARK_CHANNEL / LARK_CHANNEL_HOME / LARK_CHANNEL_PROFILE / LARKSUITE_CLI_CONFIG_DIR，也不要用 env -u LARK_CHANNEL 绕回本机普通配置。',
  'Codex bridge 默认使用 danger-full-access 对齐 Claude bridge 的 bypassPermissions 行为，因此 lark-cli 应能像用户本机终端一样访问 keychain。',
  '如果提示 lark-channel context detected but not bound，停止当前操作并请用户重启 bridge 或运行 bridge doctor/preflight；不要改用普通 profile，不要自行 bind，也不要直接读取 config.json 里的账号或密钥。',
];

export function buildPrompt(
  batch: NormalizedMessage[],
  attachments: LocalAttachment[],
  quotes: QuotedContext[] = [],
  chatContext?: BridgePromptChatContext,
  botIdentity?: { openId: string; name?: string },
  extraInstructions?: string[],
  knowledge?: BridgePromptKnowledge,
  senderIsOwner = false,
  relevantNotes?: RelevantNotes,
  external?: { chat?: BridgePromptExternal; hints: ExternalHints },
): string {
  const first = batch[0];
  if (!first) return '';
  // Read once per message: a missing tenant is logged each time it is read.
  const sendersExternal = batch.map((m) => external?.hints.sender(m));

  const fileKeys = batch.flatMap((m) => m.resources.map((r) => r.fileKey));
  // When the debounce window merged messages (possibly from several senders —
  // common in bot-at-bot group chats), annotate each segment with its sender
  // so the agent can tell who said what. Single-message batches stay verbatim.
  const annotate = batch.length > 1;
  const texts = batch
    .map((m, i) => {
      const text = stripAttachmentRefs(m.content, fileKeys).trim();
      if (!text) return '';
      return annotate ? `${speakerLabel(m.senderName ?? m.senderId, senderTypeOf(m), sendersExternal[i])} ${text}` : text;
    })
    .filter(Boolean);
  const userPart =
    texts.length > 0
      ? texts.join('\n\n')
      : attachments.length > 0
        ? '请看下面的附件。'
        : '（对方发来一条没有正文的消息——通常是只 @ 了你的唤醒（ping）。请简短回应。）';

  const senderType = senderTypeOf(first);
  const mentions = mergeMentions(batch);

  return buildAgentPrompt({
    context: {
      chatId: first.chatId,
      chatType: first.chatType,
      ...(external?.chat !== undefined ? { chatExternal: external.chat } : {}),
      senderId: first.senderId,
      ...(first.senderName ? { senderName: first.senderName } : {}),
      ...(senderType ? { senderType } : {}),
      ...(sendersExternal[0] !== undefined ? { senderExternal: sendersExternal[0] } : {}),
      ...(botIdentity?.openId ? { botOpenId: botIdentity.openId } : {}),
      senderIsOwner,
      ...(mentions.length > 0 ? { mentions } : {}),
      ...(first.threadId ? { threadId: first.threadId } : {}),
      messageIds: batch.map((m) => m.messageId),
      source: 'im',
    },
    instructions:
      extraInstructions && extraInstructions.length > 0
        ? [...BRIDGE_AGENT_INSTRUCTIONS, ...extraInstructions]
        : BRIDGE_AGENT_INSTRUCTIONS,
    userInput: userPart,
    ...(knowledge ? { knowledge } : {}),
    ...(relevantNotes ? { relevantNotes } : {}),
    ...(chatContext ? { chatContext } : {}),
    quotedMessages: quotes.map((q) => toPromptQuote(q, external?.hints)),
    interactiveCards: batch.map(toPromptInteractiveCard).filter(isDefined),
    attachments: attachments.map(toPromptAttachment),
  });
}

/**
 * Classify the sender as human or bot from the raw Feishu event
 * (`sender.sender_type`: 'user' = human, 'app' = bot). The normalizer drops
 * this field, so read it off `msg.raw` (`includeRawEvent: true` above).
 * Unknown / missing values return undefined — omit rather than guess.
 */
export function senderTypeOf(msg: NormalizedMessage): 'user' | 'bot' | undefined {
  const raw = msg.raw as { sender?: { sender_type?: unknown } } | undefined;
  const senderType = raw?.sender?.sender_type;
  if (senderType === 'user') return 'user';
  if (senderType === 'app' || senderType === 'bot') return 'bot';
  return undefined;
}

/** Every id the sender is known by: the normalized one and the raw open_id / app_id. */
export function senderIdsOf(msg: NormalizedMessage): string[] {
  const raw = msg.raw as { sender?: { sender_id?: { open_id?: unknown; app_id?: unknown; union_id?: unknown } } } | undefined;
  const ids = raw?.sender?.sender_id;
  return [msg.senderId, ids?.open_id, ids?.app_id, ids?.union_id].filter((id): id is string => typeof id === 'string' && id !== '');
}

/** The people (never bots — an @ would wake them) whose messages make up a batch. */
export function humanRequesters(batch: NormalizedMessage[]): LongRunRequester[] {
  return batch
    .filter((m) => senderTypeOf(m) === 'user')
    .map((m) => ({ openId: m.senderId, ...(m.senderName ? { name: m.senderName } : {}) }));
}

function mergeMentions(batch: NormalizedMessage[]): BridgePromptMention[] {
  const seen = new Set<string>();
  const out: BridgePromptMention[] = [];
  for (const msg of batch) {
    for (const mention of msg.mentions ?? []) {
      const dedupeKey = mention.openId ?? `${mention.name ?? ''}:${mention.key}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      out.push({
        ...(mention.openId ? { openId: mention.openId } : {}),
        ...(mention.name ? { name: mention.name } : {}),
        ...(mention.isBot !== undefined ? { isBot: mention.isBot } : {}),
      });
    }
  }
  return out;
}

export function replyQuoteTargetForMessage(
  msg: NormalizedMessage,
  mode: ChatMode,
): string | undefined {
  const replyTo = msg.replyToMessageId;
  if (!replyTo) return undefined;

  // Feishu topic messages use root_id/parent_id as the topic root anchor even
  // for ordinary in-topic messages. Treat that as structure, not a quote.
  if (mode === 'topic' && msg.threadId && msg.rootId && replyTo === msg.rootId) {
    return undefined;
  }
  return replyTo;
}

function stripAttachmentRefs(text: string, fileKeys: string[]): string {
  if (!text || fileKeys.length === 0) return text;
  let out = text;
  for (const key of fileKeys) {
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`!?\\[[^\\]]*\\]\\(${escaped}\\)`, 'g'), '');
    out = out.replace(
      new RegExp(
        `<\\s*(?:file|image|img|audio|video|media|folder)\\b[^>]*\\bkey\\s*=\\s*["']${escaped}["'][^>]*>`,
        'gi',
      ),
      '',
    );
  }
  return out.replace(/\n{3,}/g, '\n\n');
}

/** For quotes and history: said only when the author is not (known to be) one of ours. */
function externalAuthor(q: QuotedContext, hints: ExternalHints | undefined): { senderExternal?: true | 'unknown' } {
  const external = hints?.tenant(q.senderTenant);
  return external ? { senderExternal: external } : {};
}

function toPromptQuote(q: QuotedContext, hints?: ExternalHints): BridgePromptQuotedMessage {
  return {
    messageId: q.messageId,
    senderId: q.senderId,
    ...(q.senderName ? { senderName: q.senderName } : {}),
    ...externalAuthor(q, hints),
    ...(q.createdAt ? { createdAt: q.createdAt } : {}),
    rawContentType: q.rawContentType,
    content: q.content,
  };
}

export function toPromptContextMessage(q: QuotedContext, hints?: ExternalHints): BridgePromptContextMessage {
  return {
    messageId: q.messageId,
    senderId: q.senderId,
    ...(q.senderName ? { senderName: q.senderName } : {}),
    ...(q.senderType ? { senderType: q.senderType } : {}),
    ...externalAuthor(q, hints),
    ...(q.createdAt ? { createdAt: q.createdAt } : {}),
    rawContentType: q.rawContentType,
    content: q.content,
  };
}

function toPromptInteractiveCard(m: NormalizedMessage): BridgePromptInteractiveCard | undefined {
  if (m.rawContentType !== 'interactive') return undefined;
  const rawContent = (m.raw as { message?: { content?: unknown } } | undefined)
    ?.message?.content;
  if (typeof rawContent !== 'string' || rawContent.length === 0) return undefined;
  return {
    messageId: m.messageId,
    content: parseJsonOrRaw(rawContent),
  };
}

function parseJsonOrRaw(input: string): unknown {
  try {
    return JSON.parse(input) as unknown;
  } catch {
    return input;
  }
}

function isDefined<T>(value: T | undefined): value is T {
  return value !== undefined;
}
