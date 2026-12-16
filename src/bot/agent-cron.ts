import type { CronListing, CronNote, CronRequest } from '../card/cron-marker';
import { formatDateTime } from '../core/time-format';
import { log } from '../core/logger';
import {
  jobStatusLine,
  jobTitleMd,
  lastRunLine,
  normalizeJobName,
  parseSchedule,
  scheduleSummaryPlain,
  truncate,
} from '../scheduler/command';
import { nextCronTimeFor } from '../scheduler/cron';
import type { ScheduledJob } from '../scheduler/types';

/**
 * The agent managing scheduled jobs (`[[CRON_…]]` lines, see
 * card/cron-marker): what `/cron` does, without anyone sending it. The owner
 * has it everywhere; anyone else who may use the bot has it for their own
 * jobs in the chat they are in (boss 2026-12-07).
 *
 * Gates, checked once when the run that wrote the markers finishes:
 * - a marker line found verbatim in what the run was given (a message,
 *   quotes, the chat context read back) is an echo of someone's text, not
 *   the agent's own request: refused;
 * - the owner's runs: at most {@link AGENT_CRON_LIMITS}.perTurn markers,
 *   cron schedules no tighter than `minIntervalMinutes`, one-shots within
 *   `onceMaxDays`, at most `maxAgentJobs` enabled jobs the agent made for the
 *   owner; another chat (`chat=`) only among the groups the bot is in
 *   (`controls.knownChats`); any job there or here, whoever made it;
 * - anyone else's runs ({@link AGENT_CRON_LIMITS}.guest): the job is theirs
 *   (`creatorId` is the guest the run answers, never the owner), in this chat
 *   only, and only their own jobs can be removed, paused, resumed or run;
 *   tighter limits, per person and for all guests together. A run with a bot
 *   in it, or no guest to make the job for, gets nothing.
 *
 * The runner re-checks the creator's access on every fire and fences a
 * guest's job as their own messages would be (scheduler/runner), so a job
 * never runs with more than its creator could do by asking.
 */

export const AGENT_CRON_LIMITS = {
  perTurn: 5,
  minIntervalMinutes: 15,
  onceMaxDays: 30,
  maxAgentJobs: 30,
  guest: {
    perTurn: 3,
    minIntervalMinutes: 60,
    onceMaxDays: 30,
    /** Enabled jobs one guest may have. */
    perPerson: 5,
    /** Enabled jobs all guests together may have. */
    maxGuestJobs: 20,
  },
} as const;

/** What of the scheduler this needs; `Scheduler` is one. */
export interface AgentCronHost {
  jobs: {
    list(): ScheduledJob[];
    get(id: string): ScheduledJob | undefined;
    add(job: Omit<ScheduledJob, 'id'>): ScheduledJob;
    update(id: string, patch: Partial<ScheduledJob>): ScheduledJob | undefined;
    remove(id: string): boolean;
  };
  armJob(id: string): ScheduledJob | undefined;
  runNow(id: string): Promise<unknown>;
}

export interface AgentCronHere {
  chatId: string;
  chatType: ScheduledJob['chatType'];
  threadId?: string;
  /** The message the run answers: a job made here replies under it, as `/cron add` does. */
  anchorMessageId?: string;
  cwd?: string;
}

/** Who a guest run's jobs are made for (see {@link cronGuestOf}). */
export interface AgentCronGuest {
  id: string;
  name?: string;
}

export interface AgentCronInput {
  requests: readonly CronRequest[];
  ownerRun: boolean;
  /** The owner: whom the jobs of an owner run are made for, and whose jobs are not a guest's. */
  ownerId: string;
  /** Someone else's run: whom its jobs are made for. Without one, a guest run changes nothing. */
  guest?: AgentCronGuest;
  host: AgentCronHost | undefined;
  here: AgentCronHere;
  /** The groups the bot is in. */
  knownChats: readonly { id: string; name: string }[];
  /** Everything the run was given; a marker line found in it is an echo. */
  input: string;
  now: number;
  /** Stop a run of the job that is in progress (removing or pausing it). */
  interrupt?: (jobId: string) => boolean;
}

export interface AgentCronAudit {
  action: CronRequest['action'];
  ok: boolean;
  jobId?: string;
  chatId?: string;
  summary: string;
}

export interface AgentCronOutcome {
  notes: CronNote[];
  audit: AgentCronAudit[];
}

