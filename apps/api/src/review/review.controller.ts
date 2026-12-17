import { Body, Controller, Get, Headers, HttpCode, Param, Post, Put, Query, Res } from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { ZodResponse, createZodDto } from 'nestjs-zod';
import {
  ListReviewQuery,
  ReviewCaptureRequest,
  ReviewCaptureResult,
  ReviewDraftRequest,
  ReviewItem,
  ReviewItemIdParam,
  ReviewItemPage,
  ReviewReclassifyRequest,
  ReviewRejectRequest,
  ReviewSubmitRequest,
  toETag,
} from '@dms/contracts';
import { ReviewService, type ReviewResult } from '@dms/core';
import { Audited } from '../http/audited.js';
import { ApiProblem } from '../http/openapi.decorators.js';
import { API_V1 } from '../http/routes.js';

class ListReviewQueryDto extends createZodDto(ListReviewQuery) {}
class ReviewItemPageDto extends createZodDto(ReviewItemPage, { codec: true }) {}
class ReviewItemDto extends createZodDto(ReviewItem, { codec: true }) {}
class ReviewItemIdParamDto extends createZodDto(ReviewItemIdParam) {}
class ReviewDraftRequestDto extends createZodDto(ReviewDraftRequest) {}
class ReviewSubmitRequestDto extends createZodDto(ReviewSubmitRequest) {}
class ReviewRejectRequestDto extends createZodDto(ReviewRejectRequest) {}
class ReviewReclassifyRequestDto extends createZodDto(ReviewReclassifyRequest) {}
class ReviewCaptureRequestDto extends createZodDto(ReviewCaptureRequest) {}
class ReviewCaptureResultDto extends createZodDto(ReviewCaptureResult, { codec: true }) {}

const IF_MATCH = { name: 'If-Match', required: false, description: 'ETag of the review item, W/"<rowVersion>"; checked when sent' };

/**
 * The review queue (D-20, T9.23). `review.process` and READ on the document; items of other workspaces and documents the caller
 * cannot read are 404. A claim is a 15 minute lease that every action renews (409 REVIEW_CLAIMED while someone else holds it).
 */
@ApiTags('review')
@Controller(`${API_V1}/review-items`)
export class ReviewController {
  constructor(private readonly review: ReviewService) {}

  private out(res: Response, r: ReviewResult): ReviewItemDto {
    res.setHeader('ETag', toETag(r.etag));
    return r.item;
  }

  @Get()
  @ApiOperation({
    operationId: 'listReviewItems',
    summary: 'The review queue, oldest first (review.process). Filters: status (default active), template, reason, folder, claimed by me / unclaimed / others. `count` is the badge: open and claimed items the caller can read',
  })
  @ZodResponse({ status: 200, type: ReviewItemPageDto })
  @ApiProblem(400, 401, 403)
  list(@Query() q: ListReviewQueryDto): Promise<ReviewItemPageDto> {
    return this.review.list(q);
  }

  @Get(':id')
  @ApiOperation({ operationId: 'getReviewItem', summary: 'One review item with reasons, proposed values and the reviewer draft (review.process, READ on the document)' })
  @ZodResponse({ status: 200, type: ReviewItemDto })
  @ApiProblem(401, 403, 404)
  async get(@Param() p: ReviewItemIdParamDto, @Res({ passthrough: true }) res: Response): Promise<ReviewItemDto> {
    return this.out(res, await this.review.get(p.id));
  }

  @Post(':id/claim')
  @HttpCode(200)
  @Audited('review.claimed')
  @ApiOperation({ operationId: 'claimReviewItem', summary: 'Claim an item for 15 minutes, or renew your own claim; 409 REVIEW_CLAIMED while another reviewer holds it' })
  @ZodResponse({ status: 200, type: ReviewItemDto })
  @ApiProblem(401, 403, 404, 409)
  async claim(@Param() p: ReviewItemIdParamDto, @Res({ passthrough: true }) res: Response): Promise<ReviewItemDto> {
    return this.out(res, await this.review.claim(p.id));
  }

