import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module.js';
import { IamModule } from '../iam/iam.module.js';
import { RecordsModule } from '../records/records.module.js';
import { RepositoryModule } from '../repository/repository.module.js';
import { TenancyModule } from '../tenancy/tenancy.module.js';
import { AnnotationsService } from './annotations.service.js';
import { OperationsService } from './operations.service.js';
import { StampsService } from './stamps.service.js';

const PROVIDERS = [AnnotationsService, StampsService, OperationsService];

/** Annotations, stamps and bulk operations (Phase 6). */
@Module({ imports: [IamModule, AuditModule, RepositoryModule, TenancyModule, RecordsModule], providers: PROVIDERS, exports: PROVIDERS })
export class AnnotationsModule {}
