import { z } from 'zod';

/** Right names on the wire (D-16), in bit order (bit i = 1 << i, see @dms/domain/rights). */
export const RIGHT_NAMES = [
  'readMeta',
  'readContent',
  'download',
  'annotate',
  'editMeta',
  'editContent',
  'create',
  'delete',
  'manageAcl',
  'viewUnredacted',
  'redact',
  'startWorkflow',
  'manageRecords',
] as const;
export const RightSchema = z.enum(RIGHT_NAMES);
export type Right = z.infer<typeof RightSchema>;

/** The caller's effective rights on a folder or document (D-16). */
export const RightsSchema = z.array(RightSchema);
