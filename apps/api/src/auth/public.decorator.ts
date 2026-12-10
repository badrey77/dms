import { SetMetadata } from '@nestjs/common';

export const IS_PUBLIC = 'dms:isPublic';

/** Route needs no principal (health, BFF login endpoints, session probe). */
export const Public = () => SetMetadata(IS_PUBLIC, true);
