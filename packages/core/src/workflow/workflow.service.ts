import { Injectable } from '@nestjs/common';
import type { Principal } from '@dms/auth';
import type { CancelWorkflowRequest, ExternalReplyRequest, StartWorkflowRequest, WorkflowInstance } from '@dms/contracts';
import { sql, type Tx } from '@dms/db';
import { Rights } from '@dms/domain/rights';
import type { InstanceState } from '@dms/domain/workflow';
import { RequestContext } from '../context/request-context.js';
import { AuthorizationService } from '../iam/authorization.service.js';
import { UsersService } from '../iam/users.service.js';
import { TenantDb } from '../platform/database.js';
import { AppError } from '../platform/errors.js';
import { DocumentAccessService } from '../repository/document-access.service.js';
import { WORKFLOW_ADMIN_PERMISSION, WorkflowDefsService } from './workflow-defs.service.js';
import { WorkflowEngine } from './workflow-engine.service.js';
import { TASK_FIELDS, WorkflowViews, taskQuery, type TaskFullRow } from './workflow-views.js';

export interface InstanceResult<T> {
  item: T;
  etag: number;
}

/** Workflow instances on documents (T12.03): list with history, manual start (`START_WORKFLOW`), cancel. */
@Injectable()
export class WorkflowService {
  constructor(
    private readonly db: TenantDb,
    private readonly ctx: RequestContext,
    private readonly authz: AuthorizationService,
    private readonly access: DocumentAccessService,
    private readonly defs: WorkflowDefsService,
    private readonly engine: WorkflowEngine,
    private readonly views: WorkflowViews,
    private readonly users: UsersService,
  ) {}

  /** READ on the document: its workflow runs, newest first, each with tasks and history. */
  async listForDocument(documentId: string): Promise<{ items: WorkflowInstance[] }> {
    const me = this.ctx.requirePrincipal();
    return this.db.read(async (trx) => {
      const a = await this.access.loadIn(trx, documentId, 'readMeta');
      const rows = await trx.selectFrom('workflow_instance').select('id').where('document_id', '=', documentId).orderBy('run_no', 'desc').limit(50).execute();
      return { items: await this.dtos(trx, rows.map((r) => r.id), me, a.mask) };
    });
  }

  async start(documentId: string, input: StartWorkflowRequest): Promise<InstanceResult<WorkflowInstance>> {
    const me = this.ctx.requirePrincipal();
    return this.db.tx(async (trx) => {
      const a = await this.access.loadIn(trx, documentId, 'startWorkflow', { forUpdate: true });
      const def = await this.defs.enabledByKey(trx, input.definitionKey);
      const id = await this.engine.start(trx, def, documentId, { type: 'user', id: me.userId }, 'manual');
      const [item] = await this.dtos(trx, [id], me, a.mask);
      return { item: item!, etag: item!.rowVersion };
    });
  }

  async cancel(instanceId: string, input: CancelWorkflowRequest): Promise<InstanceResult<WorkflowInstance>> {
    const me = this.ctx.requirePrincipal();
    return this.db.tx(async (trx) => {
      const inst = await this.engine.loadInstance(trx, instanceId);
      if (!inst) throw new AppError('NOT_FOUND', 'Workflow not found');
      let mask: number;
      if (this.authz.hasPermission(me, WORKFLOW_ADMIN_PERMISSION)) {
        // eslint-disable-next-line no-restricted-syntax -- read-only: the document ACL id, for the cancel right of workflow admins (T12.03)
        const d = await trx.selectFrom('document').select('acl_id').where('id', '=', inst.document_id).executeTakeFirst();
        mask = d ? await this.authz.maskForAcl(trx, d.acl_id, this.authz.principalSetOf(me)) : 0;
      } else {
        mask = (await this.access.loadIn(trx, inst.document_id, 'startWorkflow')).mask;
      }
      await this.engine.cancel(trx, instanceId, { type: 'user', id: me.userId }, input.reason?.trim() || null);
      const [item] = await this.dtos(trx, [instanceId], me, mask);
      return { item: item!, etag: item!.rowVersion };
    });
  }

