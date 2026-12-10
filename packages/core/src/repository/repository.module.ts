import { Module } from '@nestjs/common';
import { CORE_INGEST_PORT, NotImplementedCoreIngestPort } from './core-ingest.port.js';
import { FoldersService } from './folders.service.js';

/** Repository context, Phase 0 slice: folder reads + the CoreIngestPort binding. */
@Module({
  providers: [FoldersService, { provide: CORE_INGEST_PORT, useClass: NotImplementedCoreIngestPort }],
  exports: [FoldersService, CORE_INGEST_PORT],
})
export class RepositoryModule {}
