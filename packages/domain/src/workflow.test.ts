import { describe, expect, it } from 'vitest';
import {
  INITIAL_STATE,
  WorkflowError,
  durationMs,
  evalLogic,
  logicData,
  parseDefinition,
  renderTitle,
  step,
  taskOutcomes,
  triggerMatches,
  type InstanceState,
  type WorkflowDefinition,
  type WorkflowEvent,
} from './workflow.js';

const G = '11111111-1111-4111-8111-111111111111';
const U = '22222222-2222-4222-8222-222222222222';
const R = '33333333-3333-4333-8333-333333333333';

const invoice: WorkflowDefinition = {
  key: 'invoice-approval',
  name: 'Invoice approval',
  trigger: { templateKey: 'invoice' },
  start: 'review',
  steps: {
    review: {
      type: 'task',
      title: 'Review invoice {invoiceNo}',
      assignee: { type: 'group', id: G },
      dueIn: 'P2D',
      outcomes: {
        approve: { next: [{ when: { '>': [{ var: 'amount' }, 1000] }, next: 'manager' }, { next: 'approved' }] },
        reject: { next: 'rejected', commentRequired: true },
      },
    },
    manager: {
      type: 'task',
      title: 'Manager approval {invoice_no}',
      assignee: { type: 'user', id: U },
      outcomes: { approve: { next: 'approved' }, reject: { next: 'rejected', commentRequired: true } },
    },
    approved: { type: 'end', result: 'approved' },
    rejected: { type: 'end', result: 'rejected' },
  },
};

const parallel = (mode: 'any' | 'all'): WorkflowDefinition => ({
  key: 'par',
  name: 'Parallel',
  start: 'sign',
  steps: {
    sign: {
      type: 'parallel',
      mode,
      tasks: [
        { key: 'a', title: 'A {n}', assignee: { type: 'user', id: U } },
        { key: 'b', title: 'B', assignee: { type: 'role', id: R } },
        { key: 'c', title: 'C', assignee: { type: 'group', id: G } },
      ],
      approve: 'done',
      reject: 'back',
      rejectCommentRequired: true,
    },
    back: { type: 'end', result: 'rejected' },
    done: { type: 'end', result: 'approved' },
  },
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const clone = (d: WorkflowDefinition): any => structuredClone(d);
const data = (amount: number) => logicData({ amount, invoice_no: 'INV-1' });
const start = (def: WorkflowDefinition, d: unknown = data(10)) => step(def, INITIAL_STATE, { type: 'start', data: d });
const complete = (def: WorkflowDefinition, s: InstanceState, taskKey: string, outcome: string, comment?: string, d: unknown = data(10)) =>
  step(def, s, { type: 'complete', taskKey, outcome, comment: comment ?? null, data: d } satisfies WorkflowEvent);
const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return (e as WorkflowError).code;
  }
  return null;
};

