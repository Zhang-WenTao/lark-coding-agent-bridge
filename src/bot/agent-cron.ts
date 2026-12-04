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
 * The agent managing scheduled jobs for the owner (`[[CRON_…]]` lines, see
 * card/cron-marker): what `/cron` does, without the owner sending it.
 *
 * Gates, checked once when the run that wrote the markers finishes:
 * - the owner's runs only — anyone else's markers are refused (a guest could
 *   talk the agent into writing one);
 * - a marker line found verbatim in what the run was given (the owner's
 *   message, quotes, the chat context read back) is an echo of someone's
 *   text, not the agent's own request: refused;
 * - at most {@link AGENT_CRON_LIMITS}.perTurn markers a run, cron schedules
 *   no tighter than `minIntervalMinutes`, one-shots within `onceMaxDays`, at
 *   most `maxAgentJobs` enabled jobs the agent created;
 * - another chat (`chat=`) only among the groups the bot is in
 *   (`controls.knownChats`); removing, pausing, resuming and running only
 *   the owner's jobs, in this chat or the one named.
 *
 * The job is the same as one the owner made with `/cron`: `creatorId` is the
 * owner, and the runner re-checks that access on every fire, so a job the
 * agent made never runs with more than the owner's own `/cron` job would.
 */

export const AGENT_CRON_LIMITS = {
  perTurn: 5,
  minIntervalMinutes: 15,
  onceMaxDays: 30,
  maxAgentJobs: 30,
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

export interface AgentCronInput {
  requests: readonly CronRequest[];
  ownerRun: boolean;
  /** The owner, who the jobs are made for. */
  ownerId: string;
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

function applyOne(input: AgentCronInput, request: CronRequest, index: number): Applied {
  const { host, now } = input;
  if (!input.ownerRun) return { reason: '只有主人发起的对话能改定时任务' };
  if (!host) return { reason: '当前 bridge 没有启用定时任务' };
  if (index >= AGENT_CRON_LIMITS.perTurn) return { reason: `一轮最多 ${AGENT_CRON_LIMITS.perTurn} 条` };
  if (input.input.includes(request.line)) return { reason: '这条标记和这一轮收到的文字一模一样，当作照抄，没有执行' };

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
      if (gap !== undefined && gap < AGENT_CRON_LIMITS.minIntervalMinutes * 60_000) {
        return { reason: `间隔太短（最短 ${AGENT_CRON_LIMITS.minIntervalMinutes} 分钟）` };
      }
    } else if (schedule.value.at - now > AGENT_CRON_LIMITS.onceMaxDays * 86_400_000) {
      return { reason: `一次性任务只能排在 ${AGENT_CRON_LIMITS.onceMaxDays} 天内` };
    }
    const jobs = host.jobs.list();
    if (jobs.filter((j) => j.origin === 'agent' && j.enabled).length >= AGENT_CRON_LIMITS.maxAgentJobs) {
      return { reason: `你建的任务启用中的已有 ${AGENT_CRON_LIMITS.maxAgentJobs} 条，先删掉或暂停一些` };
    }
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
      creatorId: input.ownerId,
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
      summary: `新建 ${armed.id}「${armed.name}」${scheduleSummaryPlain(armed)}`,
    };
  }

  const found = findJob(host, target, request.target);
  if ('reason' in found) return found;
  const job = found.job;
  if (job.creatorId !== input.ownerId) return { reason: `${jobTitleMd(job)} 不是主人建的，不能动` };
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
 * The jobs shown to the agent in the owner's runs. The owner's private chat
 * sees every job; elsewhere only this chat's, the rest counted.
 */
export function agentCronListing(input: {
  jobs: readonly ScheduledJob[];
  hereChatId: string;
  ownerPrivate: boolean;
  knownChats: readonly { id: string; name: string }[];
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
      return {
        id: job.id,
        ...(job.name ? { name: job.name } : {}),
        schedule: scheduleSummaryPlain(job),
        status: jobStatusLine(job),
        ...(last ? { lastRun: truncate(last, 80) } : {}),
        where,
        prompt: truncate(job.prompt, 100),
      };
    }),
    others: input.jobs.length - shown.length,
  };
}