type Target = { chatId: string; here: true } | { chatId: string; here: false; name: string };

export function applyAgentCron(input: AgentCronInput): AgentCronOutcome {
  const notes: CronNote[] = [];
  const audit: AgentCronAudit[] = [];
  input.requests.forEach((request, index) => {
    const result = applyOne(input, request, index);
    if ('reason' in result) {
      notes.push({ kind: 'rejected', action: request.action, reason: result.reason });
      audit.push({ action: request.action, ok: false, summary: `拒绝：${result.reason}｜${truncate(request.line, 300)}` });
    } else {
      notes.push(result.note);
      audit.push({
        action: request.action,
        ok: true,
        jobId: result.job.id,
        chatId: result.job.chatId,
        summary: `${result.summary}｜${truncate(request.line, 300)}`,
      });
    }
  });
  return { notes, audit };
}

type Applied = { note: CronNote; job: ScheduledJob; summary: string } | { reason: string };

/**
 * Who a run's jobs would be made for when the owner did not start it: the
 * last sender who is neither the owner nor a bot. None when a bot is in the
 * batch (bots must not schedule each other) or only the owner wrote.
 */
export function cronGuestOf(
  batch: readonly { senderId: string; senderName?: string; bot: boolean }[],
  isOwner: (senderId: string) => boolean,
): AgentCronGuest | undefined {
  if (batch.some((m) => m.bot)) return undefined;
  const last = [...batch].reverse().find((m) => !isOwner(m.senderId));
  if (!last) return undefined;
  return { id: last.senderId, ...(last.senderName ? { name: last.senderName } : {}) };
}

