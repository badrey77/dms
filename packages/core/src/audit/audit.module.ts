import { Module } from '@nestjs/common';
import { AuditSealService } from './audit-seal.service.js';
import { AuditService } from './audit.service.js';

/** Audit context (T1.03): synchronous insert-only audit rows; the hash-chain sealer (T2.07). */
@Module({
  providers: [AuditService, AuditSealService],
  exports: [AuditService, AuditSealService],
})
export class AuditModule {}
