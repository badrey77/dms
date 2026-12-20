import { Injectable } from '@nestjs/common';
import {
  decodeCursor,
  encodeCursor,
  newId,
  type CreateWorkflowDefRequest,
  type ListWorkflowDefsQuery,
  type WorkflowDef,
  type WorkflowDefSummary,
  type WorkflowDefValidation,
  type WorkflowIssue,
} from '@dms/contracts';
import { sql, type Tx } from '@dms/db';
import { definitionAssignees, parseDefinition, type WorkflowDefinition } from '@dms/domain/workflow';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import { RequestContext } from '../context/request-context.js';
import { AuthorizationService } from '../iam/authorization.service.js';
import { UsersService } from '../iam/users.service.js';
import { TenantDb } from '../platform/database.js';
import { AppError } from '../platform/errors.js';
import { checkIfMatch } from '../repository/documents.service.js';

export const WORKFLOW_ADMIN_PERMISSION = 'admin.workflows';

const COLUMNS = ['id', 'key', 'version', 'name', 'description', 'definition', 'trigger_template_key', 'enabled', 'created_by', 'created_at', 'row_version'] as const;
interface Row {
  id: string;
  key: string;
  version: number;
  name: string;
  description: string | null;
  definition: unknown;
  trigger_template_key: string | null;
  enabled: boolean;
  created_by: string | null;
  created_at: Date;
  row_version: number;
}

const ListCursor = z.object({ k: z.string(), v: z.number().int() });

function summary(r: Row): WorkflowDefSummary {
  const def = r.definition as { trigger?: unknown; steps?: Record<string, unknown> };
  return {
    id: r.id,
    key: r.key,
    version: r.version,
    name: r.name,
    description: r.description,
    enabled: r.enabled,
    triggerTemplateKey: r.trigger_template_key,
    autoStart: def.trigger !== undefined,
    stepCount: Object.keys(def.steps ?? {}).length,
    createdAt: r.created_at.toISOString(),
    rowVersion: r.row_version,
  };
}

export interface DefResult<T> {
  item: T;
  etag: number;
}

/**
 * Workflow definitions (T12.02). Each POST of a key stores a new immutable version; `enabled` is the only mutable bit and at most
 * one version per key is enabled (new instances use it; running instances keep their version). Invalid definitions are
 * `400 VALIDATION_FAILED` with `errors[]` ({path, message}); unknown users, groups, roles and templates are reported the same way.
 */
@Injectable()
export class WorkflowDefsService {
  constructor(
    private readonly db: TenantDb,
    private readonly ctx: RequestContext,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
    private readonly users: UsersService,
  ) {}

  /** Any signed-in user lists enabled definitions (the start dialog); admins also see disabled versions and the full definition. */
  async list(q: ListWorkflowDefsQuery): Promise<{ items: WorkflowDefSummary[]; nextCursor: string | null }> {
    const principal = this.ctx.requirePrincipal();
    const admin = this.authz.hasPermission(principal, WORKFLOW_ADMIN_PERMISSION);
    const cursor = q.cursor ? decodeCursor(q.cursor, ListCursor) : null;
    return this.db.read(async (trx) => {
      let sel = trx.selectFrom('workflow_def').select(COLUMNS);
      if (!admin) sel = sel.where('enabled', '=', true);
      else if (q.enabled !== undefined) sel = sel.where('enabled', '=', q.enabled);
      if (q.key) sel = sel.where('key', '=', q.key);
      if (q.versions === 'latest') {
        // The latest version a viewer can see: admins the newest, others the newest enabled one.
        sel = sel.where(admin ? sql<boolean>`version = (select max(v.version) from workflow_def v where v.key = workflow_def.key)` : sql<boolean>`version = (select max(v.version) from workflow_def v where v.key = workflow_def.key and v.enabled)`);
      }
      if (cursor) sel = sel.where(sql<boolean>`(key, version) > (${cursor.k}, ${cursor.v})`);
      const rows = (await sel.orderBy('key').orderBy('version').limit(q.limit + 1).execute()) as Row[];
      const page = rows.slice(0, q.limit);
      const last = page[page.length - 1];
      return { items: page.map(summary), nextCursor: rows.length > q.limit && last ? encodeCursor({ k: last.key, v: last.version }) : null };
    });
  }

  async get(id: string): Promise<DefResult<WorkflowDef>> {
    await this.authz.requirePermission(WORKFLOW_ADMIN_PERMISSION, { type: 'workflow_def', id });
    return this.db.read((trx) => this.load(trx, id));
  }

  async validate(definition: unknown): Promise<WorkflowDefValidation> {
    await this.authz.requirePermission(WORKFLOW_ADMIN_PERMISSION, { type: 'workflow_def' });
    return this.db.read(async (trx) => {
      const issues = await this.check(trx, definition);
      return { valid: issues.issues.length === 0, errors: issues.issues };
    });
  }

