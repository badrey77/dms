/**
 * In-process dedupe of `document.viewed` (D-11): one row per (tenant, user, document, version) per window.
 * Any other audited action on the document bumps its generation, so a view after a check-in, a rename, a
 * checkout… is recorded again (the activity tab then reads naturally). Bounded LRU; per API instance.
 */
export class ViewDedupe {
  readonly #seen = new Map<string, { at: number; gen: number }>();
  readonly #gen = new Map<string, number>();

  constructor(
    private readonly windowMs: number,
    private readonly maxEntries = 20_000,
    private readonly now: () => number = Date.now,
  ) {}

  /** Something other than a view happened to the document. */
  touch(tenantId: string, documentId: string): void {
    const k = `${tenantId}:${documentId}`;
    this.#gen.delete(k);
    this.#gen.set(k, (this.#gen.get(k) ?? 0) + 1);
    this.#trim(this.#gen);
  }

  shouldRecord(tenantId: string, userId: string, documentId: string, versionNo: number | null): boolean {
    const gen = this.#gen.get(`${tenantId}:${documentId}`) ?? 0;
    const key = `${tenantId}:${userId}:${documentId}:${versionNo ?? 'current'}`;
    const prev = this.#seen.get(key);
    const t = this.now();
    if (prev && prev.gen === gen && t - prev.at < this.windowMs) return false;
    this.#seen.delete(key);
    this.#seen.set(key, { at: t, gen });
    this.#trim(this.#seen);
    return true;
  }

  #trim(m: Map<string, unknown>): void {
    while (m.size > this.maxEntries) {
      const oldest = m.keys().next().value;
      if (oldest === undefined) break;
      m.delete(oldest);
    }
  }
}
