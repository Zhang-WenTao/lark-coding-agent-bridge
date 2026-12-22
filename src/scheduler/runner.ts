import { mkdirSync } from 'node:fs';
import type { LarkChannel, MentionInfo } from '@larksuite/channel';
import { agentAccountName } from '../agent/account';
import { agentCapability } from '../agent/capability';
import { agentDescriptor } from '../agent/registry';
import { modelLabel, resolveEffortArg } from '../agent/models';
import { processAgentStream } from '../bot/agent-stream';
import { recordRunSessionEvent, startRunFlow } from '../bot/run-flow';
import { renderCard, type RunCardRenderOptions } from '../card/run-renderer';
import type { RunState } from '../card/run-state';
import { renderText } from '../card/text-renderer';
import { answerTextOf, stripControlMarkers } from '../card/run-state';
import { OWNER_BRIEF_INSTRUCTION, planOwnerNotice } from '../card/owner-notify';
import { promptSection } from '../agent/prompt';
import { buildKnowledgeContext, nativeSkillOption } from '../knowledge/inject';
import { isCreator } from '../policy/access';
import { findRelevantNotes } from '../knowledge/relevance';
import type { Controls } from '../commands/types';
import {
  effortPrefForChat,
  getCronRunMaxMs,
  getMessageReplyMode,
  getRunIdleTimeoutMs,
  getShowToolCalls,
  isOwnerNotifyChat,
} from '../config/schema';
import { log } from '../core/logger';
import { externalHints } from '../policy/external-hint';
import { canUseDm, canUseGroup } from '../policy/access';
import type { RunExecutor } from '../runtime/run-executor';
import type { SessionCatalog } from '../session/catalog';
import type { SessionStore } from '../session/store';
import type { WorkspaceStore } from '../workspace/store';
import { describeCron } from './cron';
import { jobTitleMd, type JobRunRecord, type ScheduledJob } from './types';
import { formatDateTime } from '../core/time-format';
import { scopeKey } from '../core/scope-key';
import { paths } from '../config/paths';
import { type RunContext, writeRunContext } from '../policy/run-context';
import {
  guestAccessInstruction,
  guestRunGuard,
  publicDmLimitsFor,
  restrictedChatGuard,
  restrictedChatInstruction,
  restrictedChatWorkspace,
  type RunGuard,
} from '../policy/owner-guard';

export interface JobRunnerDeps {
  channel: LarkChannel;
  executor: RunExecutor;
  sessions: SessionStore;
  sessionCatalog?: SessionCatalog;
  workspaces: WorkspaceStore;
  controls: Controls;
}

/** Session scope for a job — one conversation per job, never shared with a chat. */
export function jobScopeId(jobId: string): string {
  return `cron:${jobId}`;
}

/**
 * Run one scheduled job end to end: re-check the creator's access, submit the
 * run, drain it, and deliver the result into the job's chat.
 *
 * Never throws — a scheduler tick must survive one bad job, so every failure
 * comes back as a {@link JobRunRecord} with `ok: false` instead.
 */
