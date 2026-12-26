import { getStaff } from "./business.js";
import { audit } from "../db/audit.js";
import { logger } from "../lib/logger.js";

export function transferCall(params: {
  staff_id: string;
  summary: string;
}):
  | { ok: false; error: string } {
  const staff = getStaff(params.staff_id);
  if (!staff) return { ok: false, error: "unknown_staff" };
  if (!staff.transferable) return { ok: false, error: "staff_not_transferable" };

  // A request is not a completed handoff. Provider-specific dial/transfer
  // actions are not wired yet, so report this honestly instead of claiming
  // the caller was connected to a human.
  audit("call.transfer.requested", {
    staff_id: staff.id,
    summary: params.summary.slice(0, 500),
  });
  logger.warn("human handoff unavailable for configured provider", { staff_id: staff.id });
  return { ok: false, error: "provider_handoff_not_implemented" };
}
export function endCall(params: { reason: string }): {
  ok: true;
  ended: true;
  reason: string;
} {
  audit("call.end", { reason: params.reason.slice(0, 200) });
  return { ok: true, ended: true, reason: params.reason };
}
