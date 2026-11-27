import { AsyncLocalStorage } from "node:async_hooks";

type TenantStore = { tenantId: string };

const storage = new AsyncLocalStorage<TenantStore>();

let defaultTenant = process.env.TENANT_ID || "northline";

export function setDefaultTenant(id: string): void {
  defaultTenant = id;
}

/** Override tenant for the current async context (or default if none). */
export function setTenantId(id: string): void {
  const store = storage.getStore();
  if (store) {
    store.tenantId = id;
  } else {
    defaultTenant = id;
  }
}

export function getTenantId(): string {
  return storage.getStore()?.tenantId ?? defaultTenant;
}

export function runWithTenant<T>(tenantId: string, fn: () => T): T {
  return storage.run({ tenantId }, fn);
}

export async function runWithTenantAsync<T>(
  tenantId: string,
  fn: () => Promise<T>
): Promise<T> {
  return storage.run({ tenantId }, fn);
}
