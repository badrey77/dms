import { Module } from '@nestjs/common';
import { SessionsService } from './sessions.service.js';
import { UsersService } from './users.service.js';

/** IAM context, Phase 0 slice: users (JIT) and BFF sessions. */
@Module({
  providers: [UsersService, SessionsService],
  exports: [UsersService, SessionsService],
})
export class IamModule {}
