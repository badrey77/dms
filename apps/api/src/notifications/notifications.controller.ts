import { Body, Controller, Get, HttpCode, Param, Post, Put, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ZodResponse, createZodDto } from 'nestjs-zod';
import {
  ListNotificationsQuery,
  Notification,
  NotificationIdParam,
  NotificationPage,
  NotificationSettings,
  ReadAllNotificationsResponse,
  UpdateNotificationSettingsRequest,
} from '@dms/contracts';
import { NotificationsService } from '@dms/core';
import { Audited } from '../http/audited.js';
import { ApiProblem } from '../http/openapi.decorators.js';
import { API_V1 } from '../http/routes.js';

class ListNotificationsQueryDto extends createZodDto(ListNotificationsQuery) {}
class NotificationPageDto extends createZodDto(NotificationPage) {}
class NotificationDto extends createZodDto(Notification) {}
class NotificationIdParamDto extends createZodDto(NotificationIdParam) {}
class ReadAllDto extends createZodDto(ReadAllNotificationsResponse) {}
class NotificationSettingsDto extends createZodDto(NotificationSettings) {}
class UpdateNotificationSettingsRequestDto extends createZodDto(UpdateNotificationSettingsRequest) {}

/** The signed-in user's notifications (T13.02): the bell, mark read, and per-event email settings. Always the caller's own. */
@ApiTags('notifications')
@Controller(API_V1)
export class NotificationsController {
  constructor(private readonly notifications: NotificationsService) {}

  @Get('notifications')
  @ApiOperation({ operationId: 'listNotifications', summary: 'My notifications, newest first, with the unread count (the bell badge). `unread=true` filters; deep links are in `link` (/tasks/{id}, /documents/{id})' })
  @ZodResponse({ status: 200, type: NotificationPageDto })
  @ApiProblem(400, 401)
  list(@Query() q: ListNotificationsQueryDto): Promise<NotificationPageDto> {
    return this.notifications.list(q);
  }

  @Post('notifications/read-all')
  @HttpCode(200)
  @Audited('notification.read_all', { by: 'interceptor' })
  @ApiOperation({ operationId: 'readAllNotifications', summary: 'Mark all my notifications read' })
  @ZodResponse({ status: 200, type: ReadAllDto })
  @ApiProblem(401)
  readAll(): Promise<ReadAllDto> {
    return this.notifications.readAll();
  }

  @Post('notifications/:id/read')
  @HttpCode(200)
  @Audited('notification.read', { by: 'interceptor' })
  @ApiOperation({ operationId: 'readNotification', summary: 'Mark one of my notifications read (idempotent); 404 for anybody else\'s' })
  @ZodResponse({ status: 200, type: NotificationDto })
  @ApiProblem(401, 404)
  read(@Param() p: NotificationIdParamDto): Promise<NotificationDto> {
    return this.notifications.markRead(p.id);
  }

  @Get('me/notification-settings')
  @ApiOperation({ operationId: 'getNotificationSettings', summary: 'My email preference per event type (default on); the in-app bell always receives them' })
  @ZodResponse({ status: 200, type: NotificationSettingsDto })
  @ApiProblem(401)
  settings(): Promise<NotificationSettingsDto> {
    return this.notifications.settings();
  }

  @Put('me/notification-settings')
  @Audited('notification_settings.updated', { by: 'interceptor' })
  @ApiOperation({ operationId: 'updateNotificationSettings', summary: 'Set the email preference of the given event types; others keep theirs. Answers with all settings' })
  @ZodResponse({ status: 200, type: NotificationSettingsDto })
  @ApiProblem(400, 401)
  updateSettings(@Body() body: UpdateNotificationSettingsRequestDto): Promise<NotificationSettingsDto> {
    return this.notifications.updateSettings(body);
  }
}
