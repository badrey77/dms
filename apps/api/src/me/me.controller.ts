import { Body, Controller, Get, Headers, Patch, Query, Req, Res } from '@nestjs/common';
import { ApiHeader, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { ZodResponse, createZodDto } from 'nestjs-zod';
import { MeSchema, PreferencesPatchSchema, PreferencesSchema, RecentDocumentsPageSchema, RecentDocumentsQuerySchema, toETag } from '@dms/contracts';
import { DocumentsService, PreferencesService, PrincipalDirectory, RealtimeHub, RequestContext, TenantDb } from '@dms/core';
import { Audited } from '../http/audited.js';
import { API_V1 } from '../http/routes.js';
import { ApiProblem } from '../http/openapi.decorators.js';

class MeDto extends createZodDto(MeSchema, { codec: true }) {}
class PreferencesDto extends createZodDto(PreferencesSchema, { codec: true }) {}
class PreferencesPatchDto extends createZodDto(PreferencesPatchSchema) {}
class RecentDocumentsPageDto extends createZodDto(RecentDocumentsPageSchema, { codec: true }) {}
class RecentDocumentsQueryDto extends createZodDto(RecentDocumentsQuerySchema) {}

@ApiTags('me')
@Controller(`${API_V1}/me`)
export class MeController {
  constructor(
    private readonly ctx: RequestContext,
    private readonly db: TenantDb,
    private readonly directory: PrincipalDirectory,
    private readonly preferences: PreferencesService,
    private readonly documents: DocumentsService,
    private readonly realtime: RealtimeHub,
  ) {}

  /** Heartbeat comment interval; proxies close idle connections after 60 s or more. */
  static readonly HEARTBEAT_MS = 25_000;
  /** A stream is closed after this long so a changed session or role takes effect when the client reconnects. */
  static readonly MAX_LIFETIME_MS = 15 * 60_000;

  @Get('stream')
  @ApiOperation({
    operationId: 'streamMyEvents',
    summary:
      'Server-sent events for the signed-in user (T8.01): `ingest.updated` (own imports; every import for pipeline admins), `batch.updated` (bulk batches, same visibility), ' +
      '`document.changed` and `folder.changed` (invalidation hints for what the user may read), `task.updated` (a workflow task changed for the user: refetch tasks and counts), `resync` (refetch everything), `ready`. ' +
      'Cookie session. Heartbeat comment every 25 s; the server closes the stream every 15 minutes (EventSource reconnects; a request with Last-Event-ID gets `resync`).',
  })
  @ApiOkResponse({ description: 'text/event-stream', content: { 'text/event-stream': { schema: { type: 'string' } } } })
  @ApiHeader({ name: 'last-event-id', required: false, description: 'Sent by EventSource on reconnect; answered with `resync`' })
  @ApiProblem(401, 403)
  async stream(@Req() req: Request, @Res() res: Response, @Headers('last-event-id') lastEventId?: string): Promise<void> {
    const principal = this.ctx.requirePrincipal();
    const tenant = this.ctx.requireTenant();
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    req.socket.setTimeout(0);
    req.socket.setNoDelay(true);
    res.flushHeaders();
    const epoch = Date.now().toString(36);
    let seq = 0;
    let closed = false;
    const write = (chunk: string): void => {
      if (!closed && !res.writableEnded) res.write(chunk);
    };
    const send = (event: string, data: unknown): void => write(`id: ${epoch}-${(seq += 1)}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    write('retry: 3000\n\n');
    send('ready', { heartbeatSeconds: MeController.HEARTBEAT_MS / 1000 });
    // Events between two connections are not replayed: a reconnecting client refetches (best effort Last-Event-ID).
    if (lastEventId) send('resync', { reason: 'reconnected' });
    const unsubscribe = await this.realtime.subscribe({ tenant, principal, send: (m) => send(m.event, m.data) });
    const heartbeat = setInterval(() => write(': ping\n\n'), MeController.HEARTBEAT_MS);
    const lifetime = setTimeout(() => res.end(), MeController.MAX_LIFETIME_MS);
    const cleanup = (): void => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      clearTimeout(lifetime);
      unsubscribe();
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
  }

  @Get()
  @ApiOperation({ operationId: 'getMe', summary: 'The signed-in user, the current tenant, the user’s groups, roles, permissions and preferences' })
  @ZodResponse({ status: 200, type: MeDto })
  @ApiProblem(401, 403)
  async me(): Promise<MeDto> {
    const p = this.ctx.requirePrincipal();
    const t = this.ctx.requireTenant();
    const { attrs, prefs } = await this.db.read(async (trx) => ({
      attrs: await this.directory.load(trx, t.id, p.userId),
      prefs: await this.preferences.load(trx, p.userId),
    }));
    return {
      user: { id: p.userId, displayName: p.displayName, email: p.email },
      tenant: { slug: t.slug, name: t.name },
      groups: attrs?.groups ?? [],
      roles: attrs?.roles ?? [],
      permissions: [...(attrs?.permissions ?? [])],
      preferences: prefs.preferences,
    };
  }

  @Get('preferences')
  @ApiOperation({ operationId: 'getMyPreferences', summary: 'The caller’s preferences, defaults filled in; ETag = row version (0 before the first change)' })
  @ZodResponse({ status: 200, type: PreferencesDto })
  @ApiProblem(401, 403)
  async getPreferences(@Res({ passthrough: true }) res: Response): Promise<PreferencesDto> {
    const r = await this.preferences.get();
    res.setHeader('ETag', toETag(r.etag));
    return r.preferences;
  }

  @Patch('preferences')
  @Audited('user.preferences_updated')
  @ApiOperation({
    operationId: 'updateMyPreferences',
    summary: 'Change some preferences (deep merge; null resets a key to its default). If-Match optional (412 when stale)',
  })
  @ApiHeader({ name: 'If-Match', required: false, description: 'ETag of the preferences, W/"<rowVersion>"' })
  @ZodResponse({ status: 200, type: PreferencesDto })
  @ApiProblem(400, 401, 403, 412)
  async updatePreferences(
    @Headers('if-match') ifMatch: string | undefined,
    @Body() body: PreferencesPatchDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<PreferencesDto> {
    const r = await this.preferences.patch(body, ifMatch);
    res.setHeader('ETag', toETag(r.etag));
    return r.preferences;
  }

  @Get('recent-documents')
  @ApiOperation({
    operationId: 'listMyRecentDocuments',
    summary: 'Documents the caller viewed or downloaded last, newest first, filtered by the caller’s current rights',
  })
  @ZodResponse({ status: 200, type: RecentDocumentsPageDto })
  @ApiProblem(400, 401, 403)
  recentDocuments(@Query() q: RecentDocumentsQueryDto): Promise<RecentDocumentsPageDto> {
    return this.documents.recent(q);
  }
}
