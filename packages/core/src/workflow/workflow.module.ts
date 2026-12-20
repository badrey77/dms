import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module.js';
import { IamModule } from '../iam/iam.module.js';
import { RepositoryModule } from '../repository/repository.module.js';
import { TasksService } from './tasks.service.js';
import { WorkflowDefsService } from './workflow-defs.service.js';
import { WorkflowEngine } from './workflow-engine.service.js';
import { WorkflowViews } from './workflow-views.js';
import { WorkflowService } from './workflow.service.js';

const PROVIDERS = [WorkflowEngine, WorkflowViews, WorkflowDefsService, WorkflowService, TasksService];

/** Workflow approvals (Phase 12, D-24): definitions, the runtime that auto-starts on `document.filed`, instances and tasks. */
@Module({ imports: [IamModule, AuditModule, RepositoryModule], providers: PROVIDERS, exports: PROVIDERS })
export class WorkflowModule {}
