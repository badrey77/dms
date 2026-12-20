import { Body, Controller, Get, Headers, HttpCode, Param, Post, Query, Res } from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { ZodResponse, createZodDto } from 'nestjs-zod';
import { AddTaskCommentRequest, CompleteTaskRequest, ListTasksQuery, TaskComment, TaskDetail, TaskIdParam, TaskPage, toETag } from '@dms/contracts';
import { TasksService, type TaskResult } from '@dms/core';
import { Audited } from '../http/audited.js';
import { ApiProblem } from '../http/openapi.decorators.js';
import { API_V1 } from '../http/routes.js';

class ListTasksQueryDto extends createZodDto(ListTasksQuery) {}
class TaskPageDto extends createZodDto(TaskPage) {}
class TaskDetailDto extends createZodDto(TaskDetail) {}
class TaskIdParamDto extends createZodDto(TaskIdParam) {}
class CompleteTaskRequestDto extends createZodDto(CompleteTaskRequest) {}
class AddTaskCommentRequestDto extends createZodDto(AddTaskCommentRequest) {}
class TaskCommentDto extends createZodDto(TaskComment) {}

const IF_MATCH = { name: 'If-Match', required: false, description: 'ETag of the task, W/"<rowVersion>"; checked when sent' };

/**
 * Tasks (T12.04, D-24). A task is visible to users who can read its document; everything else is 404 (other workspaces included).
 * Completing needs an assignment: the user, a member of the group or a holder of the role; a claimed task only its claimer.
 */
@ApiTags('workflow')
@Controller(`${API_V1}/tasks`)
export class TasksController {
  constructor(private readonly tasks: TasksService) {}

  private out(res: Response, r: TaskResult<TaskDetailDto>): TaskDetailDto {
    res.setHeader('ETag', toETag(r.etag));
    return r.item;
  }

  @Get()
  @ApiOperation({
    operationId: 'listTasks',
    summary: 'Tasks, due first. `view=mine` (assigned to me or claimed by me, default), `queue` (unclaimed group and role tasks I can claim), `all` (every task on documents I can read); `status` open (default) / completed / all. `counts` are the inbox badges (open mine, open queue, my overdue)',
  })
  @ZodResponse({ status: 200, type: TaskPageDto })
  @ApiProblem(400, 401)
  list(@Query() q: ListTasksQueryDto): Promise<TaskPageDto> {
    return this.tasks.list(q);
  }

  @Get(':id')
  @ApiOperation({ operationId: 'getTask', summary: 'One task with its document summary and metadata, sibling tasks of the step, instance history and comments' })
  @ZodResponse({ status: 200, type: TaskDetailDto })
  @ApiProblem(401, 404)
  async get(@Param() p: TaskIdParamDto, @Res({ passthrough: true }) res: Response): Promise<TaskDetailDto> {
    return this.out(res, await this.tasks.get(p.id));
  }

  @Post(':id/claim')
  @HttpCode(200)
  @Audited('task.claimed')
  @ApiOperation({ operationId: 'claimTask', summary: 'Claim a group or role task you belong to (idempotent for the claimer); 409 TASK_CLAIMED while someone else holds it' })
  @ApiHeader(IF_MATCH)
  @ZodResponse({ status: 200, type: TaskDetailDto })
  @ApiProblem(400, 401, 403, 404, 409, 412)
  async claim(@Param() p: TaskIdParamDto, @Headers('if-match') ifMatch: string | undefined, @Res({ passthrough: true }) res: Response): Promise<TaskDetailDto> {
    return this.out(res, await this.tasks.claim(p.id, ifMatch));
  }

  @Post(':id/release')
  @HttpCode(200)
  @Audited('task.released')
  @ApiOperation({ operationId: 'releaseTask', summary: 'Give up your claim (a no-op when it is unclaimed); 409 TASK_CLAIMED when someone else holds it' })
  @ApiHeader(IF_MATCH)
  @ZodResponse({ status: 200, type: TaskDetailDto })
  @ApiProblem(401, 403, 404, 409, 412)
  async release(@Param() p: TaskIdParamDto, @Headers('if-match') ifMatch: string | undefined, @Res({ passthrough: true }) res: Response): Promise<TaskDetailDto> {
    return this.out(res, await this.tasks.release(p.id, ifMatch));
  }

  @Post(':id/complete')
  @HttpCode(200)
  @Audited('task.completed')
  @ApiOperation({
    operationId: 'completeTask',
    summary: 'Complete the task with one of its outcomes (see `outcomes`); the instance advances in the same transaction. 422 COMMENT_REQUIRED when the outcome needs a comment, 403 TASK_NOT_ELIGIBLE, 409 TASK_CLAIMED / TASK_CLOSED',
  })
  @ApiHeader(IF_MATCH)
  @ZodResponse({ status: 200, type: TaskDetailDto })
  @ApiProblem(400, 401, 403, 404, 409, 412, 422)
  async complete(@Param() p: TaskIdParamDto, @Headers('if-match') ifMatch: string | undefined, @Body() body: CompleteTaskRequestDto, @Res({ passthrough: true }) res: Response): Promise<TaskDetailDto> {
    return this.out(res, await this.tasks.complete(p.id, ifMatch, body));
  }

  @Post(':id/comments')
  @Audited('task.commented')
  @ApiOperation({ operationId: 'addTaskComment', summary: 'Add a comment to the task (anyone who can read the document; open or closed tasks)' })
  @ZodResponse({ status: 201, type: TaskCommentDto })
  @ApiProblem(400, 401, 404)
  addComment(@Param() p: TaskIdParamDto, @Body() body: AddTaskCommentRequestDto): Promise<TaskCommentDto> {
    return this.tasks.addComment(p.id, body);
  }
}
