import { Body, Controller, Delete, Get, Headers, HttpCode, Param, Patch, Post, Query, Res } from '@nestjs/common';
import { ApiBody, ApiExtraModels, ApiHeader, ApiOperation, ApiResponse, ApiTags, getSchemaPath } from '@nestjs/swagger';
import type { Response } from 'express';
import { ZodResponse, ZodSerializerDto, createZodDto } from 'nestjs-zod';
import {
  ActivityPageSchema,
  ActivityQuerySchema,
  BreakGlassGrantSchema,
  BreakGlassSchema,
  DocumentListPageSchema,
  DocumentListQuerySchema,
  MoveSchema,
  PurgeDocumentSchema,
  CancelCheckoutQuerySchema,
  CheckinAcceptedSchema,
  CheckinResultSchema,
  type CheckinResult,
  CheckinSchema,
  DocumentIdParamSchema,
  DocumentLockSchema,
  DocumentSchema,
  DocumentVersionParamSchema,
  DocumentVersionSchema,
  DocumentVersionsPageSchema,
  RestoreVersionBodySchema,
  UpdateDocumentSchema,
  VersionsQuerySchema,
  toETag,
} from '@dms/contracts';
import { DocumentsService, PurgeService } from '@dms/core';
import { Audited } from '../http/audited.js';
import { Idempotent } from '../http/idempotency.js';
import { API_V1 } from '../http/routes.js';
import { ApiProblem } from '../http/openapi.decorators.js';

class DocumentDto extends createZodDto(DocumentSchema, { codec: true }) {}
class DocumentLockDto extends createZodDto(DocumentLockSchema, { codec: true }) {}
class DocumentVersionDto extends createZodDto(DocumentVersionSchema, { codec: true }) {}
class DocumentVersionsPageDto extends createZodDto(DocumentVersionsPageSchema, { codec: true }) {}
class ActivityPageDto extends createZodDto(ActivityPageSchema, { codec: true }) {}
class ActivityQueryDto extends createZodDto(ActivityQuerySchema) {}
class VersionsQueryDto extends createZodDto(VersionsQuerySchema) {}
class CancelCheckoutQueryDto extends createZodDto(CancelCheckoutQuerySchema) {}
class CheckinDto extends createZodDto(CheckinSchema) {}
class CheckinAcceptedDto extends createZodDto(CheckinAcceptedSchema, { codec: true }) {}
class UpdateDocumentDto extends createZodDto(UpdateDocumentSchema) {}
class DocumentIdParamDto extends createZodDto(DocumentIdParamSchema) {}
class DocumentVersionParamDto extends createZodDto(DocumentVersionParamSchema) {}
class DocumentListPageDto extends createZodDto(DocumentListPageSchema, { codec: true }) {}
class DocumentListQueryDto extends createZodDto(DocumentListQuerySchema) {}
class MoveDto extends createZodDto(MoveSchema) {}
class PurgeDocumentDto extends createZodDto(PurgeDocumentSchema) {}
/** The body is optional (no body = no comment). */
class RestoreVersionDto extends createZodDto(RestoreVersionBodySchema) {}
class BreakGlassDto extends createZodDto(BreakGlassSchema) {}
class BreakGlassGrantDto extends createZodDto(BreakGlassGrantSchema, { codec: true }) {}

/** Documents (T1.07, T1.09) and their activity (T1.03). Content reads (pages, content…) are PIPE's (T1.28). */
@ApiTags('documents')
@Controller(`${API_V1}/documents`)
export class DocumentsController {
  constructor(
    private readonly docs: DocumentsService,
    private readonly purges: PurgeService,
  ) {}

  @Get()
  @ApiOperation({
    operationId: 'listDocuments',
    summary: 'Documents the caller can read, filtered by status, trashedBy (me|userId: the trash), checkedOutBy=me or folderId',
  })
  @ZodResponse({ status: 200, type: DocumentListPageDto })
  @ApiProblem(400, 401, 403)
  list(@Query() q: DocumentListQueryDto): Promise<DocumentListPageDto> {
    return this.docs.list(q);
  }

  @Get(':id')
  @ApiOperation({ operationId: 'getDocument', summary: 'A document with rights, lock, status, processingStage and current version; ETag = row version' })
  @ZodResponse({ status: 200, type: DocumentDto })
  @ApiProblem(400, 401, 404)
  async get(@Param() p: DocumentIdParamDto, @Res({ passthrough: true }) res: Response): Promise<DocumentDto> {
    const r = await this.docs.get(p.id);
    res.setHeader('ETag', toETag(r.etag));
    return r.document;
  }