describe('JSONLogic subset', () => {
  const d = { a: 5, s: 'x', arr: [1, 2], n: { m: 3 } };
  it.each([
    [{ '>': [{ var: 'a' }, 4] }, true],
    [{ '>=': [{ var: 'a' }, 5] }, true],
    [{ '<': [1, { var: 'a' }, 10] }, true],
    [{ '<=': [6, { var: 'a' }, 10] }, false],
    [{ '==': [{ var: 'a' }, '5'] }, true],
    [{ '===': [{ var: 'a' }, '5'] }, false],
    [{ '!=': [{ var: 'a' }, 6] }, true],
    [{ '!==': [1, 1] }, false],
    [{ and: [true, { var: 'a' }] }, 5],
    [{ or: [0, '', { var: 's' }] }, 'x'],
    [{ '!': [{ var: 'missing' }] }, true],
    [{ '!!': [[]] }, false],
    [{ if: [{ var: 'missing' }, 'a', { '==': [1, 1] }, 'b', 'c'] }, 'b'],
    [{ in: ['x', ['x', 'y']] }, true],
    [{ in: ['ell', 'hello'] }, true],
    [{ '+': [1, 2, { var: 'a' }] }, 8],
    [{ '-': [{ var: 'a' }] }, -5],
    [{ '*': [2, 3] }, 6],
    [{ '/': [9, 3] }, 3],
    [{ '%': [9, 4] }, 1],
    [{ min: [3, 1, 2] }, 1],
    [{ max: [3, 1, 2] }, 3],
    [{ cat: ['a', { var: 's' }, null] }, 'ax'],
    [{ var: 'n.m' }, 3],
    [{ var: 'arr.1' }, 2],
    [{ var: ['nope', 'dflt'] }, 'dflt'],
    [{ missing: ['a', 'zz'] }, ['zz']],
  ])('%j', (logic, expected) => {
    expect(evalLogic(logic, d)).toEqual(expected);
  });
  it('rejects unknown operators and multi-key objects', () => {
    expect(() => evalLogic({ nope: [1] }, {})).toThrow(WorkflowError);
    expect(() => evalLogic({ a: 1, b: 2 }, {})).toThrow(WorkflowError);
  });
});

describe('definition validation', () => {
  it('accepts the invoice definition', () => {
    expect(parseDefinition(invoice).issues).toEqual([]);
  });
  it('reports schema problems with paths', () => {
    const r = parseDefinition({ ...invoice, steps: { ...invoice.steps, review: { ...invoice.steps.review, dueIn: 'two days' } } });
    expect(r.def).toBeNull();
    expect(r.issues.map((i) => i.path)).toContain('steps.review.dueIn');
  });
  it('reports unknown operators in conditions with a path', () => {
    const bad = clone(invoice);
    bad.steps.review!.outcomes.approve.next = [{ when: { bogus: [1] }, next: 'manager' }, { next: 'approved' }];
    const r = parseDefinition(bad);
    expect(r.issues.length).toBeGreaterThan(0);
    expect(r.issues[0]!.path).toMatch(/^steps\.review\.outcomes\.approve\.next/);
  });
  it('reports unknown step references', () => {
    const bad = structuredClone(invoice);
    (bad.steps.manager as { outcomes: Record<string, { next: string }> }).outcomes.approve!.next = 'ghost';
    expect(parseDefinition(bad).issues).toEqual([{ path: 'steps.manager.outcomes.approve.next', message: 'Unknown step "ghost"' }]);
  });
  it('rejects an unknown start, an end start, unreachable steps and missing ends', () => {
    expect(parseDefinition({ ...invoice, start: 'ghost' }).issues[0]!.path).toBe('start');
    expect(parseDefinition({ ...invoice, start: 'approved' }).issues[0]!.path).toBe('start');
    const extra = structuredClone(invoice);
    extra.steps.lonely = { type: 'end', result: 'approved' };
    expect(parseDefinition(extra).issues).toEqual([{ path: 'steps.lonely', message: 'Step is unreachable from the start step' }]);
    const loop: unknown = {
      key: 'loop',
      name: 'Loop',
      start: 'a',
      steps: { a: { type: 'task', title: 'A', assignee: { type: 'user', id: U }, outcomes: { again: { next: 'b' } } }, b: { type: 'task', title: 'B', assignee: { type: 'user', id: U }, outcomes: { again: { next: 'a' } } } },
    };
    expect(parseDefinition(loop).issues.some((i) => i.message === 'No end step is reachable')).toBe(true);
  });
  it('requires a default (last, unconditional) transition', () => {
    const bad = clone(invoice);
    bad.steps.review!.outcomes.approve.next = [{ when: { '>': [1, 0] }, next: 'manager' }];
    expect(parseDefinition(bad).issues[0]!.message).toMatch(/default/);
  });
  it('rejects duplicate parallel task keys and unknown fields', () => {
    const d = parallel('all');
    (d.steps.sign as { tasks: { key: string }[] }).tasks[1]!.key = 'a';
    expect(parseDefinition(d).issues[0]!.message).toMatch(/Duplicate/);
    expect(parseDefinition({ ...invoice, extra: 1 }).def).toBeNull();
  });
});

