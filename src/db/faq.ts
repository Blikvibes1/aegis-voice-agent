import { getDb, nowIso, newId } from "./client.js";
import { getTenantId } from "../lib/tenant.js";

export type FaqEntry = {
  id: string;
  tenant_id: string;
  question: string;
  answer: string;
  tags: string[];
  language: string;
  active: number;
  created_at: string;
  updated_at: string;
};

type Row = Omit<FaqEntry, "tags"> & { tags: string };

function map(r: Row): FaqEntry {
  let tags: string[] = [];
  try {
    tags = JSON.parse(r.tags);
  } catch {
    tags = [];
  }
  return { ...r, tags };
}

export function upsertFaq(input: {
  id?: string;
  question: string;
  answer: string;
  tags?: string[];
  language?: string;
  active?: boolean;
}): FaqEntry {
  const ts = nowIso();
  const tenant = getTenantId();
  if (input.id) {
    getDb()
      .prepare(
        `UPDATE faq_entries SET question = ?, answer = ?, tags = ?, language = ?,
         active = ?, updated_at = ? WHERE id = ? AND tenant_id = ?`
      )
      .run(
        input.question,
        input.answer,
        JSON.stringify(input.tags ?? []),
        input.language ?? "en",
        input.active === false ? 0 : 1,
        ts,
        input.id,
        tenant
      );
    return getFaq(input.id)!;
  }
  const id = newId("faq");
  getDb()
    .prepare(
      `INSERT INTO faq_entries
       (id, tenant_id, question, answer, tags, language, active, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      tenant,
      input.question,
      input.answer,
      JSON.stringify(input.tags ?? []),
      input.language ?? "en",
      input.active === false ? 0 : 1,
      ts,
      ts
    );
  return getFaq(id)!;
}

export function getFaq(id: string): FaqEntry | null {
  const row = getDb()
    .prepare("SELECT * FROM faq_entries WHERE id = ? AND tenant_id = ?")
    .get(id, getTenantId()) as Row | undefined;
  return row ? map(row) : null;
}

export function listFaq(language = "en"): FaqEntry[] {
  return (
    getDb()
      .prepare(
        `SELECT * FROM faq_entries WHERE tenant_id = ? AND active = 1
         AND (language = ? OR language = 'all')
         ORDER BY question ASC`
      )
      .all(getTenantId(), language) as Row[]
  ).map(map);
}

/** Simple keyword score over question + tags + answer */
export function searchFaq(
  query: string,
  language = "en",
  limit = 5
): Array<FaqEntry & { score: number }> {
  const terms = query
    .toLowerCase()
    .split(/\W+/)
    .filter((t) => t.length > 2);
  const all = listFaq(language);
  const scored = all
    .map((e) => {
      const hay = `${e.question} ${e.answer} ${e.tags.join(" ")}`.toLowerCase();
      let score = 0;
      for (const t of terms) {
        if (hay.includes(t)) score += 1;
      }
      return { ...e, score };
    })
    .filter((e) => e.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
  return scored;
}

export function seedFaqFromConfig(
  entries: Array<{ question: string; answer: string; tags?: string[]; language?: string }>
): number {
  let n = 0;
  for (const e of entries) {
    upsertFaq(e);
    n += 1;
  }
  return n;
}