export async function runScheduledJob(
  deps: JobRunnerDeps,
  job: ScheduledJob,
): Promise<JobRunRecord> {
  const startedAt = Date.now();
  const fail = (error: string): JobRunRecord => ({
    startedAt,
    finishedAt: Date.now(),
    ok: false,
    error,
  });

  // The creator's access is authority, re-evaluated on every fire: a job must
  // not outlive the permission that created it (`/remove user @them` has to
  // disarm whatever they scheduled, without anyone hunting for job ids).
  const access =
    job.chatType === 'p2p'
      ? canUseDm(deps.controls.profileConfig, deps.controls, job.creatorId)
      : canUseGroup(deps.controls.profileConfig, deps.controls, job.chatId, job.creatorId);
  if (!access.ok) {
    log.warn('scheduler', 'job-access-denied', { jobId: job.id, reason: access.reason });
    return fail(`创建者已无权限（${access.reason}）`);
  }

  const scopeId = jobScopeId(job.id);
  // The job remembers where it was created; without this the run would land in
  // whatever directory the scope happens to hold (or the profile default).
  if (job.cwd) deps.workspaces.setCwd(scopeId, job.cwd);
  // `fresh` is the default for a reason: a daily job that resumed forever would
  // drag a year of unrelated transcript into every run.
  if (job.session === 'fresh') deps.sessions.clear(scopeId);

  const capability = agentCapability(deps.controls.profileConfig);
  // A job someone else made runs fenced as their own messages in that chat
  // would; the owner's run as before.
  const ownerJob = isCreator(deps.controls, job.creatorId);
  const fence = ownerJob ? undefined : guestJobFence(deps, job, scopeId);
  // Owner-only scripts read who the run is for from here; without it they
  // take the run for the owner at the host's own terminal.
  const runContextFile = writeRunContext(paths.appDir, jobRunContext(deps, job, scopeId, ownerJob));

  const flow = await startRunFlow({
    scopeId,
    scope: {
      source: 'cron',
      actorId: job.creatorId,
      chatId: job.chatId,
      ...(job.threadId ? { threadId: job.threadId } : {}),
    },
    prompt: await buildJobPrompt(deps, job, startedAt, fence?.instructions ?? []),
    attachments: [],
    access,
    capability,
    profileConfig: deps.controls.profileConfig,
    sessions: deps.sessions,
    ...(deps.sessionCatalog ? { sessionCatalog: deps.sessionCatalog } : {}),
    workspaces: deps.workspaces,
    executor: deps.executor,
    ...(fence ? { guard: fence.guard } : {}),
    ...(fence?.cwd ? { cwd: fence.cwd } : {}),
    ...(runContextFile ? { runContextFile } : {}),
    now: Date.now(),
    observability: {
      profile: deps.controls.profile,
      agent: capability.agentId,
      source: 'cron',
      stage: 'submit',
    },
  });
  if (!flow.ok) {
    log.info('scheduler', 'job-rejected', { jobId: job.id, code: flow.rejectReason.code });
    return fail(flow.rejectReason.userVisible);
  }

  log.info('scheduler', 'job-started', {
    jobId: job.id,
    runId: flow.execution.runId,
    cwd: flow.cwdRealpath,
    resumed: Boolean(flow.resumeFrom),
  });

  // The idle watchdog only catches a silent agent; one that keeps working
  // past `cronRunMaxMinutes` is stopped the same way, so it cannot hold a
  // slot (and with it every job queued behind) for hours.
  const maxMs = getCronRunMaxMs(deps.controls.cfg);
  let overran = false;
  const cap = maxMs
    ? setTimeout(() => {
        overran = true;
        const { handle } = flow.execution;
        handle.interrupted = true;
        log.warn('scheduler', 'job-overran', { jobId: job.id, maxMinutes: maxMs / 60_000 });
        void handle.run.stop().catch(() => {
          /* stop errors are non-fatal */
        });
      }, maxMs)
    : undefined;

  let state: RunState;
  try {
    state = await processAgentStream(
      flow.execution.handle,
      flow.execution.subscribe(),
      scopeId,
      getRunIdleTimeoutMs(deps.controls.cfg),
      (event) =>
        recordRunSessionEvent({
          scopeId,
          sessions: deps.sessions,
          ...(deps.sessionCatalog ? { sessionCatalog: deps.sessionCatalog } : {}),
          capability,
          policy: flow.policy,
          event,
        }),
      async () => {},
    );
  } catch (err) {
    log.fail('scheduler', err, { jobId: job.id, step: 'stream' });
    return fail(err instanceof Error ? err.message : String(err));
  } finally {
    if (cap) clearTimeout(cap);
  }

  const shown = stripControlMarkers(state);
  const visible = getShowToolCalls(deps.controls.cfg)
    ? shown
    : { ...shown, blocks: shown.blocks.filter((b) => b.kind !== 'tool'), reasoning: { content: '', active: false } };

  await deliver(deps, job, visible).catch((err: unknown) => {
    log.fail('scheduler', err, { jobId: job.id, step: 'deliver' });
  });

  // 结果提醒主人: in the chats the owner reads results in, @ them with a line.
  const ownerId = ownerNotifyTarget(deps, job);
  if (ownerId) {
    const notice = planOwnerNotice({
      ownerId,
      terminal: overran ? 'error' : state.terminal,
      answerText: answerTextOf(state),
      ...(overran ? { error: `运行超过 ${maxMs! / 60_000} 分钟上限，已停止` } : state.errorMsg ? { error: state.errorMsg } : {}),
    });
    if (notice) {
      await sendToJobChat(deps, job, { text: notice.text }, notice.mentions).catch((err: unknown) => {
        log.warn('scheduler', 'owner-notice-failed', { jobId: job.id, err: String(err) });
      });
    }
  }

  const ok = state.terminal === 'done';
  // Stopped by the cap, not by a person or a shutdown: its own terminal, so
  // the scheduler counts it as a failure rather than a restart to replay.
  const terminal = !ok && overran ? 'max_duration' : state.terminal;
  log.info('scheduler', 'job-finished', {
    jobId: job.id,
    terminal,
    durationMs: Date.now() - startedAt,
  });
  return {
    startedAt,
    finishedAt: Date.now(),
    ok,
    terminal,
    ...(ok
      ? {}
      : {
          error:
            terminal === 'max_duration'
              ? `运行超过 ${maxMs! / 60_000} 分钟上限，已停止`
              : (state.errorMsg ?? `运行结束状态：${state.terminal}`),
        }),
  };
}

