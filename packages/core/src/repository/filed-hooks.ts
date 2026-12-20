import { Injectable } from '@nestjs/common';
import type { Tx } from '@dms/db';

/**
 * Runs in the transaction that files a document (`processing | review → filed`). A hook returns true when it moved the
 * document on (the workflow auto-start sets `in_workflow`); when none does, filing continues `filed → active` (D-10).
 */
export type DocumentFiledHook = (trx: Tx, documentId: string) => Promise<boolean>;

/** Late-bound so the repository context does not depend on the workflow context (which depends on it). */
@Injectable()
export class DocumentFiledHooks {
  readonly #hooks: DocumentFiledHook[] = [];

  register(hook: DocumentFiledHook): void {
    this.#hooks.push(hook);
  }

  async run(trx: Tx, documentId: string): Promise<boolean> {
    for (const h of this.#hooks) if (await h(trx, documentId)) return true;
    return false;
  }
}
