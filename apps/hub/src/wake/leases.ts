// Lease-capable store extension. The v1 Store interface stays frozen; the
// additive StoreLeases contract lives in shared next to it, both store
// implementations implement it, and the dispatcher requires it. Every
// finalize is fenced by the lease id so a stale worker can never overwrite
// a newer owner's outcome.

import type { Store, StoreLeases } from "@agentglue/shared";

export type LeaseStore = Store & StoreLeases;

export function isLeaseStore(store: Store): store is LeaseStore {
  return typeof (store as Partial<LeaseStore>).claimOutboxLease === "function";
}