/**
 * The fence for a job someone other than the owner made: the guard, pinned
 * workspace and instructions their own message in that chat would get
 * (bot/channel.ts) — the guest guard, plus a restricted chat's limits, or the
 * public private-chat limits in their private chat.
 */
function guestJobFence(
  deps: JobRunnerDeps,
  job: ScheduledJob,
  scopeId: string,
): { guard: RunGuard; cwd?: string; instructions: string[] } {
  const { profileConfig } = deps.controls;
  const access = profileConfig.access;
  const restrictedChat =
    access.restrictedChats?.[job.chatId] ??
    (job.chatType === 'p2p' ? publicDmLimitsFor(access, [job.creatorId], job.chatId) : undefined);
  const restrictedCwd = restrictedChat ? restrictedChatWorkspace(restrictedChat) : undefined;
  if (restrictedCwd) mkdirSync(restrictedCwd, { recursive: true });
  const workspace = restrictedCwd ?? job.cwd ?? deps.workspaces.cwdFor(scopeId) ?? profileConfig.workspaces.default;
  const guestGuard = guestRunGuard(access, {
    larkChannelHome: paths.appDir,
    profile: deps.controls.profile,
    grantedTools: access.guestToolGrants?.[job.creatorId] ?? [],
    ...(workspace ? { workspace } : {}),
    chatId: job.chatId,
  });
  const guard = restrictedChat ? restrictedChatGuard(guestGuard, restrictedChat) : guestGuard;
  const guestAccess = guestAccessInstruction(guard);
  return {
    guard,
    ...(restrictedCwd ? { cwd: restrictedCwd } : {}),
    instructions: [
      ...(restrictedChat ? [restrictedChatInstruction(restrictedChat)] : []),
      ...(guestAccess ? [guestAccess] : []),
    ],
  };
}

/** Who a job's run is for, as a message's run records it (policy/run-context). */
function jobRunContext(deps: JobRunnerDeps, job: ScheduledJob, scopeId: string, ownerJob: boolean): RunContext {
  const chatName = job.chatType === 'p2p' ? undefined : deps.controls.knownChats?.find((c) => c.id === job.chatId)?.name;
  return {
    scope: scopeId,
    chatId: job.chatId,
    mode: job.chatType,
    ...(job.threadId ? { threadId: job.threadId } : {}),
    ...(chatName ? { chatName } : {}),
    senders: [{ openId: job.creatorId, ...(job.creatorName ? { name: job.creatorName } : {}), type: 'user' }],
    ownerRun: ownerJob,
    publicDm:
      job.chatType === 'p2p' && !ownerJob && Boolean(deps.controls.profileConfig.access.publicDm?.enabled),
    messageIds: [],
    updatedAt: new Date().toISOString(),
    source: 'cron',
    jobId: job.id,
  };
}

/**
 * Deliver the finished run into the job's chat.
 *
 * A scheduled run has no message to stream a reply onto and nobody is
 * necessarily watching when it starts, so the result goes out as one finished
 * message rather than a live card. In a topic group it replies to the message
 * that created the job, which is the only way to land inside that topic.
 */
async function deliver(deps: JobRunnerDeps, job: ScheduledJob, state: RunState): Promise<void> {
  const body = renderText(state);
  if (!body.trim()) {
    log.info('scheduler', 'deliver-skip-empty', { jobId: job.id });
    return;
  }
  const replyMode = getMessageReplyMode(deps.controls.cfg);
  const header = `⏰ 定时任务 ${jobTitleMd(job)} · ${scheduleLabel(job)}`;
  const payload =
    replyMode === 'card'
      ? { card: renderCard(headedState(state, header), await cardOptions(deps, job.chatId)) }
      : { markdown: `${header}\n\n${body}` };
  await sendToJobChat(deps, job, payload);
}

/** Post a plain notice (failure, auto-disable) into the job's chat. */
export async function notifyJobChat(
  deps: JobRunnerDeps,
  job: ScheduledJob,
  markdown: string,
): Promise<void> {
  await sendToJobChat(deps, job, { markdown }).catch((err: unknown) => {
    log.warn('scheduler', 'notify-failed', { jobId: job.id, err: String(err) });
  });
}

/** The owner to @ after this job's runs, when its chat is an owner-notify chat. */
function ownerNotifyTarget(deps: JobRunnerDeps, job: ScheduledJob): string | undefined {
  const ownerId = deps.controls.botOwnerId;
  return ownerId && isOwnerNotifyChat(deps.controls.cfg, job.chatId) ? ownerId : undefined;
}