  @Post(':id/release')
  @HttpCode(200)
  @Audited('review.released')
  @ApiOperation({ operationId: 'releaseReviewItem', summary: 'Give up your claim' })
  @ZodResponse({ status: 200, type: ReviewItemDto })
  @ApiProblem(401, 403, 404, 409)
  async release(@Param() p: ReviewItemIdParamDto, @Res({ passthrough: true }) res: Response): Promise<ReviewItemDto> {
    return this.out(res, await this.review.release(p.id));
  }

  @Put(':id')
  @Audited('review.draft_saved')
  @ApiOperation({ operationId: 'saveReviewDraft', summary: 'Save the reviewer work in progress (template and values by field key); needs your claim, which it renews' })
  @ApiHeader(IF_MATCH)
  @ZodResponse({ status: 200, type: ReviewItemDto })
  @ApiProblem(400, 401, 403, 404, 409, 412, 422)
  async draft(
    @Param() p: ReviewItemIdParamDto,
    @Headers('if-match') ifMatch: string | undefined,
    @Body() body: ReviewDraftRequestDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<ReviewItemDto> {
    return this.out(res, await this.review.saveDraft(p.id, ifMatch, body));
  }

  @Post(':id/reclassify')
  @HttpCode(200)
  @Audited('review.reclassified')
  @ApiOperation({ operationId: 'reclassifyReviewItem', summary: 'Choose another template: the proposal is extracted again from the page words and the draft is cleared' })
  @ZodResponse({ status: 200, type: ReviewItemDto })
  @ApiProblem(400, 401, 403, 404, 409)
  async reclassify(@Param() p: ReviewItemIdParamDto, @Body() body: ReviewReclassifyRequestDto, @Res({ passthrough: true }) res: Response): Promise<ReviewItemDto> {
    return this.out(res, await this.review.reclassify(p.id, body.templateId));
  }

  @Post(':id/capture')
  @HttpCode(200)
  @Audited('review.captured')
  @ApiOperation({
    operationId: 'captureReviewValue',
    summary: 'Click-to-capture: the word under a point (x, y) or the words inside a box (x, y, w, h) of a page, typed for a field. Coordinates are 0..1 of the page, top-left origin, like the OCR word boxes. Nothing is saved: put the value in the draft',
  })
  @ZodResponse({ status: 200, type: ReviewCaptureResultDto })
  @ApiProblem(400, 401, 403, 404, 409)
  capture(@Param() p: ReviewItemIdParamDto, @Body() body: ReviewCaptureRequestDto): Promise<ReviewCaptureResultDto> {
    return this.review.capture(p.id, body);
  }

  @Post(':id/submit')
  @HttpCode(200)
  @Audited('review.submitted')
  @ApiOperation({ operationId: 'submitReviewItem', summary: 'Resolve: the values (body over draft over proposal) are checked, then the job resumes at validate and files the document. 422 METADATA_INVALID lists the fields that still fail' })
  @ZodResponse({ status: 200, type: ReviewItemDto })
  @ApiProblem(400, 401, 403, 404, 409, 422)
  async submit(@Param() p: ReviewItemIdParamDto, @Body() body: ReviewSubmitRequestDto, @Res({ passthrough: true }) res: Response): Promise<ReviewItemDto> {
    return this.out(res, await this.review.submit(p.id, body));
  }

  @Post(':id/reject')
  @HttpCode(200)
  @Audited('review.rejected')
  @ApiOperation({ operationId: 'rejectReviewItem', summary: 'Reject: the ingest job is cancelled and the document is marked failed (REVIEW_REJECTED); the original is kept' })
  @ZodResponse({ status: 200, type: ReviewItemDto })
  @ApiProblem(400, 401, 403, 404, 409)
  async reject(@Param() p: ReviewItemIdParamDto, @Body() body: ReviewRejectRequestDto, @Res({ passthrough: true }) res: Response): Promise<ReviewItemDto> {
    return this.out(res, await this.review.reject(p.id, body));
  }
}
