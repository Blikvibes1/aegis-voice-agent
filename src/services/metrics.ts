import { getDb } from "../db/client.js";
import { getTenantId } from "../lib/tenant.js";

export type MetricsSnapshot = {
  tenant_id: string;
  generated_at: string;
  window_days: number;
  appointments: {
    booked: number;
    canceled: number;
    completed: number;
    no_show: number;
    upcoming: number;
  };
  rates: {
    no_show_rate: number | null;
    cancel_rate: number | null;
  };
  crm: {
    outcomes: Record<string, number>;
    total_events: number;
  };
  messaging: {
    sms_sent: number;
    email_sent: number;
    reminders_sent: number;
  };
  calls: {
    transfers: number;
    ends: number;
  };
  avg_tools_hint: string;
};

function countWhere(sql: string, ...args: unknown[]): number {
  const row = getDb().prepare(sql).get(...(args as never[])) as { n: number } | undefined;
  return Number(row?.n ?? 0);
}

export function getMetrics(windowDays = 30): MetricsSnapshot {
  const tenant = getTenantId();
  const since = new Date(
    Date.now() - windowDays * 24 * 3600_000
  ).toISOString();
  const now = new Date().toISOString();

  const booked = countWhere(
    `SELECT COUNT(*) as n FROM appointments WHERE tenant_id = ? AND status IN ('booked', 'confirmed') AND created_at >= ?`,
    tenant,
    since
  );
  const canceled = countWhere(
    `SELECT COUNT(*) as n FROM appointments WHERE tenant_id = ? AND status = 'canceled' AND updated_at >= ?`,
    tenant,
    since
  );
  const completed = countWhere(
    `SELECT COUNT(*) as n FROM appointments WHERE tenant_id = ? AND status = 'completed' AND updated_at >= ?`,
    tenant,
    since
  );
  const noShow = countWhere(
    `SELECT COUNT(*) as n FROM appointments WHERE tenant_id = ? AND status = 'no_show' AND updated_at >= ?`,
    tenant,
    since
  );
  const upcoming = countWhere(
    `SELECT COUNT(*) as n FROM appointments WHERE tenant_id = ? AND status IN ('booked', 'confirmed') AND start_iso >= ?`,
    tenant,
    now
  );

  const settled = completed + noShow;
  const noShowRate = settled > 0 ? noShow / settled : null;
  const terminal = booked + canceled + completed + noShow;
  const cancelRate = terminal > 0 ? canceled / terminal : null;

  const outcomeRows = getDb()
    .prepare(
      `SELECT outcome, COUNT(*) as n FROM crm_events
       WHERE tenant_id = ? AND created_at >= ?
       GROUP BY outcome`
    )
    .all(tenant, since) as Array<{ outcome: string; n: number }>;
  const outcomes: Record<string, number> = {};
  let totalEvents = 0;
  for (const r of outcomeRows) {
    outcomes[r.outcome] = Number(r.n);
    totalEvents += Number(r.n);
  }

  const smsSent = countWhere(
    `SELECT COUNT(*) as n FROM audit_log WHERE tenant_id = ? AND action = 'messaging.sms_sent' AND created_at >= ?`,
    tenant,
    since
  );
  const emailSent = countWhere(
    `SELECT COUNT(*) as n FROM audit_log WHERE tenant_id = ? AND action = 'messaging.email_sent' AND created_at >= ?`,
    tenant,
    since
  );
  const reminders = countWhere(
    `SELECT COUNT(*) as n FROM audit_log WHERE tenant_id = ? AND action = 'job.reminder_sent' AND created_at >= ?`,
    tenant,
    since
  );
  const transfers = countWhere(
    `SELECT COUNT(*) as n FROM audit_log WHERE tenant_id = ? AND action = 'call.transfer.requested' AND created_at >= ?`,
    tenant,
    since
  );
  const ends = countWhere(
    `SELECT COUNT(*) as n FROM audit_log WHERE tenant_id = ? AND action = 'call.end' AND created_at >= ?`,
    tenant,
    since
  );

  return {
    tenant_id: tenant,
    generated_at: now,
    window_days: windowDays,
    appointments: {
      booked,
      canceled,
      completed,
      no_show: noShow,
      upcoming,
    },
    rates: {
      no_show_rate: noShowRate,
      cancel_rate: cancelRate,
    },
    crm: { outcomes, total_events: totalEvents },
    messaging: {
      sms_sent: smsSent,
      email_sent: emailSent,
      reminders_sent: reminders,
    },
    calls: { transfers, ends },
    avg_tools_hint:
      "Tool-per-call averages come from session meta in live telephony; enable session logging for finer grain.",
  };
}
