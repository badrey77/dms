import { Body, Controller, Get, Headers, HttpCode, Param, Patch, Post, Query, Res } from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { ZodResponse, createZodDto } from 'nestjs-zod';
import {
  CreateLegalHoldSchema,
  HeldItemPageSchema,
  LegalHoldIdParamSchema,
  LegalHoldPageSchema,
  LegalHoldSchema,
  ListLegalHoldsQuerySchema,
  PageQuerySchema,
  ReconcileAcceptedSchema,
  ReleaseLegalHoldSchema,
  UpdateLegalHoldSchema,
  toETag,
} from '@dms/contracts';
import { HoldsService } from '@dms/core';
import { Audited } from '../http/audited.js';
import { ApiProblem } from '../http/openapi.decorators.js';
import { API_V1 } from '../http/routes.js';

class ListQueryDto extends createZodDto(ListLegalHoldsQuerySchema) {}
class HoldPageDto extends createZodDto(LegalHoldPageSchema) {}
class HoldDto extends createZodDto(LegalHoldSchema) {}
class CreateHoldDto extends createZodDto(CreateLegalHoldSchema) {}
class UpdateHoldDto extends createZodDto(UpdateLegalHoldSchema) {}
class ReleaseHoldDto extends createZodDto(ReleaseLegalHoldSchema) {}
class IdParamDto extends createZodDto(LegalHoldIdParamSchema) {}
class ItemsQueryDto extends createZodDto(PageQuerySchema) {}
class HeldItemPageDto extends createZodDto(HeldItemPageSchema) {}
class ReconcileDto extends createZodDto(ReconcileAcceptedSchema) {}

const IF_MATCH = { name: 'If-Match', required: true, description: 'ETag of the hold, W/"<rowVersion>"' };

/**
 * Legal holds (T14.04, D-25). All routes need `records.legal_hold`. A held document refuses delete (409 LEGAL_HOLD_ACTIVE with
 * the hold names) until every hold on it is released.
 */
@ApiTags('records')
@Controller(`${API_V1}/legal-holds`)
export class LegalHoldsController {
  constructor(private readonly holds: HoldsService) {}

  @Get()
  @ApiOperation({ operationId: 'listLegalHolds', summary: 'Legal holds, newest first (`status` filters), with their held-document counts' })
  @ZodResponse({ status: 200, type: HoldPageDto })
  @ApiProblem(400, 401, 403)
  list(@Query() q: ListQueryDto): Promise<HoldPageDto> {
    return this.holds.list(q);
  }

  @Post()
  @Audited('legal_hold.created')
  @ApiOperation({
    operationId: 'createLegalHold',
    summary: 'Create a hold with a scope of folders (recursive), saved searches and explicit documents; the covered documents are materialised at once (itemCount). 400 VALIDATION_FAILED for unknown scope items, 409 NAME_CONFLICT for an active hold of the same name',
  })
  @ZodResponse({ status: 201, type: HoldDto })
  @ApiProblem(400, 401, 403, 409)
  async create(@Body() body: CreateHoldDto, @Res({ passthrough: true }) res: Response): Promise<HoldDto> {
    const r = await this.holds.create(body);
    res.setHeader('ETag', toETag(r.etag));
    res.setHeader('Location', `/${API_V1}/legal-holds/${r.item.id}`);
    return r.item;
  }

  @Get(':id')
  @ApiOperation({ operationId: 'getLegalHold', summary: 'One hold with its scope (and labels for the scope builder) and held-document count' })
  @ZodResponse({ status: 200, type: HoldDto })
  @ApiProblem(401, 403, 404)
  async get(@Param() p: IdParamDto, @Res({ passthrough: true }) res: Response): Promise<HoldDto> {
    const r = await this.holds.get(p.id);
    res.setHeader('ETag', toETag(r.etag));
    return r.item;
  }

  @Patch(':id')
  @Audited('legal_hold.updated')
  @ApiOperation({ operationId: 'updateLegalHold', summary: 'Rename, describe or change the scope of an active hold (If-Match); a scope change re-materialises the items' })
  @ApiHeader(IF_MATCH)
  @ZodResponse({ status: 200, type: HoldDto })
  @ApiProblem(400, 401, 403, 404, 409, 412, 428)
  async update(@Param() p: IdParamDto, @Headers('if-match') ifMatch: string | undefined, @Body() body: UpdateHoldDto, @Res({ passthrough: true }) res: Response): Promise<HoldDto> {
    const r = await this.holds.update(p.id, ifMatch, body);
    res.setHeader('ETag', toETag(r.etag));
    return r.item;
  }

  @Post(':id/release')
  @HttpCode(200)
  @Audited('legal_hold.released')
  @ApiOperation({ operationId: 'releaseLegalHold', summary: 'Release the hold with a reason (audited). Documents covered by no other active hold can be deleted again' })
  @ApiHeader({ ...IF_MATCH, required: false })
  @ZodResponse({ status: 200, type: HoldDto })
  @ApiProblem(400, 401, 403, 404, 409, 412)
  async release(@Param() p: IdParamDto, @Headers('if-match') ifMatch: string | undefined, @Body() body: ReleaseHoldDto, @Res({ passthrough: true }) res: Response): Promise<HoldDto> {
    const r = await this.holds.release(p.id, ifMatch, body);
    res.setHeader('ETag', toETag(r.etag));
    return r.item;
  }

  @Get(':id/items')
  @ApiOperation({ operationId: 'listHeldItems', summary: 'Documents under the hold that the caller may read, newest first; `total` counts all, `hidden` those the caller cannot read' })
  @ZodResponse({ status: 200, type: HeldItemPageDto })
  @ApiProblem(400, 401, 403, 404)
  items(@Param() p: IdParamDto, @Query() q: ItemsQueryDto): Promise<HeldItemPageDto> {
    return this.holds.items(p.id, q);
  }

  @Post(':id/reconcile')
  @HttpCode(200)
  @Audited('legal_hold.reconciled')
  @ApiOperation({ operationId: 'reconcileLegalHold', summary: 'Re-materialise the hold now (adds documents that entered the scope, e.g. new matches of a saved search; never removes)' })
  @ZodResponse({ status: 200, type: ReconcileDto })
  @ApiProblem(401, 403, 404, 409)
  reconcile(@Param() p: IdParamDto): Promise<ReconcileDto> {
    return this.holds.reconcile(p.id);
  }
}