async function sendToJobChat(
  deps: JobRunnerDeps,
  job: ScheduledJob,
  payload: { markdown: string } | { card: object } | { text: string },
  mentions?: MentionInfo[],
): Promise<void> {
  const withMentions = mentions && mentions.length > 0 ? { mentions } : {};
  const threaded =
    job.threadId && job.anchorMessageId
      ? { replyTo: job.anchorMessageId, replyInThread: true, ...withMentions }
      : undefined;
  if (threaded) {
    try {
      await deps.channel.send(job.chatId, payload, threaded);
      return;
    } catch (err) {
      // The anchor can be recalled or expire; a job whose topic anchor is gone
      // should still deliver, just at chat level.
      log.warn('scheduler', 'thread-send-failed', { jobId: job.id, err: String(err) });
    }
  }
  await deps.channel.send(job.chatId, payload, withMentions);
}

async function cardOptions(deps: JobRunnerDeps, chatId: string): Promise<RunCardRenderOptions> {
  const { profileConfig } = deps.controls;
  return {
    meta: {
      title: deps.channel.botIdentity?.name ?? deps.controls.profile,
      agent: profileConfig.agentKind,
      model: modelLabel(profileConfig.agentKind, profileConfig.preferences.model),
      effort: resolveEffortArg(profileConfig.agentKind, effortPrefForChat(profileConfig.preferences, chatId)),
      provider: agentDescriptor(profileConfig.agentKind).provider,
      sponsor: await agentAccountName(profileConfig),
    },
  };
}

/** Put the job banner in front of the rendered answer so the card self-identifies. */
function headedState(state: RunState, header: string): RunState {
  return {
    ...state,
    blocks: [{ kind: 'text', content: `${header}\n\n`, streaming: false }, ...state.blocks],
  };
}

export function scheduleLabel(job: ScheduledJob): string {
  if (job.schedule.kind === 'cron') return describeCron(job.schedule.expr);
  return `单次 ${formatDateTime(job.schedule.at)}`;
}


/**
 * Frame the ask so the agent knows it is running unattended: nobody is waiting
 * to answer a clarifying question, and the reply lands in a chat as-is.
 *
 * The job's own chat memory and the profile's skill index come along too: a
 * scheduled run has no conversation to pick context up from, so without this it
 * would be the one place the bot forgets everything it was taught.
 */
async function buildJobPrompt(
  deps: JobRunnerDeps,
  job: ScheduledJob,
  firedAt: number,
  fenceInstructions: readonly string[],
): Promise<string> {
  const store = deps.controls.knowledge;
  // Chat memory is keyed by the *originating* chat's scope, not the job's own
  // `cron:<id>` scope — the job should inherit what that conversation taught
  // the bot, which is where it was created.
  const originScope = scopeKey(job.chatId, job.threadId);
  // A job the owner set up in their own private chat sees what that chat sees.
  const ownerPrivate = job.chatType === 'p2p' && isCreator(deps.controls, job.creatorId);
  const knowledge = store
    ? await buildKnowledgeContext({
        store,
        scopeId: originScope,
        ownerPrivate,
        ...nativeSkillOption(deps.controls.profileConfig.agentKind),
      }).catch(() => undefined)
    : undefined;
  const relevant = store
    ? await findRelevantNotes({ store, scopeId: originScope, ownerPrivate, query: job.prompt }).catch(() => undefined)
    : undefined;
  const external = job.chatType === 'p2p' ? false : await externalHints(deps.channel).group(job.chatId);
  return [
    ...(knowledge ? [promptSection('bridge_knowledge', knowledge), ''] : []),
    ...(relevant ? [promptSection('relevant_notes', relevant), ''] : []),
    ...(fenceInstructions.length > 0 ? [...fenceInstructions, ''] : []),
    `[定时任务 ${job.id}]`,
    `本次运行由 bridge 调度器在 ${formatDateTime(firedAt)} 触发（${scheduleLabel(job)}），没有人在旁边等着回答追问。`,
    '请直接完成任务并给出可以直接发到群里的结论；需要澄清的地方按最合理的假设推进，并在结论里说明假设。',
    ...(external === true ? ['结果要发到的群，飞书标为外部群（群里有其他租户的人）。'] : []),
    ...(external === 'unknown' ? ['结果要发到的群在飞书里是不是外部群：未知（这次没读到）。'] : []),
    ...(ownerNotifyTarget(deps, job) ? [OWNER_BRIEF_INSTRUCTION] : []),
    '',
    '任务内容：',
    job.prompt,
  ].join('\n');
}