  @Patch(':id')
  @Audited('document.renamed')
  @ApiOperation({ operationId: 'renameDocument', summary: 'Rename a document (EDIT_META; If-Match required → 428 / 412)' })
  @ApiHeader({ name: 'If-Match', required: true, description: 'ETag of the document, W/"<rowVersion>"' })
  @ZodResponse({ status: 200, type: DocumentDto })
  @ApiProblem(400, 401, 403, 404, 409, 412, 428)
  async update(
    @Param() p: DocumentIdParamDto,
    @Headers('if-match') ifMatch: string | undefined,
    @Body() body: UpdateDocumentDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<DocumentDto> {
    const r = await this.docs.rename(p.id, ifMatch, body);
    res.setHeader('ETag', toETag(r.etag));
    return r.document;
  }

  @Post(':id/checkout')
  @Audited('document.checked_out')
  @HttpCode(200)
  @ApiOperation({ operationId: 'checkoutDocument', summary: 'Check out (lock) a document (EDIT_CONTENT); 409 DOCUMENT_LOCKED with `lock` (the holder)' })
  @ZodResponse({ status: 200, type: DocumentLockDto })
  @ApiProblem(400, 401, 403, 404, 409)
  async checkout(@Param() p: DocumentIdParamDto, @Res({ passthrough: true }) res: Response): Promise<DocumentLockDto> {
    const r = await this.docs.checkout(p.id);
    res.setHeader('ETag', toETag(r.etag));
    return r.lock;
  }

  @Delete(':id/checkout')
  @Audited('document.checkout_cancelled')
  @HttpCode(204)
  @ApiOperation({
    operationId: 'cancelCheckout',
    summary: 'Cancel a checkout (holder), or break it with ?force=true (MANAGE_ACL). No lock → 204 as well',
  })
  @ApiResponse({ status: 204, description: 'The document is not checked out any more' })
  @ApiProblem(400, 401, 403, 404, 409)
  async cancelCheckout(@Param() p: DocumentIdParamDto, @Query() q: CancelCheckoutQueryDto): Promise<void> {
    await this.docs.cancelCheckout(p.id, q.force);
  }

  @Post(':id/checkin')
  @Audited('document.checked_in')
  @Idempotent({ required: true })
  @HttpCode(202)
  @ApiOperation({
    operationId: 'checkinDocument',
    summary: 'Check in (lock holder, If-Match). With uploadId → 202 + Location of the new_version ingest job; without → 200 Document, lock released',
  })
  @ApiHeader({ name: 'If-Match', required: true, description: 'ETag of the document, W/"<rowVersion>"' })
  @ApiExtraModels(CheckinAcceptedDto, DocumentDto)
  @ZodSerializerDto(CheckinResultSchema)
  @ApiResponse({ status: 202, description: 'New version is being processed', content: { 'application/json': { schema: { $ref: getSchemaPath('CheckinAccepted') } } } })
  @ApiResponse({ status: 200, description: 'Lock released, no new version', content: { 'application/json': { schema: { $ref: getSchemaPath('Document') } } } })
  @ApiProblem(400, 401, 403, 404, 409, 412, 422, 428, 501)
  async checkin(
    @Param() p: DocumentIdParamDto,
    @Headers('if-match') ifMatch: string | undefined,
    @Headers('idempotency-key') key: string | undefined,
    @Body() body: CheckinDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<CheckinResult> {
    const r = await this.docs.checkin(p.id, ifMatch, body, key ?? null);
    if (r.kind === 'accepted') {
      res.setHeader('Location', r.location);
      return { ingestJobId: r.ingestJobId, location: r.location };
    }
    res.status(200);
    res.setHeader('ETag', toETag(r.result.etag));
    return r.result.document;
  }

  @Get(':id/versions')
  @ApiOperation({ operationId: 'listDocumentVersions', summary: 'Versions, newest first; cursor paginated' })
  @ZodResponse({ status: 200, type: DocumentVersionsPageDto })
  @ApiProblem(400, 401, 404)
  versions(@Param() p: DocumentIdParamDto, @Query() q: VersionsQueryDto): Promise<DocumentVersionsPageDto> {
    return this.docs.versions(p.id, q);
  }

  @Get(':id/versions/:n')
  @ApiOperation({ operationId: 'getDocumentVersion', summary: 'One version' })
  @ZodResponse({ status: 200, type: DocumentVersionDto })
  @ApiProblem(400, 401, 404)
  version(@Param() p: DocumentVersionParamDto): Promise<DocumentVersionDto> {
    return this.docs.version(p.id, p.n);
  }

  @Post(':id/versions/:n/restore')
  @Audited('document.version_restored')
  @Idempotent({ required: false })
  @HttpCode(201)
  @ApiOperation({
    operationId: 'restoreDocumentVersion',
    summary: 'Restore version n as a new version n+1 (same blob, synchronous; EDIT_CONTENT, If-Match). 409 DOCUMENT_LOCKED when checked out by someone else',
  })
  @ApiHeader({ name: 'If-Match', required: true, description: 'ETag of the document, W/"<rowVersion>"' })
  @ApiBody({ type: RestoreVersionDto, required: false, description: 'Optional; no body = default comment "Restored from v<n>"' })
  @ZodResponse({ status: 201, type: DocumentDto })
  @ApiProblem(400, 401, 403, 404, 409, 412, 422, 428)
  async restoreVersion(
    @Param() p: DocumentVersionParamDto,
    @Headers('if-match') ifMatch: string | undefined,
    @Body() body: RestoreVersionDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<DocumentDto> {
    const r = await this.docs.restoreVersion(p.id, p.n, ifMatch, body ?? {});
    res.setHeader('ETag', toETag(r.etag));
    res.setHeader('Location', `/${API_V1}/documents/${p.id}/versions/${r.versionNo}`);
    return r.document;
  }

  @Get(':id/activity')
  @ApiOperation({ operationId: 'listDocumentActivity', summary: 'Audit trail of the document for READ_META holders, newest first' })
  @ZodResponse({ status: 200, type: ActivityPageDto })
  @ApiProblem(400, 401, 404)
  activity(@Param() p: DocumentIdParamDto, @Query() q: ActivityQueryDto): Promise<ActivityPageDto> {
    return this.docs.activity(p.id, q);
  }

  @Post(':id/move')
  @Audited('document.moved')
  @ApiOperation({ operationId: 'moveDocument', summary: 'Move a document (EDIT_META on it, CREATE on the target folder; If-Match); an inherited ACL follows' })
  @ApiHeader({ name: 'If-Match', required: true, description: 'ETag of the document, W/"<rowVersion>"' })
  @ZodResponse({ status: 200, type: DocumentDto })
  @ApiProblem(400, 401, 403, 404, 409, 412, 428)
  async move(
    @Param() p: DocumentIdParamDto,
    @Headers('if-match') ifMatch: string | undefined,
    @Body() body: MoveDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<DocumentDto> {
    const r = await this.docs.move(p.id, ifMatch, body.targetFolderId);
    res.setHeader('ETag', toETag(r.etag));
    return r.document;
  }

  @Delete(':id')
  @Audited('document.trashed')
  @ApiOperation({ operationId: 'deleteDocument', summary: 'Move a document to the trash (DELETE; If-Match); not records, legal holds or documents checked out by others' })
  @ApiHeader({ name: 'If-Match', required: true, description: 'ETag of the document, W/"<rowVersion>"' })
  @ZodResponse({ status: 200, type: DocumentDto })
  @ApiProblem(400, 401, 403, 404, 409, 412, 428)
  async remove(@Param() p: DocumentIdParamDto, @Headers('if-match') ifMatch: string | undefined, @Res({ passthrough: true }) res: Response): Promise<DocumentDto> {
    const r = await this.docs.trash(p.id, ifMatch);
    res.setHeader('ETag', toETag(r.etag));
    return r.document;
  }

  @Post(':id/restore')
  @Audited('document.restored')
  @ApiOperation({ operationId: 'restoreDocument', summary: 'Restore a document from the trash to its previous status (DELETE)' })
  @ZodResponse({ status: 200, type: DocumentDto })
  @ApiProblem(400, 401, 403, 404, 409)
  async restore(@Param() p: DocumentIdParamDto, @Res({ passthrough: true }) res: Response): Promise<DocumentDto> {
    const r = await this.docs.restore(p.id);
    res.setHeader('ETag', toETag(r.etag));
    return r.document;
  }

  @Post(':id/purge')
  @Audited('document.purged')
  @HttpCode(204)
  @ApiOperation({
    operationId: 'purgeDocument',
    summary:
      'Permanently delete a document that is in the trash (documents.purge); cannot be undone. confirmName must be its name (422 CONFIRMATION_MISMATCH). 409 INVALID_TRANSITION when not in the trash, LEGAL_HOLD_ACTIVE, RECORD_FROZEN',
  })
  @ApiResponse({ status: 204, description: 'Deleted: the document answers 404 from now on' })
  @ApiProblem(400, 401, 403, 404, 409, 422)
  async purge(@Param() p: DocumentIdParamDto, @Body() body: PurgeDocumentDto): Promise<void> {
    await this.purges.purge(p.id, body.confirmName);
  }

  @Post(':id/break-glass')
  @Audited('document.break_glass')
  @ApiOperation({ operationId: 'breakGlassDocument', summary: 'Time-boxed read access with a reason (permission acl.break_glass); audited with high severity' })
  @ZodResponse({ status: 201, type: BreakGlassGrantDto })
  @ApiProblem(400, 401, 403, 404)
  breakGlass(@Param() p: DocumentIdParamDto, @Body() body: BreakGlassDto): Promise<BreakGlassGrantDto> {
    return this.docs.breakGlass(p.id, body);
  }
}
