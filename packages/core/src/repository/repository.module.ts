import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module.js';
import { IamModule } from '../iam/iam.module.js';
import { CORE_INGEST_PORT } from './core-ingest.port.js';
import { CoreIngestService } from './core-ingest.service.js';
import { DocumentAccessService } from './document-access.service.js';
import { DocumentsService } from './documents.service.js';
import { FolderAccess } from './folder-access.js';
import { FoldersService } from './folders.service.js';
import { DocumentLifecycleService } from './lifecycle.service.js';
import { ResourceAclService } from './resource-acl.service.js';

/** Repository context: folders, documents, versions, locks, lifecycle, and the CoreIngestPort binding. */
@Module({
  imports: [IamModule, AuditModule],
  providers: [
    FolderAccess,
    FoldersService,
    DocumentAccessService,
    DocumentsService,
    DocumentLifecycleService,
    CoreIngestService,
    ResourceAclService,
    { provide: CORE_INGEST_PORT, useExisting: CoreIngestService },
  ],
  exports: [FolderAccess, FoldersService, DocumentAccessService, DocumentsService, DocumentLifecycleService, ResourceAclService, CORE_INGEST_PORT],
})
export class RepositoryModule {}
