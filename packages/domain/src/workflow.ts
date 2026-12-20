/**
 * Workflow engine core (T12.01, D-24): the definition schema, a JSONLogic subset and the pure transition function
 * `step(def, state, event)` returning the new state plus effects as data. No I/O: the runtime (core) applies the
 * effects (create/cancel tasks, move the document lifecycle) in the same database transaction.
 *
 * A definition is a graph of steps. A `task` step has one human task and named outcomes (approve, reject, ...),
 * each leading to a next step, either fixed or chosen by the first JSONLogic condition that holds over the document
 * metadata. A `parallel` step opens several tasks at once: `all` waits for every approval (the first rejection ends
 * it), `any` ends on the first approval (all rejections end it). An `end` step finishes the instance with a result
 * that maps to the document lifecycle: approved -> `active`, rejected -> `filed`.
 */
import { z } from 'zod';

// ---- JSONLogic (subset) ----

export type JsonLogic = unknown;

const LOGIC_OPS = new Set([
  'var', '==', '===', '!=', '!==', '>', '>=', '<', '<=', '!', '!!', 'and', 'or', 'if', '?:', 'in', '+', '-', '*', '/', '%', 'min', 'max', 'cat', 'missing',
]);

function isPlain(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export interface WorkflowIssue {
  path: string;
  message: string;
}

/** Structural check of a JSONLogic expression: known operators only. `path` prefixes the issue paths. */
export function logicIssues(logic: unknown, path: string, out: WorkflowIssue[] = [], depth = 0): WorkflowIssue[] {
  if (depth > 12) {
    out.push({ path, message: 'Condition is nested too deeply' });
    return out;
  }
  if (Array.isArray(logic)) {
    logic.forEach((v, i) => logicIssues(v, `${path}[${i}]`, out, depth + 1));
    return out;
  }
  if (!isPlain(logic)) return out;
  const keys = Object.keys(logic);
  if (keys.length !== 1) {
    out.push({ path, message: 'A condition object has exactly one operator' });
    return out;
  }
  const op = keys[0]!;
  if (!LOGIC_OPS.has(op)) {
    out.push({ path, message: `Unknown operator "${op}"` });
    return out;
  }
  logicIssues(logic[op], `${path}.${op}`, out, depth + 1);
  return out;
}

function truthy(v: unknown): boolean {
  if (Array.isArray(v)) return v.length > 0;
  return !!v;
}

function num(v: unknown): number {
  if (typeof v === 'number') return v;
  if (typeof v === 'string' && v.trim() !== '') return Number(v);
  if (typeof v === 'boolean') return v ? 1 : 0;
  return Number.NaN;
}

function looseEq(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || a === undefined || b === null || b === undefined) return (a ?? null) === (b ?? null);
  if (typeof a === 'object' || typeof b === 'object') return false;
  if (typeof a === 'string' && typeof b === 'string') return false;
  return num(a) === num(b);
}

function cmp(a: unknown, b: unknown): number {
  if (typeof a === 'string' && typeof b === 'string' && Number.isNaN(num(a)) ) return a < b ? -1 : a > b ? 1 : 0;
  const x = num(a);
  const y = num(b);
  return x < y ? -1 : x > y ? 1 : x === y ? 0 : Number.NaN;
}

function getVar(data: unknown, path: unknown): unknown {
  if (path === '' || path === null || path === undefined) return data;
  const parts = String(path).split('.');
  let cur: unknown = data;
  for (const p of parts) {
    if (cur === null || cur === undefined) return undefined;
    if (Array.isArray(cur)) cur = cur[Number(p)];
    else if (isPlain(cur)) cur = cur[p];
    else return undefined;
  }
  return cur;
}

