import { Module } from '@nestjs/common';
import { AuthorizationService } from './authorization.service.js';
import { SessionsService } from './sessions.service.js';
import { UsersService } from './users.service.js';

/** IAM context: users (JIT), BFF sessions, authorization v0 (T1.02). */
@Module({
  providers: [UsersService, SessionsService, AuthorizationService],
  exports: [UsersService, SessionsService, AuthorizationService],
})
export class IamModule {}
