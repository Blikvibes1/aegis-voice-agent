import { getStaff } from "./business.js";
import { audit } from "../db/audit.js";
import { logger } from "../lib/logger.js";

export function transferCall(params: {
  staff_id: string;
  summary: string;
}):
  | { ok: true; transferred: true; staff_id: string; staff_name: string; summary: string }
  | { ok: false; error: string } {
  const staff = getStaff(params.staff_id);
  if (!staff) return { ok: false, error: "unknown_staff" };
  if (!staff.transferable) return { ok: false, error: "staff_not_transferable" };

  audit("call.transfer", {
    staff_id: staff.id,
    summary: params.summary.slice(0, 500),
  });
  logger.info("transfer requested", { staff_id: staff.id });

  return {
    ok: true,
    transferred: true,
    staff_id: staff.id,
    staff_name: staff.name,
    summary: params.summary,
  };
}

export function endCall(params: { reason: string }): {
  ok: true;
  ended: true;
  reason: string;
} {
  audit("call.end", { reason: params.reason.slice(0, 200) });
  return { ok: true, ended: true, reason: params.reason };
}