/** Evaluate a JSONLogic expression over `data`. Unknown operators throw; missing variables are `undefined`/null. */
export function evalLogic(logic: JsonLogic, data: unknown): unknown {
  if (Array.isArray(logic)) return logic.map((l) => evalLogic(l, data));
  if (!isPlain(logic)) return logic;
  const keys = Object.keys(logic);
  if (keys.length !== 1) throw new WorkflowError('INVALID_DEFINITION', 'A condition object has exactly one operator');
  const op = keys[0]!;
  const raw = logic[op];
  const args = (Array.isArray(raw) ? raw : [raw]) as unknown[];
  switch (op) {
    case 'var': {
      const v = getVar(data, evalLogic(args[0], data));
      return v === undefined && args.length > 1 ? evalLogic(args[1], data) : v;
    }
    case 'if':
    case '?:': {
      for (let i = 0; i < args.length - 1; i += 2) if (truthy(evalLogic(args[i], data))) return evalLogic(args[i + 1], data);
      return args.length % 2 === 1 ? evalLogic(args[args.length - 1], data) : null;
    }
    case 'and': {
      let last: unknown = true;
      for (const a of args) {
        last = evalLogic(a, data);
        if (!truthy(last)) return last;
      }
      return last;
    }
    case 'or': {
      let last: unknown = false;
      for (const a of args) {
        last = evalLogic(a, data);
        if (truthy(last)) return last;
      }
      return last;
    }
    default:
      break;
  }
  const v = args.map((a) => evalLogic(a, data));
  switch (op) {
    case '==': return looseEq(v[0], v[1]);
    case '===': return v[0] === v[1];
    case '!=': return !looseEq(v[0], v[1]);
    case '!==': return v[0] !== v[1];
    case '>': return cmp(v[0], v[1]) > 0;
    case '>=': return cmp(v[0], v[1]) >= 0;
    case '<': return v.length === 3 ? cmp(v[0], v[1]) < 0 && cmp(v[1], v[2]) < 0 : cmp(v[0], v[1]) < 0;
    case '<=': return v.length === 3 ? cmp(v[0], v[1]) <= 0 && cmp(v[1], v[2]) <= 0 : cmp(v[0], v[1]) <= 0;
    case '!': return !truthy(v[0]);
    case '!!': return truthy(v[0]);
    case 'in': return typeof v[1] === 'string' ? v[1].includes(String(v[0])) : Array.isArray(v[1]) ? v[1].some((x) => looseEq(x, v[0])) : false;
    case '+': return v.reduce<number>((s, x) => s + num(x), 0);
    case '*': return v.reduce<number>((s, x) => s * num(x), 1);
    case '-': return v.length === 1 ? -num(v[0]) : num(v[0]) - num(v[1]);
    case '/': return num(v[0]) / num(v[1]);
    case '%': return num(v[0]) % num(v[1]);
    case 'min': return Math.min(...v.map(num));
    case 'max': return Math.max(...v.map(num));
    case 'cat': return v.map((x) => (x === null || x === undefined ? '' : String(x))).join('');
    case 'missing': return (Array.isArray(v[0]) ? v[0] : v).filter((k) => getVar(data, k) === undefined || getVar(data, k) === null || getVar(data, k) === '');
    default:
      throw new WorkflowError('INVALID_DEFINITION', `Unknown operator "${op}"`);
  }
}

// ---- errors ----

export type WorkflowErrorCode =
  | 'INVALID_DEFINITION'
  | 'INSTANCE_NOT_RUNNING'
  | 'UNKNOWN_TASK'
  | 'TASK_NOT_OPEN'
  | 'OUTCOME_NOT_ALLOWED'
  | 'COMMENT_REQUIRED'
  | 'NO_TRANSITION'
  | 'ASSIGNEE_UNRESOLVED'
  | 'ALREADY_STARTED'
  | 'NOT_AWAITING';

export class WorkflowError extends Error {
  override name = 'WorkflowError';
  constructor(
    readonly code: WorkflowErrorCode,
    message: string,
  ) {
    super(message);
  }
}

// ---- definition schema ----

