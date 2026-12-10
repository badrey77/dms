import { Module } from '@nestjs/common';
import { AuditService } from './audit.service.js';

/** Audit context (T1.03): synchronous insert-only audit rows. The sealer arrives in Phase 2. */
@Module({
  providers: [AuditService],
  exports: [AuditService],
})
export class AuditModule {}
