import { Body, Controller, HttpCode, Post } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ZodResponse, createZodDto } from 'nestjs-zod';
import { DevGcRequestSchema, DevGcResponseSchema } from '@dms/contracts';
import { MaintenanceAdminService } from '@dms/core';
import { Audited } from '../http/audited.js';
import { ApiProblem } from '../http/openapi.decorators.js';
import { API_V1 } from '../http/routes.js';

class DevGcRequestDto extends createZodDto(DevGcRequestSchema) {}
class DevGcResponseDto extends createZodDto(DevGcResponseSchema) {}

/**
 * DEV ONLY (T15.20). Registered only when `DEV_CLOCK=1` (absent from the routes and the OpenAPI document otherwise). Runs the blob GC
 * now with the given grace period (0 = every unreferenced blob), so `pnpm demo:gc --grace=0` does not wait a day.
 * Needs a tenant administrator of the pipeline (`admin.pipeline` or `ingest.admin`).
 */
@ApiTags('dev')
@Controller(`${API_V1}/dev`)
export class DevGcController {
  constructor(private readonly maintenance: MaintenanceAdminService) {}

  @Post('gc')
  @HttpCode(200)
  @Audited('dev.gc_run', { by: 'interceptor' })
  @ApiOperation({
    operationId: 'runDevGc',
    summary: 'DEV ONLY (DEV_CLOCK=1). Run the blob garbage collector now with graceHours (default 0). Reports blobs deleted, skipped because a live document still references them (shared, deduplicated), and skipped because the document is under legal hold',
  })
  @ZodResponse({ status: 200, type: DevGcResponseDto })
  @ApiProblem(400, 401, 403)
  async run(@Body() body: DevGcRequestDto): Promise<DevGcResponseDto> {
    const r = await this.maintenance.runGcNow(body.graceHours);
    const s = r.stats as { deleted?: number; bytes?: number; skippedShared?: number; skippedHeld?: number; skipped?: number };
    return {
      status: r.status === 'ok' ? 'ok' : 'error',
      graceHours: body.graceHours,
      deleted: s.deleted ?? 0,
      bytes: s.bytes ?? 0,
      skippedShared: s.skippedShared ?? 0,
      skippedHeld: s.skippedHeld ?? 0,
      skippedRace: s.skipped ?? 0,
      error: r.error,
    };
  }
}