export const STEP_KEY_RE = /^[a-z][a-z0-9_]{0,39}$/;
export const OUTCOME_KEY_RE = /^[a-z][a-z0-9_]{0,31}$/;
export const DEF_KEY_RE = /^[a-z][a-z0-9-]{0,62}$/;
/** ISO 8601 duration with days and time parts (`P2D`, `PT4H`, `P1DT12H`). */
export const DURATION_RE = /^P(?:(\d{1,4})D)?(?:T(?:(\d{1,4})H)?(?:(\d{1,4})M)?)?$/;

const StepKey = z.string().regex(STEP_KEY_RE, 'Use lowercase letters, digits and underscores, starting with a letter');
const Logic = z.unknown().superRefine((v, ctx) => {
  for (const i of logicIssues(v, '')) ctx.addIssue({ code: 'custom', message: i.message, path: i.path ? i.path.replace(/^\./, '').split(/[.[\]]+/).filter(Boolean) : [] });
});
const Duration = z.string().regex(DURATION_RE, 'ISO 8601 duration such as P2D or PT4H').refine((s) => s !== 'P' && !s.endsWith('T'), 'Empty duration');

export const WorkflowAssignee = z.discriminatedUnion('type', [
  z.object({ type: z.literal('user'), id: z.uuid() }),
  z.object({ type: z.literal('group'), id: z.uuid() }),
  z.object({ type: z.literal('role'), id: z.uuid() }),
  /** A JSONLogic expression over the document metadata that yields a user id. */
  z.object({ type: z.literal('expression'), expr: Logic }),
]);
export type WorkflowAssignee = z.infer<typeof WorkflowAssignee>;

/** Where a step leads: one step, or the first matching `{when, next}` (an entry without `when` is the default). */
export const WorkflowNext = z.union([StepKey, z.array(z.object({ when: Logic.optional(), next: StepKey }).strict()).min(1).max(20)]);
export type WorkflowNext = z.infer<typeof WorkflowNext>;

const Title = z.string().min(1).max(200);

/** Escalation target: a concrete user, group or role. */
export const EscalationTarget = z.object({ type: z.enum(['user', 'group', 'role']), id: z.uuid() }).strict();
export type EscalationTarget = z.infer<typeof EscalationTarget>;

/**
 * SLA escalation (T13.01): `after` the task is overdue (default: as soon as it is), `remind` re-notifies the assignee,
 * `reassign` hands the task over to `to`, `escalate` adds `to` as a second assignee (the original one keeps it).
 */
export const EscalationSchema = z
  .object({ after: Duration.optional(), action: z.enum(['remind', 'reassign', 'escalate']), to: EscalationTarget.optional() })
  .strict()
  .refine((e) => e.action === 'remind' || e.to !== undefined, { message: 'reassign and escalate need a target (to)', path: ['to'] });
export type Escalation = z.infer<typeof EscalationSchema>;

const SlaFields = {
  /** Remind the assignee this long before the task is due. */
  remindBefore: Duration.optional(),
  escalation: EscalationSchema.optional(),
};

export const TaskStepSchema = z
  .object({
    type: z.literal('task'),
    /** Label of the step (the title of its task when `title` is omitted). Placeholders: `{field_key}`. */
    name: z.string().min(1).max(120).optional(),
    title: Title,
    assignee: WorkflowAssignee,
    /** SLA: the task is due this long after it is created. */
    dueIn: Duration.optional(),
    ...SlaFields,
    outcomes: z
      .record(z.string().regex(OUTCOME_KEY_RE), z.object({ label: z.string().min(1).max(80).optional(), next: WorkflowNext, commentRequired: z.boolean().optional() }).strict())
      .refine((o) => Object.keys(o).length >= 1 && Object.keys(o).length <= 8, 'A task has 1 to 8 outcomes'),
  })
  .strict();

