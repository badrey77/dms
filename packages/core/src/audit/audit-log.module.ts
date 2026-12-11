import { Module } from '@nestjs/common';
import { IamModule } from '../iam/iam.module.js';
import { AuditLogService } from './audit-log.service.js';
import { AuditModule } from './audit.module.js';

/** Audit log reads (T2.07): needs IAM for the `audit.read` permission, hence separate from AuditModule. */
@Module({
  imports: [AuditModule, IamModule],
  providers: [AuditLogService],
  exports: [AuditLogService],
})
export class AuditLogModule {}