function applyOne(input: AgentCronInput, request: CronRequest, index: number): Applied {
  const { host, now } = input;
  const guest = input.ownerRun ? undefined : input.guest;
  if (!input.ownerRun && !guest) return { reason: '这一轮没有能记成任务创建人的人（有机器人的消息不能改定时任务）' };
  if (!host) return { reason: '当前 bridge 没有启用定时任务' };
  if (request.malformed) return { reason: '标记格式不对，没有执行（要写在同一行里，以 `]]` 结尾，内容里不能有 `]]`）' };
  const limits = guest ? AGENT_CRON_LIMITS.guest : AGENT_CRON_LIMITS;
  if (index >= limits.perTurn) return { reason: `一轮最多 ${limits.perTurn} 条` };
  if (input.input.includes(request.line)) return { reason: '这条标记和这一轮收到的文字一模一样，当作照抄，没有执行' };
  if (guest && request.chat && request.chat !== input.here.chatId) {
    return { reason: '只能管当前会话里的任务，不能用 chat= 指定别的会话' };
  }

  const target = resolveTarget(input, request.chat);
  if ('reason' in target) return target;
  const where = target.here ? '' : `，发到群「${target.name}」`;

  if (request.action === 'add') {
    const name = normalizeJobName(request.name ?? '');
    if (!name.ok) return { reason: name.error };
    if (!name.value) return { reason: '缺少名称（名称要说清这条任务做什么）' };
    if (!request.prompt) return { reason: '缺少要做的事' };
    const schedule = parseSchedule(request.target, now);
    if (!schedule.ok) return { reason: schedule.error };
    if (schedule.value.kind === 'cron') {
      const gap = minIntervalMs(schedule.value.expr, now);
      if (gap !== undefined && gap < limits.minIntervalMinutes * 60_000) {
        return { reason: `间隔太短（最短 ${intervalLabel(limits.minIntervalMinutes)}）` };
      }
    } else if (schedule.value.at - now > limits.onceMaxDays * 86_400_000) {
      return { reason: `一次性任务只能排在 ${limits.onceMaxDays} 天内` };
    }
    const jobs = host.jobs.list();
    const full = guest
      ? guestRoomFor(jobs, input.ownerId, guest.id)
      : jobs.filter((j) => j.origin === 'agent' && j.enabled && j.creatorId === input.ownerId).length >=
          AGENT_CRON_LIMITS.maxAgentJobs
        ? `你建的任务启用中的已有 ${AGENT_CRON_LIMITS.maxAgentJobs} 条，先删掉或暂停一些`
        : undefined;
    if (full) return { reason: full };
    if (jobs.some((j) => j.chatId === target.chatId && j.name === name.value)) {
      return { reason: `同一个会话里已有叫「${name.value}」的任务（要改就先删再建）` };
    }
    const here = input.here;
    const created = host.jobs.add({
      name: name.value,
      prompt: request.prompt,
      schedule: schedule.value,
      session: request.session ?? 'fresh',
      chatId: target.chatId,
      chatType: target.here ? here.chatType : 'group',
      ...(target.here && here.threadId ? { threadId: here.threadId } : {}),
      ...(target.here && here.anchorMessageId ? { anchorMessageId: here.anchorMessageId } : {}),
      creatorId: guest ? guest.id : input.ownerId,
      ...(guest?.name ? { creatorName: guest.name } : {}),
      // Another chat's job runs in that chat's own workspace, as `/cron add` sent there would.
      ...(target.here && here.cwd ? { cwd: here.cwd } : {}),
      enabled: true,
      createdAt: now,
      origin: 'agent',
    });
    const armed = host.armJob(created.id) ?? created;
    const next = armed.nextRunAt ? `下次 ${formatDateTime(armed.nextRunAt)}` : '未排期';
    return {
      job: armed,
      note: { kind: 'done', action: 'add', title: jobTitleMd(armed), detail: `${scheduleSummaryPlain(armed)}，${next}${where}` },
      summary: `新建 ${armed.id}「${armed.name}」${scheduleSummaryPlain(armed)}${guest ? `，创建人 ${guest.id}` : ''}`,
    };
  }

  const found = findJob(host, target, request.target);
  if ('reason' in found) return found;
  const job = found.job;
  if (guest && job.creatorId !== guest.id) return { reason: `${jobTitleMd(job)} 不是你建的，不能动` };
  const title = jobTitleMd(job);
  switch (request.action) {
    case 'remove': {
      host.jobs.remove(job.id);
      const stopped = input.interrupt?.(job.id) === true;
      const detail = [target.here ? '' : `在群「${target.name}」`, stopped ? '中断了正在执行的那次' : '']
        .filter(Boolean)
        .join('，');
      return {
        job,
        note: { kind: 'done', action: 'remove', title, ...(detail ? { detail } : {}) },
        summary: `删除 ${job.id}「${job.name ?? ''}」`,
      };
    }
    case 'pause': {
      host.jobs.update(job.id, { enabled: false });
      host.armJob(job.id);
      const stopped = input.interrupt?.(job.id) === true;
      return {
        job,
        note: { kind: 'done', action: 'pause', title, ...(stopped ? { detail: '中断了正在执行的那次' } : {}) },
        summary: `暂停 ${job.id}「${job.name ?? ''}」`,
      };
    }
    case 'resume': {
      // A paused job does not count against the caps; turning it back on has to fit them.
      if (guest && !job.enabled) {
        const full = guestRoomFor(
          host.jobs.list().filter((j) => j.id !== job.id),
          input.ownerId,
          guest.id,
        );
        if (full) return { reason: full };
      }
      // Resuming also clears the failure streak, as `/cron resume` does.
      host.jobs.update(job.id, { enabled: true, failureStreak: 0 });
      const armed = host.armJob(job.id) ?? job;
      return {
        job: armed,
        note: { kind: 'done', action: 'resume', title, detail: armed.nextRunAt ? `下次 ${formatDateTime(armed.nextRunAt)}` : '未排期' },
        summary: `恢复 ${job.id}「${job.name ?? ''}」`,
      };
    }
    default: {
      void host.runNow(job.id).catch((err: unknown) => {
        log.fail('scheduler', err, { jobId: job.id, step: 'agent-run' });
      });
      return { job, note: { kind: 'done', action: 'run', title }, summary: `试跑 ${job.id}「${job.name ?? ''}」` };
    }
  }
}

/** Why a guest may not have one more enabled job, or undefined when they may. */
function guestRoomFor(jobs: readonly ScheduledJob[], ownerId: string, guestId: string): string | undefined {
  const { perPerson, maxGuestJobs } = AGENT_CRON_LIMITS.guest;
  const enabled = jobs.filter((j) => j.enabled);
  if (enabled.filter((j) => j.creatorId === guestId).length >= perPerson) {
    return `你建的定时任务启用中的已有 ${perPerson} 条，先删掉或暂停一些`;
  }
  if (enabled.filter((j) => j.creatorId !== ownerId).length >= maxGuestJobs) {
    return `大家建的定时任务启用中的已有 ${maxGuestJobs} 条，到上限了，请找主人`;
  }
  return undefined;
}