export const ParallelStepSchema = z
  .object({
    type: z.literal('parallel'),
    name: z.string().min(1).max(120).optional(),
    mode: z.enum(['any', 'all']),
    tasks: z
      .array(z.object({ key: StepKey, title: Title, assignee: WorkflowAssignee, dueIn: Duration.optional(), ...SlaFields }).strict())
      .min(2)
      .max(10),
    /** Where to go when the step is approved / rejected (see the module comment for any / all). */
    approve: WorkflowNext,
    reject: WorkflowNext,
    rejectCommentRequired: z.boolean().optional(),
  })
  .strict();

/** A step handled by an external system (T13.04): the instance waits (`awaiting_external`) until a reply arrives. */
export const ExternalStepSchema = z
  .object({
    type: z.literal('external'),
    name: z.string().min(1).max(120).optional(),
    /** Connector key, carried on `workflow.connector_requested` (e.g. `esign`, `erp`). */
    connector: z.string().regex(/^[a-z][a-z0-9_.-]{0,62}$/),
    /** Free JSON sent with the request. */
    request: z.record(z.string(), z.unknown()).optional(),
    /** Where to go on an `ok` reply; `onError` on an `error` reply (without it an error reply is refused). */
    next: WorkflowNext,
    onError: WorkflowNext.optional(),
  })
  .strict();

export const EndStepSchema = z.object({ type: z.literal('end'), name: z.string().min(1).max(120).optional(), result: z.enum(['approved', 'rejected']) }).strict();

export const WorkflowStepSchema = z.discriminatedUnion('type', [TaskStepSchema, ParallelStepSchema, ExternalStepSchema, EndStepSchema]);
export type WorkflowStep = z.infer<typeof WorkflowStepSchema>;

export const WorkflowDefinitionSchema = z
  .object({
    key: z.string().regex(DEF_KEY_RE, 'Lowercase letters, digits and dashes'),
    name: z.string().min(1).max(200),
    description: z.string().max(2000).optional(),
    /** Auto-start on `document.filed`: the document's template (key) and an optional condition over its metadata. */
    trigger: z.object({ templateKey: z.string().regex(/^[a-z][a-z0-9_]{0,62}$/).optional(), condition: Logic.optional() }).strict().optional(),
    start: StepKey,
    steps: z.record(StepKey, WorkflowStepSchema).refine((s) => Object.keys(s).length >= 2 && Object.keys(s).length <= 60, 'A workflow has 2 to 60 steps'),
  })
  .strict();
export type WorkflowDefinition = z.infer<typeof WorkflowDefinitionSchema>;

function nextTargets(n: WorkflowNext): string[] {
  return typeof n === 'string' ? [n] : n.map((x) => x.next);
}

export function stepTargets(s: WorkflowStep): string[] {
  if (s.type === 'task') return Object.values(s.outcomes).flatMap((o) => nextTargets(o.next));
  if (s.type === 'parallel') return [...nextTargets(s.approve), ...nextTargets(s.reject)];
  if (s.type === 'external') return [...nextTargets(s.next), ...(s.onError ? nextTargets(s.onError) : [])];
  return [];
}

/** Every user, group and role id a definition names (for the "unknown reference" check). */
export function definitionAssignees(def: WorkflowDefinition): { path: string; assignee: Exclude<WorkflowAssignee, { type: 'expression' }> }[] {
  const out: { path: string; assignee: Exclude<WorkflowAssignee, { type: 'expression' }> }[] = [];
  for (const [k, s] of Object.entries(def.steps)) {
    if (s.type === 'task' && s.assignee.type !== 'expression') out.push({ path: `steps.${k}.assignee`, assignee: s.assignee });
    if (s.type === 'task' && s.escalation?.to) out.push({ path: `steps.${k}.escalation.to`, assignee: s.escalation.to });
    if (s.type === 'parallel') {
      s.tasks.forEach((t, i) => t.assignee.type !== 'expression' && out.push({ path: `steps.${k}.tasks.${i}.assignee`, assignee: t.assignee }));
      s.tasks.forEach((t, i) => t.escalation?.to && out.push({ path: `steps.${k}.tasks.${i}.escalation.to`, assignee: t.escalation.to }));
    }
  }
  return out;
}

