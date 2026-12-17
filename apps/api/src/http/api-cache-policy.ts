import type { NextFunction, Request, Response } from 'express';
import { API_V1 } from './routes.js';

/**
 * Binary GETs whose ETag is derived from the bytes (content hash): browser caching and 304s are safe there,
 * and their handlers set their own Cache-Control and answer If-None-Match themselves.
 */
const CACHEABLE = new RegExp(`^/${API_V1}/(documents/[^/]+/(pages|thumbnail|content|renditions)(/|$)|tenant/logo$)`);

/**
 * JSON resources carry `ETag: W/"<rowVersion>"` for optimistic locking (If-Match). That tag is not unique
 * across rows: after a reseed, a new root folder at version 1 has the same tag as the deleted one, so a
 * browser revalidating its cached `GET /folders/root` got 304 and kept the old id ("Folder not found").
 * JSON is cached by the client's query layer, not the HTTP cache: default it to no-store and ignore
 * conditional headers so Express never answers 304 from a version-only tag.
 */
export function apiCachePolicy(req: Request, res: Response, next: NextFunction): void {
  if ((req.method === 'GET' || req.method === 'HEAD') && req.path.startsWith(`/${API_V1}/`) && !CACHEABLE.test(req.path)) {
    delete req.headers['if-none-match'];
    delete req.headers['if-modified-since'];
    res.setHeader('Cache-Control', 'no-store');
  }
  next();
}
