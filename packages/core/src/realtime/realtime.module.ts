import { Module } from '@nestjs/common';
import { IamModule } from '../iam/iam.module.js';
import { RealtimeHub } from './realtime.hub.js';
import { RealtimeNotifier } from './realtime.notifier.js';

/** Realtime context (T8.01): the `realtime` outbox consumer (worker) and the SSE fan-out hub (API replicas). */
@Module({ imports: [IamModule], providers: [RealtimeNotifier, RealtimeHub], exports: [RealtimeNotifier, RealtimeHub] })
export class RealtimeModule {}