describe('helpers', () => {
  it('parses durations', () => {
    expect(durationMs('P2D')).toBe(2 * 86_400_000);
    expect(durationMs('PT4H')).toBe(4 * 3_600_000);
    expect(durationMs('P1DT12H30M')).toBe(36.5 * 3_600_000);
    expect(() => durationMs('x')).toThrow(WorkflowError);
  });
  it('renders titles case and underscore insensitively', () => {
    expect(renderTitle('Review {invoiceNo} / {missing}!', { invoice_no: 'INV-9' })).toBe('Review INV-9 / !');
    expect(renderTitle('{invoice_no}', data(1))).toBe('INV-1');
  });
  it('matches triggers', () => {
    const d = { ...invoice, trigger: { templateKey: 'invoice', condition: { '>': [{ var: 'amount' }, 100] } } };
    expect(triggerMatches(d, 'invoice', data(500))).toBe(true);
    expect(triggerMatches(d, 'invoice', data(5))).toBe(false);
    expect(triggerMatches(d, 'contract', data(500))).toBe(false);
    expect(triggerMatches({ ...invoice, trigger: undefined }, 'invoice', data(500))).toBe(false);
  });
  it('lists outcomes', () => {
    expect(taskOutcomes(invoice, 'review').map((o) => [o.key, o.commentRequired])).toEqual([['approve', false], ['reject', true]]);
    expect(taskOutcomes(parallel('any'), 'sign').map((o) => o.key)).toEqual(['approve', 'reject']);
    expect(taskOutcomes(invoice, 'approved')).toEqual([]);
  });
});

