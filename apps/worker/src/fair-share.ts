/**
 * In-flight counters per tenant (T7.21). `tryAcquire` takes a slot when the tenant is under its cap and returns the
 * release function; null when the tenant already has `cap` jobs running. In-process only: across replicas the
 * pg-boss group concurrency (a fixed ceiling) bounds the total.
 */
export class FairShare {
  readonly #inFlight = new Map<string, number>();

  tryAcquire(tenantId: string, cap: number): (() => void) | null {
    const n = this.#inFlight.get(tenantId) ?? 0;
    if (n >= Math.max(1, cap)) return null;
    this.#inFlight.set(tenantId, n + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (this.#inFlight.get(tenantId) ?? 1) - 1;
      if (left <= 0) this.#inFlight.delete(tenantId);
      else this.#inFlight.set(tenantId, left);
    };
  }

  inFlight(tenantId: string): number {
    return this.#inFlight.get(tenantId) ?? 0;
  }
}
