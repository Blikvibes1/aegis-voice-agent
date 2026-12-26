import { readdir, readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { getTenantId } from "./tenant.js";
import { parse as parseYaml } from "yaml";
import { resolvePath } from "../config/env.js";

const ROOT = path.resolve(process.cwd(), "prompts");
const OUT = path.resolve(process.cwd(), "dist/system-prompt.md");

async function walk(dir: string): Promise<string[]> {
  const ents = await readdir(dir, { withFileTypes: true });
  ents.sort((a, b) => a.name.localeCompare(b.name));
  const files: string[] = [];
  for (const e of ents) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) files.push(...(await walk(p)));
    else if (e.name.endsWith(".md")) files.push(p);
  }
  return files;
}

function flatten(obj: unknown, prefix = ""): Record<string, string> {
  const out: Record<string, string> = {};
  if (obj === null || obj === undefined) return out;
  if (typeof obj !== "object") {
    out[prefix] = String(obj);
    return out;
  }
  if (Array.isArray(obj)) {
    out[prefix] = obj
      .map((v) => (typeof v === "object" ? JSON.stringify(v) : String(v)))
      .join("; ");
    obj.forEach((v, i) => Object.assign(out, flatten(v, `${prefix}[${i}]`)));
    return out;
  }
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v !== null && typeof v === "object" && !Array.isArray(v)) {
      Object.assign(out, flatten(v, key));
    } else if (Array.isArray(v)) {
      out[key] = v
        .map((x) => (typeof x === "object" ? JSON.stringify(x) : String(x)))
        .join("; ");
      v.forEach((x, i) => Object.assign(out, flatten(x, `${key}[${i}]`)));
    } else {
      out[key] = String(v ?? "");
    }
  }
  return out;
}

function interpolate(text: string, vars: Record<string, string>): string {
  return text.replace(/\{([a-zA-Z0-9_.[\]]+)\}/g, (match, key: string) => {
    if (key in vars) return vars[key];
    return match;
  });
}

export async function loadBusinessRaw(): Promise<Record<string, unknown>> {
  const tenantPath = resolvePath(`./config/tenants/${getTenantId()}.yaml`);
  try {
    const tenantRaw = await readFile(tenantPath, "utf8");
    return parseYaml(tenantRaw) as Record<string, unknown>;
  } catch {
    const businessPath = resolvePath(
      process.env.BUSINESS_CONFIG_PATH || "./config/business.yaml"
    );
    const raw = await readFile(businessPath, "utf8");
    return parseYaml(raw) as Record<string, unknown>;
  }
}

export async function composePrompts(opts?: {
  injectBusiness?: boolean;
  writeDist?: boolean;
}): Promise<string> {
  const inject = opts?.injectBusiness !== false;
  const writeDist = opts?.writeDist !== false;
  const files = await walk(ROOT);
  let vars: Record<string, string> = {};
  let business: Record<string, unknown> | null = null;

  if (inject) {
    business = await loadBusinessRaw();
    vars = flatten(business);
  }

  const chunks: string[] = [];
  for (const f of files) {
    const rel = path.relative(ROOT, f);
    let body = await readFile(f, "utf8");
    if (inject) body = interpolate(body, vars);
    chunks.push(`\n\n<!-- ${rel} -->\n\n${body.trim()}`);
  }

  if (inject && business) {
    chunks.push(
      `\n\n<!-- config/business.yaml (injected) -->\n\n# LIVE BUSINESS CONFIG\n\n\`\`\`json\n${JSON.stringify(business, null, 2)}\n\`\`\`\n`
    );
  }

  const banner =
    "<!-- AEGIS composed system prompt. Source of truth is /prompts. Do not edit dist. -->\n";
  const out = banner + chunks.join("\n");

  if (writeDist) {
    await mkdir(path.dirname(OUT), { recursive: true });
    await writeFile(OUT, out, "utf8");
  }
  return out;
}

const entry = process.argv[1] || "";
const isMain =
  entry.endsWith("compose-prompts.ts") || entry.endsWith("compose-prompts.js");

if (isMain) {
  process.env.OPENAI_API_KEY =
    process.env.OPENAI_API_KEY || "compose-only-placeholder";
  composePrompts()
    .then((s) => console.log(`Wrote ${OUT} (${s.length} chars)`))
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}

