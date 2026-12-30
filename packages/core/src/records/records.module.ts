import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module.js';
import { IamModule } from '../iam/iam.module.js';
import { RepositoryModule } from '../repository/repository.module.js';
import { SearchModule } from '../search/search.module.js';
import { WorkflowModule } from '../workflow/workflow.module.js';
import { DispositionService } from './disposition.service.js';
import { HoldsService } from './holds.service.js';
import { PurgeService } from './purge.service.js';
import { RecordsService } from './records.service.js';
import { RetentionService } from './retention.service.js';

const PROVIDERS = [RetentionService, HoldsService, RecordsService, DispositionService, PurgeService];

/** Records management (Phase 14, D-25): retention schedules and clock, declared records, legal holds. */
@Module({ imports: [IamModule, AuditModule, RepositoryModule, SearchModule, WorkflowModule], providers: PROVIDERS, exports: PROVIDERS })
export class RecordsModule {}
