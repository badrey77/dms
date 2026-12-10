import type { z } from 'zod';
import { EVENT_TYPE_RE } from './envelope.js';

export interface EventDefinition<TType extends string = string, P extends z.ZodType = z.ZodType> {
  type: TType;
  version: number;
  aggregateType: string;
  /** Platform events (no tenant) are the exception (D-34). */
  platform?: boolean;
  payload: P;
}

export function defineEvent<TType extends string, P extends z.ZodType>(
  def: EventDefinition<TType, P>,
): EventDefinition<TType, P> {
  if (!EVENT_TYPE_RE.test(def.type))
    throw new Error(`Bad event type "${def.type}" (expected <aggregate>.<event_snake_case>)`);
  return def;
}
