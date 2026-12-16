import { Body, Controller, Delete, Get, Headers, HttpCode, Param, Patch, Post, Res } from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { ZodResponse, createZodDto } from 'nestjs-zod';
import { CreateStampSchema, StampIdParamSchema, StampListSchema, StampSchema, UpdateStampSchema, toETag } from '@dms/contracts';
import { StampsService } from '@dms/core';
import { Audited } from '../http/audited.js';
import { ApiProblem } from '../http/openapi.decorators.js';
import { API_V1 } from '../http/routes.js';

class StampDto extends createZodDto(StampSchema, { codec: true }) {}
class StampListDto extends createZodDto(StampListSchema, { codec: true }) {}
class CreateStampDto extends createZodDto(CreateStampSchema) {}
class UpdateStampDto extends createZodDto(UpdateStampSchema) {}
class StampIdParamDto extends createZodDto(StampIdParamSchema) {}

/** Stamp catalogue (T6.02): `GET` for every signed-in user, writes need `admin.stamps`. */
@ApiTags('annotations')
@Controller(`${API_V1}/stamps`)
export class StampsController {
  constructor(private readonly stamps: StampsService) {}

  @Get()
  @ApiOperation({ operationId: 'listStamps', summary: 'The stamp catalogue (any signed-in user), by sort order then label' })
  @ZodResponse({ status: 200, type: StampListDto })
  @ApiProblem(401)
  list(): Promise<StampListDto> {
    return this.stamps.list();
  }

  @Post()
  @Audited('stamp.created')
  @ApiOperation({ operationId: 'createStamp', summary: 'Add a stamp (admin.stamps). 409 NAME_CONFLICT when the label exists (case-insensitive)' })
  @ZodResponse({ status: 201, type: StampDto })
  @ApiProblem(400, 401, 403, 409)
  async create(@Body() body: CreateStampDto, @Res({ passthrough: true }) res: Response): Promise<StampDto> {
    const r = await this.stamps.create(body);
    res.setHeader('ETag', toETag(r.rowVersion));
    res.setHeader('Location', `/${API_V1}/stamps/${r.id}`);
    return r;
  }

  @Patch(':id')
  @Audited('stamp.updated')
  @ApiOperation({ operationId: 'updateStamp', summary: 'Change label, colour or order (admin.stamps). Stamped annotations keep their snapshot' })
  @ApiHeader({ name: 'If-Match', required: true, description: 'ETag of the stamp (its row version)' })
  @ZodResponse({ status: 200, type: StampDto })
  @ApiProblem(400, 401, 403, 404, 409, 412, 428)
  async update(
    @Param() p: StampIdParamDto,
    @Headers('if-match') ifMatch: string | undefined,
    @Body() body: UpdateStampDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StampDto> {
    const r = await this.stamps.update(p.id, ifMatch, body);
    res.setHeader('ETag', toETag(r.rowVersion));
    return r;
  }

  @Delete(':id')
  @Audited('stamp.deleted')
  @HttpCode(204)
  @ApiOperation({ operationId: 'deleteStamp', summary: 'Delete a stamp (admin.stamps). Stamped annotations keep their snapshot' })
  @ApiResponse({ status: 204, description: 'Deleted' })
  @ApiProblem(400, 401, 403, 404)
  async remove(@Param() p: StampIdParamDto): Promise<void> {
    await this.stamps.remove(p.id);
  }
}