/** Semantic checks beyond the schema: references, reachability, an end state, the fixed outcomes of parallel steps. */
export function validateDefinition(def: WorkflowDefinition): WorkflowIssue[] {
  const issues: WorkflowIssue[] = [];
  const steps = def.steps;
  if (!steps[def.start]) issues.push({ path: 'start', message: `Unknown step "${def.start}"` });
  else if (steps[def.start]!.type === 'end') issues.push({ path: 'start', message: 'The first step must be a task or a parallel step' });
  for (const [k, s] of Object.entries(steps)) {
    const check = (n: WorkflowNext, path: string) => {
      if (typeof n === 'string') {
        if (!steps[n]) issues.push({ path, message: `Unknown step "${n}"` });
      } else {
        n.forEach((e, i) => {
          if (!steps[e.next]) issues.push({ path: `${path}[${i}].next`, message: `Unknown step "${e.next}"` });
        });
        if (n.some((e, i) => e.when === undefined && i < n.length - 1)) issues.push({ path, message: 'Only the last transition may have no condition' });
        if (n[n.length - 1]!.when !== undefined) issues.push({ path, message: 'The last transition must have no condition (the default)' });
      }
    };
    if (s.type === 'task') for (const [o, v] of Object.entries(s.outcomes)) check(v.next, `steps.${k}.outcomes.${o}.next`);
    if (s.type === 'external') {
      check(s.next, `steps.${k}.next`);
      if (s.onError) check(s.onError, `steps.${k}.onError`);
    }
    if (s.type === 'task' || s.type === 'parallel') {
      const slaOf = (t: { dueIn?: string | undefined; remindBefore?: string | undefined; escalation?: unknown }, path: string) => {
        if (!t.dueIn && (t.remindBefore || t.escalation)) issues.push({ path, message: 'remindBefore and escalation need dueIn' });
        if (t.dueIn && t.remindBefore && durationMs(t.remindBefore) >= durationMs(t.dueIn)) issues.push({ path: `${path}.remindBefore`, message: 'remindBefore must be shorter than dueIn' });
      };
      if (s.type === 'task') slaOf(s, `steps.${k}`);
      else s.tasks.forEach((t, i) => slaOf(t, `steps.${k}.tasks.${i}`));
    }
    if (s.type === 'parallel') {
      check(s.approve, `steps.${k}.approve`);
      check(s.reject, `steps.${k}.reject`);
      const seen = new Set<string>();
      s.tasks.forEach((t, i) => {
        if (seen.has(t.key)) issues.push({ path: `steps.${k}.tasks.${i}.key`, message: `Duplicate task key "${t.key}"` });
        seen.add(t.key);
      });
    }
  }
  if (issues.length) return issues;
  const reach = new Set<string>();
  const queue = [def.start];
  while (queue.length) {
    const k = queue.pop()!;
    if (reach.has(k)) continue;
    reach.add(k);
    queue.push(...stepTargets(steps[k]!));
  }
  for (const k of Object.keys(steps)) if (!reach.has(k)) issues.push({ path: `steps.${k}`, message: 'Step is unreachable from the start step' });
  if (![...reach].some((k) => steps[k]!.type === 'end')) issues.push({ path: 'steps', message: 'No end step is reachable' });
  // Every reachable step must be able to reach an end (no dead loops).
  const toEnd = new Set<string>(Object.keys(steps).filter((k) => steps[k]!.type === 'end'));
  for (let changed = true; changed; ) {
    changed = false;
    for (const [k, s] of Object.entries(steps)) if (!toEnd.has(k) && stepTargets(s).some((t) => toEnd.has(t))) {
        toEnd.add(k);
        changed = true;
      }
  }
  for (const k of reach) if (!toEnd.has(k)) issues.push({ path: `steps.${k}`, message: 'No end step can be reached from this step' });
  return issues;
}

