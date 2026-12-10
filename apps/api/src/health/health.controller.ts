import { Controller, Get, Inject, Optional, Res } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { ZodResponse, createZodDto } from 'nestjs-zod';
import { HealthSchema, type Health } from '@dms/contracts';
import { DatabaseService } from '@dms/core';
import { Public } from '../auth/public.decorator.js';

class HealthDto extends createZodDto(HealthSchema, { codec: true }) {}

/** A readiness dependency. PIPE registers S3 and the queue through {@link HEALTH_INDICATORS} (T0.90). */
export interface HealthIndicator {
  name: string;
  check(): Promise<void>;
}
export const HEALTH_INDICATORS = Symbol('HEALTH_INDICATORS');

@ApiTags('health')
@Public()
@Controller('health')
export class HealthController {
  constructor(
    private readonly database: DatabaseService,
    @Optional() @Inject(HEALTH_INDICATORS) private readonly indicators: HealthIndicator[] = [],
  ) {}

  @Get('live')
  @ApiOperation({ operationId: 'getLiveness', summary: 'Liveness: the process answers' })
  @ZodResponse({ status: 200, type: HealthDto })
  live(): HealthDto {
    return { status: 'ok' };
  }

  @Get('ready')
  @ApiOperation({ operationId: 'getReadiness', summary: 'Readiness: database and registered dependencies (S3, queue) answer; 503 otherwise' })
  @ZodResponse({ status: 200, type: HealthDto })
  async ready(@Res({ passthrough: true }) res: Response): Promise<HealthDto> {
    const all: HealthIndicator[] = [{ name: 'db', check: () => this.database.db.ping() }, ...(this.indicators ?? [])];
    const checks: NonNullable<Health['checks']> = {};
    await Promise.all(
      all.map(async (i) => {
        try {
          await withTimeout(i.check(), 3000);
          checks[i.name] = { status: 'ok' };
        } catch (e) {
          checks[i.name] = { status: 'error', detail: (e as Error).message };
        }
      }),
    );
    const ok = Object.values(checks).every((c) => c.status === 'ok');
    if (!ok) res.status(503);
    return { status: ok ? 'ok' : 'error', checks };
  }
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timeout after ${ms} ms`)), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(t);
        reject(e instanceof Error ? e : new Error(String(e)));
      },
    );
  });
}
