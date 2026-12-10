import { uuidv7 } from 'uuidv7';
import { z } from 'zod';

/** New primary key: UUIDv7 (time-ordered, index friendly). */
export function newId(): string {
  return uuidv7();
}

export const UuidSchema = z.uuid();
export const IsoDateTimeSchema = z.iso.datetime({ offset: true });