/** Parse + semantic check. `issues` is empty when `def` is set. */
export function parseDefinition(input: unknown): { def: WorkflowDefinition; issues: [] } | { def: null; issues: WorkflowIssue[] } {
  const r = WorkflowDefinitionSchema.safeParse(input);
  if (!r.success) return { def: null, issues: r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) };
  const issues = validateDefinition(r.data);
  return issues.length ? { def: null, issues } : { def: r.data, issues: [] };
}

// ---- helpers ----

/** Milliseconds of an ISO duration (a day is 24 hours). */
export function durationMs(d: string): number {
  const m = DURATION_RE.exec(d);
  if (!m) throw new WorkflowError('INVALID_DEFINITION', `Bad duration "${d}"`);
  return ((Number(m[1] ?? 0) * 24 + Number(m[2] ?? 0)) * 60 + Number(m[3] ?? 0)) * 60_000;
}

const norm = (k: string) => k.replaceAll('_', '').toLowerCase();

/** `Review invoice {invoiceNo}`: placeholders read the metadata by field key, ignoring case and underscores; unknown ones are blank. */
export function renderTitle(template: string, data: Record<string, unknown>): string {
  const fields = isPlain(data.fields) ? data.fields : data;
  const byNorm = new Map(Object.keys(fields).map((k) => [norm(k), k]));
  return template
    .replace(/\{([A-Za-z][A-Za-z0-9_.]{0,62})\}/g, (_m, name: string) => {
      const direct = getVar(data, name);
      const v = direct !== undefined ? direct : fields[byNorm.get(norm(name)) ?? ''];
      return v === null || v === undefined || typeof v === 'object' ? '' : String(v);
    })
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

/** Does the definition auto-start for this document? (`data` as for conditions.) */
export function triggerMatches(def: WorkflowDefinition, templateKey: string | null, data: unknown): boolean {
  const t = def.trigger;
  if (!t) return false;
  if (t.templateKey && t.templateKey !== templateKey) return false;
  if (t.condition === undefined) return true;
  return truthy(evalLogic(t.condition, data));
}

/** The data JSONLogic sees: metadata values by field key at the top level and under `fields`, plus `doc`. */
export function logicData(fields: Record<string, unknown>, doc: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...fields, fields, doc };
}

// ---- state machine ----

export type TaskStatus = 'open' | 'completed' | 'cancelled';
export interface InstanceState {
  status: 'running' | 'completed';
  result: 'approved' | 'rejected' | null;
  /** The step being worked; null when completed. */
  stepKey: string | null;
  /** Tasks of the current step by task key. */
  tasks: Record<string, { status: TaskStatus; outcome?: string }>;
  /** Steps entered, in order (a rejection loop repeats keys). */
  trail: string[];
  /** Set while an `external` step waits for its reply. */
  awaiting?: { connector: string };
}

export type WorkflowEvent =
  | { type: 'start'; data: unknown }
  | { type: 'complete'; taskKey: string; outcome: string; comment?: string | null; data: unknown }
  | { type: 'externalReply'; result: 'ok' | 'error'; data: unknown }
  | { type: 'cancel' };

export type ResolvedAssignee = { type: 'user' | 'group' | 'role'; id: string };

export type WorkflowEffect =
  | {
      type: 'createTask';
      taskKey: string;
      stepKey: string;
      title: string;
      assignee: ResolvedAssignee;
      dueIn: string | null;
      remindBefore?: string;
      escalation?: Escalation;
    }
  | { type: 'callConnector'; stepKey: string; connector: string; request: Record<string, unknown> }
  | { type: 'cancelTask'; taskKey: string }
  | { type: 'completeInstance'; result: 'approved' | 'rejected' | 'cancelled'; lifecycle: 'active' | 'filed' };