  /**
   * Reply of an external system (T13.04): `admin.workflows` or START_WORKFLOW on the document (an integration runs as a user with
   * that right). 409 `WORKFLOW_NOT_AWAITING` when the instance is not waiting or `requestId` is stale.
   */
  async externalReply(instanceId: string, input: ExternalReplyRequest): Promise<InstanceResult<WorkflowInstance>> {
    const me = this.ctx.requirePrincipal();
    return this.db.tx(async (trx) => {
      const inst = await this.engine.loadInstance(trx, instanceId);
      if (!inst) throw new AppError('NOT_FOUND', 'Workflow not found');
      let mask: number;
      if (this.authz.hasPermission(me, WORKFLOW_ADMIN_PERMISSION)) {
        // eslint-disable-next-line no-restricted-syntax -- read-only: the document ACL id, for workflow admins (T13.04)
        const d = await trx.selectFrom('document').select('acl_id').where('id', '=', inst.document_id).executeTakeFirst();
        mask = d ? await this.authz.maskForAcl(trx, d.acl_id, this.authz.principalSetOf(me)) : 0;
      } else {
        mask = (await this.access.loadIn(trx, inst.document_id, 'startWorkflow')).mask;
      }
      await this.engine.externalReply(trx, instanceId, input, { type: 'user', id: me.userId });
      const [item] = await this.dtos(trx, [instanceId], me, mask);
      return { item: item!, etag: item!.rowVersion };
    });
  }

  private async dtos(trx: Tx, ids: readonly string[], me: Principal, mask: number): Promise<WorkflowInstance[]> {
    if (!ids.length) return [];
    const insts = await trx
      .selectFrom('workflow_instance')
      .select(['id', 'def_id', 'def_key', 'def_version', 'def_name', 'document_id', 'run_no', 'status', 'result', 'state', 'start_mode', 'started_by', 'started_at', 'ended_at', 'row_version', 'external'])
      .where(sql<boolean>`id = any(${sql.val([...ids])}::uuid[])`)
      .execute();
    const defs = await this.views.definitions(trx, insts.map((i) => i.def_id));
    const defOf = new Map(insts.map((i) => [i.id, i.def_id]));
    const taskRows = (await taskQuery(trx)
      .select(TASK_FIELDS)
      .where(sql<boolean>`t.instance_id = any(${sql.val([...ids])}::uuid[])`)
      .orderBy('t.created_at')
      .orderBy('t.id')
      .execute()) as TaskFullRow[];
    const tasks = await this.views.tasks(trx, taskRows, me, defs);
    const history = await this.views.history(trx, ids, defs, defOf);
    const users = await this.users.summaries(trx, insts.map((i) => i.started_by));
    const byId = new Map(insts.map((i) => [i.id, i]));
    const admin = this.authz.hasPermission(me, WORKFLOW_ADMIN_PERMISSION);
    return ids.flatMap((id) => {
      const i = byId.get(id);
      if (!i) return [];
      const state = i.state as unknown as InstanceState;
      const def = defs.get(i.def_id);
      const cur = state.stepKey ? { key: state.stepKey, name: def?.steps[state.stepKey]?.name ?? state.stepKey } : null;
      return [
        {
          id: i.id,
          documentId: i.document_id,
          defKey: i.def_key,
          defVersion: i.def_version,
          defName: i.def_name,
          runNo: i.run_no,
          status: i.status as WorkflowInstance['status'],
          result: i.result as WorkflowInstance['result'],
          startMode: i.start_mode as WorkflowInstance['startMode'],
          startedBy: i.started_by ? { id: i.started_by, displayName: users.get(i.started_by)?.displayName ?? null } : null,
          startedAt: i.started_at.toISOString(),
          endedAt: i.ended_at ? i.ended_at.toISOString() : null,
          currentStep: cur,
          tasks: tasks.filter((t) => t.instanceId === i.id),
          history: history.get(i.id) ?? [],
          canCancel: (i.status === 'running' || i.status === 'awaiting_external') && (admin || (mask & Rights.START_WORKFLOW) !== 0),
          awaiting: i.status === 'awaiting_external' && i.external ? { connector: (i.external as { connector: string }).connector, requestId: (i.external as { requestId: string }).requestId, requestedAt: (i.external as { requestedAt: string }).requestedAt } : null,
          rowVersion: i.row_version,
        },
      ];
    });
  }
}
