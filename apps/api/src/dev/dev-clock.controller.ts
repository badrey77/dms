import { Body, Controller, HttpCode, Post } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ZodResponse, createZodDto } from 'nestjs-zod';
import { DevClockRequest, DevClockResponse, parseClockOffset } from '@dms/contracts';
import { DevClock, RequestContext, SlaService, TenantDb } from '@dms/core';
import { Audited } from '../http/audited.js';
import { ApiProblem } from '../http/openapi.decorators.js';
import { API_V1 } from '../http/routes.js';

class DevClockRequestDto extends createZodDto(DevClockRequest) {}
class DevClockResponseDto extends createZodDto(DevClockResponse) {}

/**
 * DEV ONLY (T13.01). Registered only when `DEV_CLOCK=1`: otherwise the route does not exist (404) and is not in the OpenAPI document.
 * It shifts the workspace's clock and runs the SLA evaluation at once, so a demo does not wait for the worker's schedule.
 */
@ApiTags('dev')
@Controller(`${API_V1}/dev`)
export class DevClockController {
  constructor(
    private readonly ctx: RequestContext,
    private readonly db: TenantDb,
    private readonly clock: DevClock,
    private readonly sla: SlaService,
  ) {}

  @Post('clock')
  @HttpCode(200)
  @Audited('dev.clock_set', { by: 'interceptor' })
  @ApiOperation({
    operationId: 'setDevClock',
    summary:
      'DEV ONLY (DEV_CLOCK=1). `{offset: "+3d"}` sets the workspace clock to real time plus the offset (it does not accumulate; also -2h, +90m), `{reset: true}` returns to real time. Runs the SLA evaluation immediately and reports what it did',
  })
  @ZodResponse({ status: 200, type: DevClockResponseDto })
  @ApiProblem(400, 401)
  async set(@Body() body: DevClockRequestDto): Promise<DevClockResponseDto> {
    this.ctx.requirePrincipal();
    const offsetMs = body.reset ? 0 : parseClockOffset(body.offset!);
    return this.db.tx(async (trx) => {
      await this.clock.setOffset(trx, offsetMs);
      const evaluated = await this.sla.evaluate(trx);
      return { offsetMs, now: (await this.clock.now(trx)).toISOString(), realNow: new Date().toISOString(), evaluated };
    });
  }
}
