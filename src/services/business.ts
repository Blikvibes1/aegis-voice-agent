import { readFileSync, existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { getEnv, resolvePath } from "../config/env.js";
import { getTenantId } from "../lib/tenant.js";

export type ServiceDef = {
  id: string;
  name: string;
  duration_min: number;
  buffer_min: number;
  margin: string;
};

export type BusinessConfig = {
  business: {
    name: string;
    spoken_name: string;
    vertical: string;
    timezone: string;
    phone: string;
    website: string;
    hours: Record<string, string>;
    greeting: string;
  };
  agent: {
    spoken_name: string;
    voice_id: string;
  };
  compliance: {
    recording_notice: boolean;
    tcpa: boolean;
    phi: boolean;
  };
  policy: {
    reschedule_hours: number;
    hold_minutes: number;
    allow_squeeze: boolean;
    deposit_required: boolean;
    price_match: boolean;
  };
  differentiators: string[];
  disqualifiers: string[];
  insurance_flow: string;
  promos: unknown[];
  referrals: Array<{ name: string; phone: string }>;
  services: ServiceDef[];
  urgent_rules: string[];
  staff: Array<{ id: string; name: string; transferable: boolean }>;
};

const cache = new Map<string, BusinessConfig>();

function tenantConfigPath(tenantId: string): string {
  if (!/^[a-zA-Z0-9_-]+$/.test(tenantId)) {
    throw new Error("Invalid tenant identifier");
  }
  const tenantsDir = resolvePath("./config/tenants");
  const yamlCandidate = path.join(tenantsDir, `${tenantId}.yaml`);
  if (existsSync(yamlCandidate)) return yamlCandidate;
  const ymlCandidate = path.join(tenantsDir, `${tenantId}.yml`);
  if (existsSync(ymlCandidate)) return ymlCandidate;
  // Fallback to legacy single-file config
  return resolvePath(getEnv().BUSINESS_CONFIG_PATH);
}

export function loadBusiness(force = false): BusinessConfig {
  const tenantId = getTenantId();
  if (!force && cache.has(tenantId)) return cache.get(tenantId)!;

  const configPath = tenantConfigPath(tenantId);
  if (!existsSync(configPath)) {
    throw new Error(`Business config not found for tenant "${tenantId}" at ${configPath}`);
  }
  const raw = readFileSync(configPath, "utf8");
  const data = parseYaml(raw) as BusinessConfig;

  if (!data?.business?.name || !Array.isArray(data.services)) {
    throw new Error(`Invalid business config at ${configPath}`);
  }
  if (!data.business.timezone) {
    data.business.timezone = "UTC";
  }

  cache.set(tenantId, data);
  return data;
}

export function listTenantIds(): string[] {
  const dir = resolvePath("./config/tenants");
  if (!existsSync(dir)) return [getTenantId()];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".yaml") || f.endsWith(".yml"))
    .map((f) => f.replace(/\.ya?ml$/, ""));
}

export function getService(serviceId: string): ServiceDef | undefined {
  return loadBusiness().services.find((s) => s.id === serviceId);
}

export function listServices(): ServiceDef[] {
  return [...loadBusiness().services];
}

export function getStaff(staffId: string) {
  return loadBusiness().staff.find((s) => s.id === staffId);
}

export function clearBusinessCache(): void {
  cache.clear();
}
