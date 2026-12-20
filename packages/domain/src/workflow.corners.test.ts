import { describe, expect, it } from 'vitest';
import { INITIAL_STATE, WorkflowError, definitionAssignees, durationMs, evalLogic, logicIssues, parseDefinition, renderTitle, step, triggerMatches, type WorkflowDefinition } from './workflow.js';

const G = '11111111-1111-4111-8111-111111111111';
const U = '22222222-2222-4222-8222-222222222222';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const base = (): any => ({
  key: 'k',
  name: 'K',
  start: 'a',
  steps: {
    a: { type: 'task', title: 'A', assignee: { type: 'user', id: U }, outcomes: { ok: { next: 'done' } } },
    done: { type: 'end', result: 'approved' },
  },
});

describe('workflow corners', () => {
  it('checks logic structure', () => {
    const issues = logicIssues({ and: [{ nope: 1 }, { a: 1, b: 2 }] }, 'x');
    expect(issues.length).toBe(2);
    let deep: unknown = 1;
    for (let i = 0; i < 15; i += 1) deep = { '!': [deep] };
    expect(logicIssues(deep, 'd')[0]!.message).toContain('deeply');
    expect(logicIssues(5, 'p')).toEqual([]);
  });

  it('evaluates remaining shapes', () => {
    const data = { a: null, arr: [{ x: 1 }], s: 'abc', t: true, f: false };
    expect(evalLogic({ var: '' }, data)).toBe(data);
    expect(evalLogic({ var: null }, data)).toBe(data);
    expect(evalLogic({ var: 'arr.0.x' }, data)).toBe(1);
    expect(evalLogic({ var: 's.length' }, data)).toBeUndefined();
    expect(evalLogic({ var: 'a.b' }, data)).toBeUndefined();
    expect(evalLogic({ if: [false, 1, false, 2] }, data)).toBeNull();
    expect(evalLogic({ if: [false, 1, 3] }, data)).toBe(3);
    expect(evalLogic({ and: [1, 0, 2] }, data)).toBe(0);
    expect(evalLogic({ and: [1, 2] }, data)).toBe(2);
    expect(evalLogic({ or: [0, 0] }, data)).toBe(0);
    expect(evalLogic({ or: [0, 5] }, data)).toBe(5);
    expect(evalLogic({ '==': [null, { var: 'nope' }] }, data)).toBe(true);
    expect(evalLogic({ '==': [null, 0] }, data)).toBe(false);
    expect(evalLogic({ '==': [[1], [1]] }, data)).toBe(false);
    expect(evalLogic({ '==': ['a', 'b'] }, data)).toBe(false);
    expect(evalLogic({ '==': [true, 1] }, data)).toBe(true);
    expect(evalLogic({ '<': ['abc', 'abd'] }, data)).toBe(true);
    expect(evalLogic({ '>': ['b', 'a'] }, data)).toBe(true);
    expect(evalLogic({ '<': ['a', 'a'] }, data)).toBe(false);
    expect(evalLogic({ '>': [[], 1] }, data)).toBe(false);
    expect(evalLogic({ '<=': [1, 1, 2] }, data)).toBe(true);
    expect(evalLogic({ in: [1, 5] }, data)).toBe(false);
    expect(evalLogic({ '-': [5, 2] }, data)).toBe(3);
    expect(evalLogic({ '+': [{ var: 't' }, '2'] }, data)).toBe(3);
    expect(evalLogic({ missing: ['zz'] }, data)).toEqual(['zz']);
    expect(evalLogic({ missing: [['s']] }, data)).toEqual([]);
    expect(evalLogic({ '!!': ['x'] }, data)).toBe(true);
    expect(evalLogic(7, data)).toBe(7);
  });

  it('lists assignees and skips expressions', () => {
    const d = base();
    d.steps.b = { type: 'task', title: 'B', assignee: { type: 'expression', expr: { var: 'o' } }, outcomes: { ok: { next: 'done' } } };
    d.steps.p = {
      type: 'parallel',
      mode: 'all',
      tasks: [
        { key: 'x', title: 'X', assignee: { type: 'group', id: G } },
        { key: 'y', title: 'Y', assignee: { type: 'expression', expr: { var: 'o' } } },
      ],
      approve: 'done',
      reject: 'done',
    };
    expect(definitionAssignees(d as WorkflowDefinition).map((a) => a.path)).toEqual(['steps.a.assignee', 'steps.p.tasks.0.assignee']);
  });

  it('checks transition lists', () => {
    const d = base();
    d.steps.a.outcomes.ok.next = [{ next: 'done' }, { next: 'ghost' }];
    const m = parseDefinition(d).issues.map((i) => i.message);
    expect(m.some((x) => x.includes('ghost'))).toBe(true);
    expect(m.some((x) => x.includes('Only the last'))).toBe(true);
    const e = base();
    e.steps.a.outcomes.ok.next = [{ when: { '>': [1, 0] }, next: 'done' }];
    expect(parseDefinition(e).issues.map((i) => i.message).some((x) => x.includes('must have no condition'))).toBe(true);
    const f = base();
    f.trigger = { condition: [{ zzz: 1 }] };
    expect(parseDefinition(f).issues.length).toBeGreaterThan(0);
  });

  it('triggers, missing start step, cancel, duration', () => {
    const d = base();
    expect(triggerMatches({ ...d, trigger: { templateKey: 'invoice' } }, 'invoice', {})).toBe(true);
    expect(triggerMatches({ ...d, trigger: { condition: { '==': [1, 1] } } }, null, {})).toBe(true);
    expect(() => step({ ...d, start: 'ghost' }, INITIAL_STATE, { type: 'start', data: {} })).toThrow(WorkflowError);
    expect(() => step(d, INITIAL_STATE, { type: 'cancel' })).toThrow(WorkflowError);
    expect(typeof durationMs('P')).toBe('number');
    expect(renderTitle('{obj} {num}', { fields: { obj: { a: 1 }, num: 5 } })).toContain('5');
  });
});