  async create(input: CreateWorkflowDefRequest): Promise<DefResult<WorkflowDef>> {
    const me = (await this.authz.requirePermission(WORKFLOW_ADMIN_PERMISSION, { type: 'workflow_def' })).userId;
    return this.db.tx(async (trx) => {
      const checked = await this.check(trx, input.definition);
      if (!checked.def) throw new AppError('VALIDATION_FAILED', 'The workflow definition is invalid', { errors: checked.issues });
      const def = checked.def;
      await sql`select pg_advisory_xact_lock(hashtext(${'workflow_def:' + def.key}))`.execute(trx);
      const max = await trx.selectFrom('workflow_def').select(sql<number>`coalesce(max(version), 0)::int`.as('n')).where('key', '=', def.key).executeTakeFirstOrThrow();
      const id = newId();
      if (input.enabled) await trx.updateTable('workflow_def').set({ enabled: false, row_version: sql<number>`row_version + 1` }).where('key', '=', def.key).where('enabled', '=', true).execute();
      await trx
        .insertInto('workflow_def')
        .values({
          tenant_id: sql<string>`app_current_tenant()`,
          id,
          key: def.key,
          version: max.n + 1,
          name: def.name,
          description: def.description ?? null,
          definition: JSON.stringify(def),
          trigger_template_key: def.trigger?.templateKey ?? null,
          enabled: input.enabled,
          created_by: me,
        })
        .execute();
      await this.audit.record(trx, { action: 'workflow_def.created', resourceType: 'workflow_def', resourceId: id, details: { key: def.key, version: max.n + 1, enabled: input.enabled } });
      return this.load(trx, id);
    });
  }

  async setEnabled(id: string, enabled: boolean, ifMatch: string | undefined): Promise<DefResult<WorkflowDef>> {
    await this.authz.requirePermission(WORKFLOW_ADMIN_PERMISSION, { type: 'workflow_def', id });
    return this.db.tx(async (trx) => {
      const row = (await trx.selectFrom('workflow_def').select(COLUMNS).where('id', '=', id).forUpdate().executeTakeFirst()) as Row | undefined;
      if (!row) throw new AppError('NOT_FOUND', 'Workflow definition not found');
      if (ifMatch !== undefined) checkIfMatch(ifMatch, row.row_version, 'workflow definition');
      if (row.enabled !== enabled) {
        if (enabled) await trx.updateTable('workflow_def').set({ enabled: false, row_version: sql<number>`row_version + 1` }).where('key', '=', row.key).where('enabled', '=', true).execute();
        await trx.updateTable('workflow_def').set({ enabled, row_version: sql<number>`row_version + 1` }).where('id', '=', id).execute();
        await this.audit.record(trx, { action: enabled ? 'workflow_def.enabled' : 'workflow_def.disabled', resourceType: 'workflow_def', resourceId: id, details: { key: row.key, version: row.version } });
      }
      return this.load(trx, id);
    });
  }

  /** Enabled definition of a key (by key) for a manual start. */
  async enabledByKey(trx: Tx, key: string): Promise<{ id: string; key: string; version: number; name: string; definition: unknown }> {
    const r = await trx.selectFrom('workflow_def').select(['id', 'key', 'version', 'name', 'definition', 'enabled']).where('key', '=', key).orderBy('enabled', 'desc').orderBy('version', 'desc').limit(1).executeTakeFirst();
    if (!r) throw new AppError('VALIDATION_FAILED', `Unknown workflow definition "${key}"`, { errors: [{ path: 'definitionKey', message: `Unknown workflow definition "${key}"` }] });
    if (!r.enabled) throw new AppError('WORKFLOW_DEFINITION_DISABLED', `The workflow definition "${key}" is disabled`);
    return r;
  }

  // ---- internals ----

  private async load(trx: Tx, id: string): Promise<DefResult<WorkflowDef>> {
    const r = (await trx.selectFrom('workflow_def').select(COLUMNS).where('id', '=', id).executeTakeFirst()) as Row | undefined;
    if (!r) throw new AppError('NOT_FOUND', 'Workflow definition not found');
    const names = await this.users.summaries(trx, [r.created_by]);
    const running = await trx.selectFrom('workflow_instance').select((eb) => eb.fn.countAll<string>().as('n')).where('def_id', '=', id).where('status', '=', 'running').executeTakeFirstOrThrow();
    const by = r.created_by ? names.get(r.created_by) : undefined;
    return {
      etag: r.row_version,
      item: { ...summary(r), definition: r.definition as Record<string, unknown>, createdBy: by ? { id: by.id, displayName: by.displayName } : null, runningInstances: Number(running.n) },
    };
  }

  /** Schema and graph checks, then references: assignees, template key. */
  private async check(trx: Tx, input: unknown): Promise<{ def: WorkflowDefinition | null; issues: WorkflowIssue[] }> {
    const r = parseDefinition(input);
    if (!r.def) return { def: null, issues: r.issues };
    const issues: WorkflowIssue[] = [];
    for (const { path, assignee } of definitionAssignees(r.def)) {
      const table = assignee.type === 'user' ? 'user' : assignee.type === 'group' ? 'group' : 'role';
      const row = await trx.selectFrom(table).select('id').where('id', '=', assignee.id).executeTakeFirst();
      if (!row) issues.push({ path: `${path}.id`, message: `Unknown ${assignee.type} ${assignee.id}` });
    }
    const tk = r.def.trigger?.templateKey;
    if (tk) {
      const t = await trx.selectFrom('template').select('id').where('key', '=', tk).executeTakeFirst();
      if (!t) issues.push({ path: 'trigger.templateKey', message: `Unknown template "${tk}"` });
    }
    return issues.length ? { def: null, issues } : { def: r.def, issues: [] };
  }
}
