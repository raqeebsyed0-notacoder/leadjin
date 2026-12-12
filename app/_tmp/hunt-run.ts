// Re-pointed in L0.6: the absolute import into the sibling fix-phase2 worktree
// dragged that tree's server.ts copy into this repo's typecheck, and cannot
// resolve on CI at all. Use this repo's own pipeline.
import { runLeadDiscovery } from "../src/services/leadDiscoveryPipeline.js";
import Database from "better-sqlite3";

async function main() {
  const dbPath = process.env.DATABASE_PATH || "/tmp/lj-repro.db";
  const r = await runLeadDiscovery({
    targetIndustry: "Real Estate & Property Development",
    userServices: "",
    geography: ["Riyadh"],
    limit: 5,
  });

  const db = new Database(dbPath);
  const vcount = (db.prepare("SELECT COUNT(*) c FROM verification_records").get() as any).c;
  const contacts = (r.leads as any[]).concat(r.blocked ?? []).filter((x) => x.source_engine === "contact-harvest");
  const withEmail = contacts.filter((x) => (x.email || "").trim().length > 0);
  const verified = contacts.filter((x) => x.email_verified === 1 || x.email_verified === true);

  console.log(JSON.stringify({
    lead_count: r.leads.length,
    blocked_count: r.blocked?.length ?? 0,
    contact_rows: contacts.length,
    contact_rows_with_email: withEmail.length,
    contact_rows_email_verified: verified.length,
    verification_records_rows: vcount,
    engines_used: r.engines_used,
    errors_tail: r.errors.slice(-8),
  }, null, 1));

  console.log("\n-- blocked detail --");
  for (const b of (r.blocked ?? []) as any[]) {
    console.log([b.source_engine, b.lead_id, (b.name || "").slice(0, 24), (b.email || "").slice(0, 40),
      "missing=" + JSON.stringify(b.missing_provenance), "fs=" + JSON.stringify(b.field_sources),
      "reasons=" + JSON.stringify((b.provenance_reasons ?? []).slice(0, 8)),
      "blocks=" + JSON.stringify(b.block_reasons)].join(" | "));
  }
  console.log("\n-- shipped --");
  for (const l of r.leads as any[]) {
    console.log([l.lead_id, (l.name || "").slice(0, 24), (l.email || "").slice(0, 40), l.verified_real, l.email_verified].join(" | "));
  }
  const rows = db.prepare("SELECT id, lead_id, email, status, method, evidence_json, source_url, checked_at FROM verification_records ORDER BY id").all() as any[];
  console.log(`\n-- verification_records (${rows.length}) --`);
  for (const x of rows) console.log(JSON.stringify(x));
}

main().catch((e) => { console.error(e); process.exit(1); });