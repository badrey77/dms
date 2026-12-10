import { ArgumentsHost, Catch, HttpException, HttpStatus, Logger, type ExceptionFilter } from '@nestjs/common';
import type { Request, Response } from 'express';
import { ZodSerializationException, ZodValidationException } from 'nestjs-zod';
import type { ZodError } from 'zod';
import { AppError } from '@dms/core';
import { ERROR_CODES, PROBLEM_CONTENT_TYPE, problem, type ErrorCode, type Problem } from '@dms/contracts';

const STATUS_TO_CODE: Record<number, ErrorCode> = {
  400: 'VALIDATION_FAILED',
  401: 'UNAUTHENTICATED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  405: 'METHOD_NOT_ALLOWED',
  409: 'CONFLICT',
  412: 'VERSION_CONFLICT',
  413: 'PAYLOAD_TOO_LARGE',
  428: 'PRECONDITION_REQUIRED',
  429: 'RATE_LIMITED',
  501: 'NOT_IMPLEMENTED',
  503: 'SERVICE_UNAVAILABLE',
};

/** Turns every error into RFC 9457 application/problem+json (CONC §4). */
@Catch()
export class ProblemFilter implements ExceptionFilter {
  readonly #log = new Logger('ProblemFilter');

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const req = ctx.getRequest<Request>();
    const res = ctx.getResponse<Response>();
    const body = this.toProblem(exception, req);
    if (body.status >= 500) this.#log.error(exception instanceof Error ? (exception.stack ?? exception.message) : String(exception));
    if (res.headersSent) return;
    res.status(body.status).type(PROBLEM_CONTENT_TYPE).send(JSON.stringify(body));
  }

  toProblem(exception: unknown, req: Request): Problem {
    const instance = req.originalUrl?.split('?')[0];
    if (exception instanceof AppError) {
      return problem(exception.code, { ...(exception.detail ? { detail: exception.detail } : {}), instance, ...exception.extra });
    }
    if (exception instanceof ZodValidationException) {
      const zerr = exception.getZodError() as ZodError;
      return problem('VALIDATION_FAILED', {
        instance,
        errors: zerr.issues.map((i) => ({ path: i.path.join('.'), message: i.message, code: i.code })),
      });
    }
    if (exception instanceof ZodSerializationException) {
      return problem('INTERNAL', { instance, detail: 'Response failed contract validation' });
    }
    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const code = STATUS_TO_CODE[status] ?? (status >= 500 ? 'INTERNAL' : 'VALIDATION_FAILED');
      const r = exception.getResponse();
      const detail = typeof r === 'string' ? r : typeof r === 'object' && r && 'message' in r ? String((r as { message: unknown }).message) : undefined;
      return { ...problem(code, { instance, ...(detail ? { detail } : {}) }), status };
    }
    return problem('INTERNAL', { instance });
  }
}

export function problemStatus(code: ErrorCode): HttpStatus {
  return ERROR_CODES[code].status as HttpStatus;
}
