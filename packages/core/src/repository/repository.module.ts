import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module.js';
import { IamModule } from '../iam/iam.module.js';
import { CORE_INGEST_PORT } from './core-ingest.port.js';
import { CoreIngestService } from './core-ingest.service.js';
import { DocumentAccessService } from './document-access.service.js';
import { DocumentsService } from './documents.service.js';
import { FolderAccess } from './folder-access.js';
import { FoldersService } from './folders.service.js';
import { DocumentFiledHooks } from './filed-hooks.js';
import { DocumentLifecycleService } from './lifecycle.service.js';
import { RecentDocumentsService } from './recent-documents.service.js';
import { DocumentLinksService } from './links.service.js';
import { ResourceAclService } from './resource-acl.service.js';
import { VERSION_CONTENT_PORT } from './version-content.port.js';
import { VersionContentCopier } from '../content/version-content-copier.js';

/** Repository context: folders, documents, versions, locks, lifecycle, and the CoreIngestPort binding. */
@Module({
  imports: [IamModule, AuditModule],
  providers: [
    FolderAccess,
    FoldersService,
    DocumentAccessService,
    DocumentsService,
    DocumentLifecycleService,
    DocumentFiledHooks,
    CoreIngestService,
    ResourceAclService,
    RecentDocumentsService,
    DocumentLinksService,
    { provide: CORE_INGEST_PORT, useExisting: CoreIngestService },
    // Restore as new (T3.01) copies PIPE's page/rendition rows through this port; the copier needs nothing but the tx.
    { provide: VERSION_CONTENT_PORT, useClass: VersionContentCopier },
  ],
  exports: [
    FolderAccess,
    FoldersService,
    DocumentAccessService,
    DocumentsService,
    DocumentLifecycleService,
    DocumentFiledHooks,
    ResourceAclService,
    RecentDocumentsService,
    DocumentLinksService,
    CORE_INGEST_PORT,
    VERSION_CONTENT_PORT,
  ],
})
export class RepositoryModule {}