export interface StepResult {
  state: InstanceState;
  effects: WorkflowEffect[];
}

export const INITIAL_STATE: InstanceState = { status: 'running', result: null, stepKey: null, tasks: {}, trail: [] };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function resolveAssignee(a: WorkflowAssignee, data: unknown): ResolvedAssignee {
  if (a.type !== 'expression') return { type: a.type, id: a.id };
  const v = evalLogic(a.expr, data);
  if (typeof v !== 'string' || !UUID_RE.test(v)) throw new WorkflowError('ASSIGNEE_UNRESOLVED', 'The assignee expression did not yield a user id');
  return { type: 'user', id: v.toLowerCase() };
}

function pick(n: WorkflowNext, data: unknown): string {
  if (typeof n === 'string') return n;
  for (const e of n) if (e.when === undefined || truthy(evalLogic(e.when, data))) return e.next;
  throw new WorkflowError('NO_TRANSITION', 'No transition condition matched');
}

function enter(def: WorkflowDefinition, key: string, state: InstanceState, data: unknown, effects: WorkflowEffect[]): InstanceState {
  const s = def.steps[key];
  if (!s) throw new WorkflowError('INVALID_DEFINITION', `Unknown step "${key}"`);
  const trail = [...state.trail, key];
  const d = isPlain(data) ? data : {};
  if (s.type === 'end') {
    effects.push({ type: 'completeInstance', result: s.result, lifecycle: s.result === 'approved' ? 'active' : 'filed' });
    return { status: 'completed', result: s.result, stepKey: null, tasks: {}, trail };
  }
  if (s.type === 'external') {
    effects.push({ type: 'callConnector', stepKey: key, connector: s.connector, request: s.request ?? {} });
    return { status: 'running', result: null, stepKey: key, tasks: {}, trail, awaiting: { connector: s.connector } };
  }
  const tasks: InstanceState['tasks'] = {};
  if (s.type === 'task') {
    tasks[key] = { status: 'open' };
    effects.push({ type: 'createTask', taskKey: key, stepKey: key, title: renderTitle(s.title, d), assignee: resolveAssignee(s.assignee, data), dueIn: s.dueIn ?? null, ...(s.remindBefore ? { remindBefore: s.remindBefore } : {}), ...(s.escalation ? { escalation: s.escalation } : {}) });
  } else {
    for (const t of s.tasks) {
      const taskKey = `${key}.${t.key}`;
      tasks[taskKey] = { status: 'open' };
      effects.push({ type: 'createTask', taskKey, stepKey: key, title: renderTitle(t.title, d), assignee: resolveAssignee(t.assignee, data), dueIn: t.dueIn ?? null, ...(t.remindBefore ? { remindBefore: t.remindBefore } : {}), ...(t.escalation ? { escalation: t.escalation } : {}) });
    }
  }
  return { status: 'running', result: null, stepKey: key, tasks, trail };
}

/** Outcomes a task accepts: its step's outcomes, or approve/reject in a parallel step. */
export function taskOutcomes(def: WorkflowDefinition, stepKey: string): { key: string; label: string; commentRequired: boolean }[] {
  const s = def.steps[stepKey];
  if (!s || s.type === 'end' || s.type === 'external') return [];
  if (s.type === 'parallel') {
    return [
      { key: 'approve', label: 'Approve', commentRequired: false },
      { key: 'reject', label: 'Reject', commentRequired: s.rejectCommentRequired ?? false },
    ];
  }
  return Object.entries(s.outcomes).map(([key, o]) => ({ key, label: o.label ?? key.charAt(0).toUpperCase() + key.slice(1).replaceAll('_', ' '), commentRequired: o.commentRequired ?? false }));
}

/**
 * The pure transition function. Never mutates its input. `start` enters the first step; `complete` records an
 * outcome of one open task and may advance the instance (cancelling sibling tasks of a parallel step); `cancel`
 * cancels every open task and ends the instance as `cancelled` (the document goes back to `filed`).
 */