describe('step: task steps', () => {
  it('start creates the first task with a resolved title and SLA', () => {
    const r = start(invoice);
    expect(r.state).toMatchObject({ status: 'running', stepKey: 'review', trail: ['review'] });
    expect(r.effects).toEqual([{ type: 'createTask', taskKey: 'review', stepKey: 'review', title: 'Review invoice INV-1', assignee: { type: 'group', id: G }, dueIn: 'P2D' }]);
  });
  it('does not start twice', () => {
    expect(code(() => step(invoice, start(invoice).state, { type: 'start', data: {} }))).toBe('ALREADY_STARTED');
  });
  it('amount over the threshold routes to the manager, then approves', () => {
    const s1 = start(invoice, data(4800)).state;
    const r2 = complete(invoice, s1, 'review', 'approve', 'ok', data(4800));
    expect(r2.state.stepKey).toBe('manager');
    expect(r2.effects).toHaveLength(1);
    expect(r2.effects[0]).toMatchObject({ type: 'createTask', taskKey: 'manager', title: 'Manager approval INV-1', assignee: { type: 'user', id: U } });
    const r3 = complete(invoice, r2.state, 'manager', 'approve', undefined, data(4800));
    expect(r3.state).toMatchObject({ status: 'completed', result: 'approved', stepKey: null });
    expect(r3.effects).toEqual([{ type: 'completeInstance', result: 'approved', lifecycle: 'active' }]);
    expect(r3.state.trail).toEqual(['review', 'manager', 'approved']);
  });
  it('amount at or under the threshold skips the manager', () => {
    const r = complete(invoice, start(invoice, data(1000)).state, 'review', 'approve', undefined, data(1000));
    expect(r.state).toMatchObject({ status: 'completed', result: 'approved' });
  });
  it('a rejection needs a comment and ends rejected (document back to filed)', () => {
    const s = start(invoice).state;
    expect(code(() => complete(invoice, s, 'review', 'reject'))).toBe('COMMENT_REQUIRED');
    expect(code(() => complete(invoice, s, 'review', 'reject', '   '))).toBe('COMMENT_REQUIRED');
    const r = complete(invoice, s, 'review', 'reject', 'wrong total');
    expect(r.state).toMatchObject({ status: 'completed', result: 'rejected' });
    expect(r.effects).toEqual([{ type: 'completeInstance', result: 'rejected', lifecycle: 'filed' }]);
  });
  it('refuses unknown outcomes, unknown tasks, closed tasks and finished instances', () => {
    const s = start(invoice).state;
    expect(code(() => complete(invoice, s, 'review', 'maybe'))).toBe('OUTCOME_NOT_ALLOWED');
    expect(code(() => complete(invoice, s, 'ghost', 'approve'))).toBe('UNKNOWN_TASK');
    const done = complete(invoice, s, 'review', 'reject', 'no').state;
    expect(code(() => complete(invoice, done, 'review', 'approve'))).toBe('INSTANCE_NOT_RUNNING');
    const mid = complete(invoice, start(invoice, data(5000)).state, 'review', 'approve', undefined, data(5000)).state;
    const closed: InstanceState = { ...mid, tasks: { ...mid.tasks, manager: { status: 'completed', outcome: 'approve' } } };
    expect(code(() => complete(invoice, closed, 'manager', 'approve'))).toBe('TASK_NOT_OPEN');
  });
  it('does not mutate its input and is deterministic', () => {
    const s = start(invoice).state;
    const copy = structuredClone(s);
    const a = complete(invoice, s, 'review', 'approve');
    expect(s).toEqual(copy);
    expect(complete(invoice, s, 'review', 'approve')).toEqual(a);
  });
  it('cancel cancels open tasks and returns the document to filed', () => {
    const r = step(invoice, start(invoice).state, { type: 'cancel' });
    expect(r.effects).toEqual([{ type: 'cancelTask', taskKey: 'review' }, { type: 'completeInstance', result: 'cancelled', lifecycle: 'filed' }]);
    expect(r.state).toMatchObject({ status: 'completed', result: null, tasks: { review: { status: 'cancelled' } } });
    expect(code(() => step(invoice, r.state, { type: 'cancel' }))).toBe('INSTANCE_NOT_RUNNING');
  });
  it('a loop back (reject goes to the first step) re-creates the task', () => {
    const loop = clone(invoice);
    loop.steps.manager!.outcomes.reject.next = 'review';
    const def = loop as unknown as WorkflowDefinition;
    const s2 = complete(def, start(def, data(5000)).state, 'review', 'approve', undefined, data(5000)).state;
    const r = complete(def, s2, 'manager', 'reject', 'redo', data(5000));
    expect(r.state).toMatchObject({ stepKey: 'review', trail: ['review', 'manager', 'review'], tasks: { review: { status: 'open' } } });
    expect(r.effects[0]).toMatchObject({ type: 'createTask', taskKey: 'review' });
  });
  it('an unmatched condition or a bad expression assignee is an error', () => {
    const noMatch = clone(invoice);
    noMatch.steps.review!.outcomes.approve.next = [{ when: { '>': [{ var: 'amount' }, 99999] }, next: 'manager' }, { when: { '<': [{ var: 'amount' }, 0] }, next: 'approved' }];
    expect(code(() => complete(noMatch as unknown as WorkflowDefinition, start(invoice).state, 'review', 'approve'))).toBe('NO_TRANSITION');
    const expr = structuredClone(invoice);
    (expr.steps.manager as { assignee: unknown }).assignee = { type: 'expression', expr: { var: 'owner' } };
    const d5 = logicData({ amount: 5000, invoice_no: 'INV-1', owner: U });
    const s = complete(expr, start(expr, d5).state, 'review', 'approve', undefined, d5);
    expect(s.state.stepKey).toBe('manager');
  });
  it('expression assignees resolve from metadata', () => {
    const expr = structuredClone(invoice);
    (expr.steps.review as { assignee: unknown }).assignee = { type: 'expression', expr: { var: 'owner' } };
    const ok = step(expr, INITIAL_STATE, { type: 'start', data: logicData({ owner: U.toUpperCase() }) });
    expect(ok.effects[0]).toMatchObject({ assignee: { type: 'user', id: U } });
    expect(code(() => step(expr, INITIAL_STATE, { type: 'start', data: logicData({ owner: 'alice' }) }))).toBe('ASSIGNEE_UNRESOLVED');
  });
});

