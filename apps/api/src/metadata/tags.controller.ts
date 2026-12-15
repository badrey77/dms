import { Body, Controller, Get, Post, Query, Res } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags, getSchemaPath } from '@nestjs/swagger';
import type { Response } from 'express';
import { ZodResponse, createZodDto } from 'nestjs-zod';
import { CreateTagSchema, TagListQuerySchema, TagListSchema, TagSchema } from '@dms/contracts';
import { TagsService } from '@dms/core';
import { Audited } from '../http/audited.js';
import { API_V1 } from '../http/routes.js';
import { ApiProblem } from '../http/openapi.decorators.js';

class TagDto extends createZodDto(TagSchema, { codec: true }) {}
class TagListDto extends createZodDto(TagListSchema, { codec: true }) {}
class TagListQueryDto extends createZodDto(TagListQuerySchema) {}
class CreateTagDto extends createZodDto(CreateTagSchema) {}

/** Tags (T4.03): a tenant-wide vocabulary; autocomplete and create. */
@ApiTags('tags')
@Controller(`${API_V1}/tags`)
export class TagsController {
  constructor(private readonly tags: TagsService) {}

  @Get()
  @ApiOperation({ operationId: 'listTags', summary: 'Autocomplete: names starting with q first, then names containing it' })
  @ZodResponse({ status: 200, type: TagListDto })
  @ApiProblem(400, 401)
  list(@Query() q: TagListQueryDto): Promise<TagListDto> {
    return this.tags.list(q);
  }

  @Post()
  @Audited('tag.created')
  @ApiOperation({ operationId: 'createTag', summary: 'Create a tag; an existing name (case-insensitive) returns 200 with that tag' })
  @ZodResponse({ status: 201, type: TagDto })
  @ApiResponse({ status: 200, description: 'The tag already existed', content: { 'application/json': { schema: { $ref: getSchemaPath('Tag') } } } })
  @ApiProblem(400, 401)
  async create(@Body() body: CreateTagDto, @Res({ passthrough: true }) res: Response): Promise<TagDto> {
    const r = await this.tags.create(body);
    if (!r.created) res.status(200);
    return r.tag;
  }
}