export function step(def: WorkflowDefinition, state: InstanceState, event: WorkflowEvent): StepResult {
  const effects: WorkflowEffect[] = [];
  if (event.type === 'start') {
    if (state.trail.length > 0 || state.status !== 'running') throw new WorkflowError('ALREADY_STARTED', 'The instance already started');
    return { state: enter(def, def.start, state, event.data, effects), effects };
  }
  if (state.status !== 'running' || state.stepKey === null) throw new WorkflowError('INSTANCE_NOT_RUNNING', 'The instance is not running');
  if (event.type === 'externalReply') {
    const ext = def.steps[state.stepKey]!;
    if (!state.awaiting || ext.type !== 'external') throw new WorkflowError('NOT_AWAITING', 'The workflow is not waiting for an external reply');
    const route = event.result === 'ok' ? ext.next : ext.onError;
    if (!route) throw new WorkflowError('NO_TRANSITION', 'The step has no onError route');
    const { awaiting: _a, ...rest } = state;
    void _a;
    return { state: enter(def, pick(route, event.data), rest, event.data, effects), effects };
  }
  if (event.type === 'cancel') {
    for (const [k, t] of Object.entries(state.tasks)) if (t.status === 'open') effects.push({ type: 'cancelTask', taskKey: k });
    effects.push({ type: 'completeInstance', result: 'cancelled', lifecycle: 'filed' });
    const tasks = Object.fromEntries(Object.entries(state.tasks).map(([k, t]) => [k, t.status === 'open' ? { status: 'cancelled' as const } : t]));
    const { awaiting: _w, ...open } = state;
    void _w;
    return { state: { ...open, status: 'completed', result: null, stepKey: null, tasks }, effects };
  }
  const task = state.tasks[event.taskKey];
  if (!task) throw new WorkflowError('UNKNOWN_TASK', `Unknown task "${event.taskKey}"`);
  if (task.status !== 'open') throw new WorkflowError('TASK_NOT_OPEN', 'The task is already closed');
  const s = def.steps[state.stepKey]!;
  const allowed = taskOutcomes(def, state.stepKey).find((o) => o.key === event.outcome);
  if (!allowed) throw new WorkflowError('OUTCOME_NOT_ALLOWED', `Outcome "${event.outcome}" is not allowed for this task`);
  if (allowed.commentRequired && !(event.comment ?? '').trim()) throw new WorkflowError('COMMENT_REQUIRED', 'A comment is required for this outcome');
  const tasks: InstanceState['tasks'] = { ...state.tasks, [event.taskKey]: { status: 'completed', outcome: event.outcome } };
  const base: InstanceState = { ...state, tasks };
  if (s.type === 'task') {
    const target = pick((s.outcomes[event.outcome] as { next: WorkflowNext }).next, event.data);
    return { state: enter(def, target, base, event.data, effects), effects };
  }
  if (s.type !== 'parallel') throw new WorkflowError('INVALID_DEFINITION', 'Not a task step');
  const all = Object.values(tasks);
  let decision: 'approve' | 'reject' | null = null;
  if (s.mode === 'all') {
    if (event.outcome === 'reject') decision = 'reject';
    else if (all.every((t) => t.status === 'completed' && t.outcome === 'approve')) decision = 'approve';
  } else if (event.outcome === 'approve') decision = 'approve';
  else if (all.every((t) => t.status === 'completed' && t.outcome === 'reject')) decision = 'reject';
  if (!decision) return { state: base, effects };
  for (const [k, t] of Object.entries(tasks)) {
    if (t.status === 'open') {
      effects.push({ type: 'cancelTask', taskKey: k });
      tasks[k] = { status: 'cancelled' };
    }
  }
  const target = pick(decision === 'approve' ? s.approve : s.reject, event.data);
  return { state: enter(def, target, { ...base, tasks }, event.data, effects), effects };
}
