import { Module } from '@nestjs/common';
import { PgSearchProvider } from '@dms/search';
import { AuditModule } from '../audit/audit.module.js';
import { IamModule } from '../iam/iam.module.js';
import { RepositoryModule } from '../repository/repository.module.js';
import { SavedSearchesService } from './saved-searches.service.js';
import { SearchIndexer } from './search-indexer.js';
import { SearchService } from './search.service.js';
import { SEARCH_PROVIDER } from './tokens.js';

/**
 * Search context (Phase 5): query compilation and the SearchProvider port (PgSearchProvider), the projection
 * indexer (worker), saved searches. Needs PipeModule's global providers (content, blob store, job queue).
 */
@Module({
  imports: [IamModule, AuditModule, RepositoryModule],
  providers: [{ provide: SEARCH_PROVIDER, useValue: new PgSearchProvider() }, SearchService, SavedSearchesService, SearchIndexer],
  exports: [SEARCH_PROVIDER, SearchService, SavedSearchesService, SearchIndexer],
})
export class SearchModule {}
