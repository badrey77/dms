import { describe, expect, it } from 'vitest';
import { INITIAL_STATE, WorkflowError, definitionAssignees, parseDefinition, step, taskOutcomes, type WorkflowDefinition } from './workflow.js';

const U = '22222222-2222-4222-8222-222222222222';
const G = '11111111-1111-4111-8111-111111111111';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const def = (over: Record<string, unknown> = {}): any => ({
  key: 'k',
  name: 'K',
  start: 'a',
  steps: {
    a: {
      type: 'task',
      title: 'A',
      assignee: { type: 'user', id: U },
      dueIn: 'P2D',
      remindBefore: 'PT4H',
      escalation: { after: 'PT1H', action: 'escalate', to: { type: 'group', id: G } },
      outcomes: { ok: { next: 'ext' } },
      ...over,
    },
    ext: { type: 'external', connector: 'esign', request: { template: 'nda' }, next: 'done', onError: 'failed' },
    done: { type: 'end', result: 'approved' },
    failed: { type: 'end', result: 'rejected' },
  },
});

const parsed = (d: unknown): WorkflowDefinition => {
  const r = parseDefinition(d);
  if (!r.def) throw new Error(JSON.stringify(r.issues));
  return r.def;
};

describe('SLA fields (T13.01)', () => {
  it('carries remindBefore and escalation on the createTask effect', () => {
    const r = step(parsed(def()), INITIAL_STATE, { type: 'start', data: {} });
    expect(r.effects[0]).toMatchObject({ type: 'createTask', dueIn: 'P2D', remindBefore: 'PT4H', escalation: { action: 'escalate', after: 'PT1H', to: { type: 'group', id: G } } });
  });

  it('validates the SLA fields', () => {
    expect(parseDefinition(def({ dueIn: undefined })).issues[0]!.message).toContain('need dueIn');
    expect(parseDefinition(def({ remindBefore: 'P3D' })).issues[0]!.message).toContain('shorter');
    expect(parseDefinition(def({ escalation: { action: 'reassign' } })).issues.length).toBeGreaterThan(0);
    expect(parseDefinition(def({ escalation: { action: 'remind' } })).def).not.toBeNull();
  });

  it('lists escalation targets with the assignees', () => {
    const paths = definitionAssignees(parsed(def())).map((a) => a.path);
    expect(paths).toEqual(['steps.a.assignee', 'steps.a.escalation.to']);
  });
});

describe('external step (T13.04)', () => {
  const d = parsed(def());
  const afterTask = () => {
    const s = step(d, INITIAL_STATE, { type: 'start', data: {} }).state;
    return step(d, s, { type: 'complete', taskKey: 'a', outcome: 'ok', data: {} });
  };

  it('waits for a reply and emits a callConnector effect', () => {
    const r = afterTask();
    expect(r.effects).toEqual([{ type: 'callConnector', stepKey: 'ext', connector: 'esign', request: { template: 'nda' } }]);
    expect(r.state.awaiting).toEqual({ connector: 'esign' });
    expect(taskOutcomes(d, 'ext')).toEqual([]);
  });

  it('continues on ok, takes onError on error, and refuses a reply nobody waits for', () => {
    const ok = step(d, afterTask().state, { type: 'externalReply', result: 'ok', data: {} });
    expect(ok.state).toMatchObject({ status: 'completed', result: 'approved' });
    expect(ok.state.awaiting).toBeUndefined();
    expect(step(d, afterTask().state, { type: 'externalReply', result: 'error', data: {} }).state.result).toBe('rejected');
    const first = step(d, INITIAL_STATE, { type: 'start', data: {} }).state;
    expect(() => step(d, first, { type: 'externalReply', result: 'ok', data: {} })).toThrow(WorkflowError);
  });

  it('refuses an error reply without onError and can be cancelled while waiting', () => {
    const raw = def();
    delete raw.steps.ext.onError;
    delete raw.steps.failed;
    const d2 = parsed(raw);
    const s = step(d2, step(d2, INITIAL_STATE, { type: 'start', data: {} }).state, { type: 'complete', taskKey: 'a', outcome: 'ok', data: {} }).state;
    expect(() => step(d2, s, { type: 'externalReply', result: 'error', data: {} })).toThrow(/onError/);
    const c = step(d2, s, { type: 'cancel' });
    expect(c.state.awaiting).toBeUndefined();
    expect(c.effects).toContainEqual({ type: 'completeInstance', result: 'cancelled', lifecycle: 'filed' });
  });
});
