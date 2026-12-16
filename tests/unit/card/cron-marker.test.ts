import { describe, expect, it } from 'vitest';
import {
  agentCronInstruction,
  cronNotices,
  cronRequestsIn,
  cronRequestsOf,
  stripCronMarkers,
} from '../../../src/card/cron-marker.js';
import { renderFinalCard } from '../../../src/card/final-card.js';
import { renderCard } from '../../../src/card/run-renderer.js';
import { initialState, stripControlMarkers, type RunState } from '../../../src/card/run-state.js';
import { renderText } from '../../../src/card/text-renderer.js';

function done(blocks: RunState['blocks'], extra: Partial<RunState> = {}): RunState {
  return { ...initialState, blocks, terminal: 'done', footer: null, ...extra };
}

describe('[[CRON_…]] grammar', () => {
  it('reads ADD with name, prompt and trailing options, in either colon and bar width', () => {
    const line = '[[CRON_ADD：0 * * * * ｜ 电池型号巡检 | 跑巡检脚本，有异常就汇报 | chat=oc_abc | session=continue]]';
    expect(cronRequestsOf(`好的，建上了。\n${line}`)).toEqual([
      {
        action: 'add',
        line,
        target: '0 * * * *',
        name: '电池型号巡检',
        prompt: '跑巡检脚本，有异常就汇报',
        chat: 'oc_abc',
        session: 'continue',
      },
    ]);
  });

  it('keeps bars and key=value text inside the prompt; only trailing parts are options', () => {
    const [req] = cronRequestsOf('[[CRON_ADD: @daily | 日报 | 统计 a=1 的设备 | 再按区域 | 分组]]');
    expect(req).toMatchObject({ target: '@daily', name: '日报', prompt: '统计 a=1 的设备 | 再按区域 | 分组' });
    expect(req?.chat).toBeUndefined();
  });

  it('reads the other actions with an id or name and an optional chat', () => {
    expect(
      cronRequestsOf('[[CRON_REMOVE: a1b2c3]]\n[[CRON_PAUSE: 日报 | chat=电池异常群]]\n[[CRON_RESUME: x]]\n[[CRON_RUN: y]]').map(
        (r) => [r.action, r.target, r.chat],
      ),
    ).toEqual([
      ['remove', 'a1b2c3', undefined],
      ['pause', '日报', '电池异常群'],
      ['resume', 'x', undefined],
      ['run', 'y', undefined],
    ]);
  });

  it('ignores markers inside fenced code and in the middle of a line', () => {
    const text = [
      '标记长这样：`[[CRON_REMOVE: a1]]`，正文里提到 [[CRON_RUN: b2]] 不算。',
      '```',
      '[[CRON_ADD: @hourly | x | y]]',
      '```',
    ].join('\n');
    expect(cronRequestsOf(text)).toEqual([]);
    expect(stripCronMarkers(text)).toBe(text);
  });

  it('takes single brackets in the body, so a quoted tag does not lose the job', () => {
    const line = '[[CRON_ADD: at 2026-12-16 22:35 | [B-06] 日报检查 | 发 [BRIDGE/1] B-06 RES，列表 a[0] 也算 | session=continue]]';
    expect(cronRequestsOf(`已接手。\n\n${line}`)).toEqual([
      {
        action: 'add',
        line,
        target: 'at 2026-12-16 22:35',
        name: '[B-06] 日报检查',
        prompt: '发 [BRIDGE/1] B-06 RES，列表 a[0] 也算',
        session: 'continue',
      },
    ]);
    expect(stripCronMarkers(`已接手。\n\n${line}`)).toBe('已接手。');
  });

  it('reports a line meant as a marker that cannot be read, and strips it', () => {
    const nested = '[[CRON_ADD: @daily | 日报 | 最后只回 [[NO_REPLY]] 就行]]';
    const two = '[[CRON_RUN: a1]] [[CRON_RUN: b2]]';
    const cut = '[[CRON_ADD: @daily | 日报 | 第一步';
    for (const [line, action] of [[nested, 'add'], [two, 'run'], [cut, 'add']] as const) {
      expect(cronRequestsOf(`好的\n${line}`)).toEqual([{ action, line, target: '', malformed: true }]);
      expect(stripCronMarkers(`好的\n${line}`)).toBe('好的');
    }
  });

  it('leaves prose that starts with a marker, and fenced broken ones, alone', () => {
    const text = '[[CRON_RUN: a1]] 这种写法是立刻试跑。\n[[CRON_ADD]] 是建任务。\n```\n[[CRON_ADD: @daily | x | [[y]] ]]\n```';
    expect(cronRequestsOf(text)).toEqual([]);
    expect(stripCronMarkers(text)).toBe(text);
  });

  it('collects markers from every text block of the run, not bridge notes', () => {
    const state = done([
      { kind: 'text', content: '先看一下。\n[[CRON_RUN: a1]]', streaming: false },
      { kind: 'text', content: '[[CRON_REMOVE: b2]]', streaming: false, note: 'supplement' },
      { kind: 'text', content: '好了\n[[CRON_PAUSE: c3]]', streaming: false },
    ]);
    expect(cronRequestsIn(state).map((r) => r.target)).toEqual(['a1', 'c3']);
  });
});

describe('stripping and notes', () => {
  it('strips complete marker lines, and a partial one still streaming in', () => {
    expect(stripCronMarkers('建好了。\n[[CRON_ADD: @daily | 日报 | 写日报]]\n')).toBe('建好了。');
    expect(stripCronMarkers('建好了。\n[[CRON_A', true)).toBe('建好了。');
    expect(stripCronMarkers('建好了。\n[[CRON_A')).toBe('建好了。\n[[CRON_A');
  });

  it('control-marker stripping removes the lines from what the reply shows', () => {
    const shown = stripControlMarkers(done([{ kind: 'text', content: '答案\n[[CRON_RUN: a1]]', streaming: false }]));
    expect(JSON.stringify(shown.blocks)).not.toContain('CRON_RUN');
  });

  it('shows one line per marker under the answer in every reply mode', () => {
    const state = done([{ kind: 'text', content: '好的', streaming: false }], {
      cron: [
        { kind: 'done', action: 'add', title: '「日报」`a1`', detail: '每天 00:00（@daily），下次 12-05 00:00' },
        { kind: 'rejected', action: 'remove', reason: '本会话里找不到任务「x」' },
      ],
    });
    for (const out of [JSON.stringify(renderCard(state)), renderText(state), JSON.stringify(renderFinalCard(state, { headerTemplate: 'violet' }))]) {
      expect(out).toContain('已建定时任务');
      expect(out).toContain('定时任务没有删除');
    }
    expect(cronNotices([{ kind: 'done', action: 'run', title: '`a1`' }])[0]).toContain('结果会单独发出来');
  });

  it('the owner instruction carries the job list with what each job does', () => {
    const text = agentCronInstruction({
      jobs: [{ id: 'a1', name: '电池巡检', schedule: '每小时', status: '下次 12-05 10:00', where: '本会话', prompt: '跑巡检脚本' }],
      others: 2,
      limits: { perTurn: 5, minIntervalMinutes: 15, onceMaxDays: 30, maxAgentJobs: 30 },
    });
    expect(text).toContain('`a1`「电池巡检」');
    expect(text).toContain('要做的事：跑巡检脚本');
    expect(text).toContain('另有 2 条没列出');
    expect(text).toContain('[[CRON_ADD:');
  });
});