function intervalLabel(minutes: number): string {
  return minutes % 60 === 0 ? `${minutes / 60} 小时` : `${minutes} 分钟`;
}

function resolveTarget(input: AgentCronInput, chat: string | undefined): Target | { reason: string } {
  if (!chat || chat === input.here.chatId) return { chatId: input.here.chatId, here: true };
  const byId = input.knownChats.find((c) => c.id === chat);
  if (byId) return { chatId: byId.id, here: false, name: byId.name };
  const byName = input.knownChats.filter((c) => c.name === chat);
  if (byName.length === 1) return { chatId: byName[0]!.id, here: false, name: byName[0]!.name };
  if (byName.length > 1) return { reason: `有 ${byName.length} 个群都叫「${chat}」，请用 chat_id` };
  return { reason: `「${truncate(chat, 60)}」不是 bot 所在的群` };
}

function findJob(host: AgentCronHost, target: Target, key: string): { job: ScheduledJob } | { reason: string } {
  const wanted = key.trim();
  const where = target.here ? '本会话' : `群「${target.name}」`;
  if (!wanted) return { reason: '缺少任务 id 或名称' };
  const inChat = host.jobs.list().filter((j) => j.chatId === target.chatId);
  const byId = inChat.find((j) => j.id === wanted);
  if (byId) return { job: byId };
  const byName = inChat.filter((j) => j.name === wanted);
  if (byName.length === 1) return { job: byName[0]! };
  if (byName.length > 1) return { reason: `${where}有 ${byName.length} 个叫「${wanted}」的任务，请用 id` };
  return { reason: `${where}里找不到任务「${truncate(wanted, 60)}」` };
}

/**
 * The shortest gap between two fires of `expr` over the next week (the
 * pattern repeats weekly for every expression `/cron` accepts, months aside).
 */
export function minIntervalMs(expr: string, now: number): number | undefined {
  const horizon = now + 8 * 86_400_000;
  let prev = nextCronTimeFor(expr, new Date(now))?.getTime();
  let min: number | undefined;
  for (let i = 0; prev !== undefined && prev <= horizon && i < 2_000; i++) {
    const next = nextCronTimeFor(expr, new Date(prev))?.getTime();
    if (next === undefined) break;
    const gap = next - prev;
    if (min === undefined || gap < min) min = gap;
    prev = next;
  }
  return min;
}

/**
 * The jobs shown to the agent. The owner's private chat sees every job;
 * elsewhere only this chat's, the rest counted. With `ownerId`, each says who
 * made it (the owner, or the guest by name when known).
 */
export function agentCronListing(input: {
  jobs: readonly ScheduledJob[];
  hereChatId: string;
  ownerPrivate: boolean;
  knownChats: readonly { id: string; name: string }[];
  ownerId?: string;
  max?: number;
}): { jobs: CronListing[]; others: number } {
  const names = new Map(input.knownChats.map((c) => [c.id, c.name]));
  const visible = input.ownerPrivate ? input.jobs : input.jobs.filter((j) => j.chatId === input.hereChatId);
  const max = input.max ?? 50;
  const shown = visible.slice(0, max);
  return {
    jobs: shown.map((job) => {
      const where =
        job.chatId === input.hereChatId
          ? '本会话'
          : names.has(job.chatId)
            ? `群「${names.get(job.chatId)}」chat=${job.chatId}`
            : job.chatType === 'p2p'
              ? `私聊 chat=${job.chatId}`
              : `群 chat=${job.chatId}`;
      const last = lastRunLine(job);
      const creator =
        input.ownerId === undefined
          ? undefined
          : job.creatorId === input.ownerId
            ? '主人'
            : job.creatorName
              ? `${job.creatorName}（${job.creatorId}）`
              : job.creatorId;
      return {
        id: job.id,
        ...(job.name ? { name: job.name } : {}),
        schedule: scheduleSummaryPlain(job),
        status: jobStatusLine(job),
        ...(last ? { lastRun: truncate(last, 80) } : {}),
        where,
        ...(creator ? { creator } : {}),
        prompt: truncate(job.prompt, 100),
      };
    }),
    others: input.jobs.length - shown.length,
  };
}
