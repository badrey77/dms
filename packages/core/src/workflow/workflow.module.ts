import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module.js';
import { IamModule } from '../iam/iam.module.js';
import { RepositoryModule } from '../repository/repository.module.js';
import { TenancyModule } from '../tenancy/tenancy.module.js';
import { ENV } from '../platform/tokens.js';
import { Clock, DevClock, SystemClock } from '../platform/clock.js';
import { DbNotifier, Notifier } from './notifier.js';
import { NotificationMailer, NotificationsService } from './notifications.service.js';
import { SlaService } from './sla.service.js';
import { WorkflowNotifier } from './workflow-notifier.js';
import { TasksService } from './tasks.service.js';
import { WorkflowDefsService } from './workflow-defs.service.js';
import { WorkflowEngine } from './workflow-engine.service.js';
import { WorkflowViews } from './workflow-views.js';
import { WorkflowService } from './workflow.service.js';

const PROVIDERS = [
  WorkflowEngine,
  WorkflowViews,
  WorkflowDefsService,
  WorkflowService,
  TasksService,
  SlaService,
  WorkflowNotifier,
  NotificationsService,
  NotificationMailer,
  DevClock,
  { provide: Notifier, useClass: DbNotifier },
  // The real time, or the shifted one with DEV_CLOCK=1 (T13.01).
  { provide: Clock, useFactory: (env: { DEV_CLOCK: boolean }, dev: DevClock) => (env.DEV_CLOCK ? dev : new SystemClock()), inject: [ENV, DevClock] },
];

/** Workflow approvals (Phase 12, D-24): definitions, the runtime that auto-starts on `document.filed`, instances and tasks. */
@Module({ imports: [IamModule, AuditModule, RepositoryModule, TenancyModule], providers: PROVIDERS, exports: PROVIDERS })
export class WorkflowModule {}