describe('step: parallel steps', () => {
  it('all-of waits for every approval', () => {
    const def = parallel('all');
    const s0 = start(def, logicData({ n: 7 }));
    expect(s0.effects.map((e) => e.type === 'createTask' && [e.taskKey, e.title, e.assignee.type])).toEqual([
      ['sign.a', 'A 7', 'user'],
      ['sign.b', 'B', 'role'],
      ['sign.c', 'C', 'group'],
    ]);
    const s1 = complete(def, s0.state, 'sign.a', 'approve');
    expect(s1.effects).toEqual([]);
    expect(s1.state.status).toBe('running');
    const s2 = complete(def, s1.state, 'sign.b', 'approve');
    expect(s2.effects).toEqual([]);
    const s3 = complete(def, s2.state, 'sign.c', 'approve');
    expect(s3.state).toMatchObject({ status: 'completed', result: 'approved' });
    expect(s3.effects).toEqual([{ type: 'completeInstance', result: 'approved', lifecycle: 'active' }]);
  });
  it('all-of: the first rejection cancels the siblings and rejects', () => {
    const def = parallel('all');
    const s1 = complete(def, start(def).state, 'sign.a', 'approve').state;
    expect(code(() => complete(def, s1, 'sign.b', 'reject'))).toBe('COMMENT_REQUIRED');
    const r = complete(def, s1, 'sign.b', 'reject', 'no');
    expect(r.effects).toEqual([{ type: 'cancelTask', taskKey: 'sign.c' }, { type: 'completeInstance', result: 'rejected', lifecycle: 'filed' }]);
    expect(code(() => complete(def, r.state, 'sign.c', 'approve'))).toBe('INSTANCE_NOT_RUNNING');
  });
  it('any-of: the first approval cancels the siblings', () => {
    const def = parallel('any');
    const r = complete(def, start(def).state, 'sign.b', 'approve');
    expect(r.effects).toEqual([
      { type: 'cancelTask', taskKey: 'sign.a' },
      { type: 'cancelTask', taskKey: 'sign.c' },
      { type: 'completeInstance', result: 'approved', lifecycle: 'active' },
    ]);
  });
  it('any-of: a rejection alone does not end the step, all rejections do', () => {
    const def = parallel('any');
    const a = complete(def, start(def).state, 'sign.a', 'reject', 'x');
    expect(a.state.status).toBe('running');
    expect(a.effects).toEqual([]);
    const b = complete(def, a.state, 'sign.b', 'reject', 'x');
    expect(b.state.status).toBe('running');
    const c = complete(def, b.state, 'sign.c', 'reject', 'x');
    expect(c.state).toMatchObject({ status: 'completed', result: 'rejected' });
  });
  it('a parallel step can lead to another step', () => {
    const def = parallel('all');
    (def.steps.sign as { approve: unknown }).approve = 'after';
    def.steps.after = { type: 'task', title: 'After', assignee: { type: 'user', id: U }, outcomes: { done: { next: 'done' } } };
    expect(parseDefinition(def).issues).toEqual([]);
    let s = start(def).state;
    for (const k of ['sign.a', 'sign.b']) s = complete(def, s, k, 'approve').state;
    const r = complete(def, s, 'sign.c', 'approve');
    expect(r.state.stepKey).toBe('after');
    expect(r.effects).toEqual([expect.objectContaining({ type: 'createTask', taskKey: 'after' })]);
  });
});
