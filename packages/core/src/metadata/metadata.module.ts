import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module.js';
import { IamModule } from '../iam/iam.module.js';
import { RepositoryModule } from '../repository/repository.module.js';
import { MetadataService } from './metadata.service.js';
import { TagsService } from './tags.service.js';
import { TemplatesService } from './templates.service.js';

/** Metadata context (Phase 4): templates and fields, typed values, tags. Links live in the Repository context. */
@Module({
  imports: [IamModule, AuditModule, RepositoryModule],
  providers: [TemplatesService, MetadataService, TagsService],
  exports: [TemplatesService, MetadataService, TagsService],
})
export class MetadataModule {}
