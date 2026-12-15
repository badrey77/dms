/** @dms/search: SearchProvider port + Postgres FTS. The contract suite is exported from `@dms/search/contract`. */
export * from './types.js';
export { PgSearchProvider, SEARCH_CONFIG, MAX_CONTENT_CHARS, MAX_PAGE_CHARS, FUZZY_THRESHOLD, predSql, snippetHtml, tsQuery } from './pg-search-provider.js';
