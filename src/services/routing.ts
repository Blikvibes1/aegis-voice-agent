import { loadBusiness } from "./business.js";

export type StaffMember = {
  id: string;
  name: string;
  transferable?: boolean;
  phone?: string;
  services?: string[];
  languages?: string[];
  locations?: string[];
  vip_only?: boolean;
};

export type LocationDef = {
  id: string;
  name: string;
  phone?: string;
  timezone?: string;
  hours?: Record<string, string>;
  address?: string;
};

/** Resolve transfer target from staff id, service, language, VIP */
export function resolveTransferTarget(params: {
  staff_id?: string;
  service_id?: string;
  language?: string;
  vip?: boolean;
  location_id?: string;
}): { ok: true; staff: StaffMember } | { ok: false; error: string } {
  const business = loadBusiness() as ReturnType<typeof loadBusiness> & {
    staff?: StaffMember[];
    locations?: LocationDef[];
    routing?: {
      default_staff_id?: string;
      by_service?: Record<string, string>;
      by_language?: Record<string, string>;
    };
  };
  const staff = (business.staff || []) as StaffMember[];
  if (!staff.length) return { ok: false, error: "no_staff_configured" };

  if (params.staff_id) {
    const s = staff.find((x) => x.id === params.staff_id && x.transferable !== false);
    if (s) return { ok: true, staff: s };
    return { ok: false, error: "staff_not_found" };
  }

  const routing = business.routing;
  if (params.language && routing?.by_language?.[params.language]) {
    const s = staff.find((x) => x.id === routing.by_language![params.language!]);
    if (s) return { ok: true, staff: s };
  }
  if (params.service_id && routing?.by_service?.[params.service_id]) {
    const s = staff.find((x) => x.id === routing.by_service![params.service_id!]);
    if (s) return { ok: true, staff: s };
  }
  if (params.vip) {
    const vip = staff.find((x) => x.vip_only && x.transferable !== false);
    if (vip) return { ok: true, staff: vip };
  }
  if (params.location_id) {
    const loc = staff.find(
      (x) =>
        x.transferable !== false &&
        (!x.locations || x.locations.includes(params.location_id!))
    );
    if (loc) return { ok: true, staff: loc };
  }
  if (routing?.default_staff_id) {
    const s = staff.find((x) => x.id === routing.default_staff_id);
    if (s) return { ok: true, staff: s };
  }
  const any = staff.find((x) => x.transferable !== false) || staff[0];
  return { ok: true, staff: any! };
}

export function listLocations(): LocationDef[] {
  const business = loadBusiness() as ReturnType<typeof loadBusiness> & {
    locations?: LocationDef[];
  };
  return business.locations || [];
}

export function getLocation(id: string): LocationDef | null {
  return listLocations().find((l) => l.id === id) ?? null;
}
