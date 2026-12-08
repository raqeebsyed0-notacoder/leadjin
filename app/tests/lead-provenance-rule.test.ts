/**
 * Provenance rule — verified_real is set by evidence, never by a model's word.
 *
 * The rule under test (evaluateLeadProvenance, verificationProviders.ts):
 *   a lead is verified_real = 1 only when company, name, email and website
 *   each carry an absolute http(s) URL that THIS RUN fetched, and the email
 *   has a `verified` row in verification_records.
 *
 * Every assertion here is about a gap staying at 0 and being named.
 */
import { describe, it, expect, beforeEach } from "vitest";
import Database from "better-sqlite3";
import {
  evaluateLeadProvenance,
  lookupVerificationRecord,
  recordVerifiedEmail,
  type LeadProvenanceInput,
  type LeadProvenanceVerdict,
} from "../src/services/verificationProviders.js";

const URLS = {
  company: "https://example.com/",
  name: "https://example.com/team",
  email: "https://example.com/team/contact",
  website: "https://example.com/",
};

function input(overrides: Partial<LeadProvenanceInput> = {}): LeadProvenanceInput {
  return {
    company: "Example Company",
    name: "Jane Example",
    email: "jane@example.com",
    website: "https://example.com/",
    field_sources: {
      company: URLS.company,
      name: URLS.name,
      email: URLS.email,
      website: URLS.website,
    },
    ...overrides,
  };
}

function ctx(fetched: Set<string>, verification: (email: string) => any) {
  return {
    fetched: (url: string) => fetched.has(url),
    verification,
  };
}

const allFetched = new Set(Object.values(URLS));
const verifiedRow = {
  found: true as const,
  reason: "verified" as const,
  row: { id: 1, lead_id: "l1", email: "jane@example.com", stage: "email_smtp", method: "SMTP_HANDSHAKE", status: "verified", source_url: URLS.email, checked_at: "", reason: null },
};

function fullContext(extraFetched: Set<string> = new Set()) {
  const fetched = new Set<string>();
  for (const url of Object.values(URLS)) fetched.add(url);
  for (const url of extraFetched) fetched.add(url);
  return ctx(fetched, () => verifiedRow);
}

describe("evaluateLeadProvenance — the verified_real rule", () => {
  it("passes only when all four fields have a fetched URL and the email has a verified row", () => {
    const v = evaluateLeadProvenance(input(), fullContext());
    expect(v.verified_real).toBe(1);
    expect(v.missing_fields).toEqual([]);
    expect(v.email_verified).toBe(true);
    expect(v.reasons).toEqual([]);
  });

  it.each(["company", "name", "email", "website"] as const)(
    "stays 0 and names the field when %s has no source URL",
    (field) => {
      const sources = {
        company: URLS.company,
        name: URLS.name,
        email: URLS.email,
        website: URLS.website,
      };
      delete sources[field];
      const v = evaluateLeadProvenance(input({ field_sources: sources }), fullContext());
      expect(v.verified_real).toBe(0);
      expect(v.missing_fields).toContain(field);
      expect(v.reasons).toContain(`${field}:no_source_url`);
    },
  );

  it("stays 0 when a field's URL is declared but was not fetched this run", () => {
    const fetched = new Set(Object.values(URLS).filter((u) => u !== URLS.name));
    const v = evaluateLeadProvenance(input(), ctx(fetched, () => verifiedRow));
    expect(v.verified_real).toBe(0);
    expect(v.missing_fields).toContain("name");
    expect(v.reasons).toContain("name:source_url_not_fetched_this_run");
  });

  it("rejects a non-http 'evidence' string (the old social-leg placeholder)", () => {
    const v = evaluateLeadProvenance(
      input({ field_sources: { ...URLS, name: "social-intelligence model search" } }),
      fullContext(),
    );
    expect(v.verified_real).toBe(0);
    expect(v.missing_fields).toContain("name");
    expect(v.reasons).toContain("name:source_url_not_absolute_http");
  });

  it("stays 0 with all URLs fetched when the email has no verification_records row", () => {
    const v = evaluateLeadProvenance(input(), ctx(allFetched, () => ({ found: false, reason: "no_row", row: null })));
    expect(v.verified_real).toBe(0);
    expect(v.email_verified).toBe(false);
    expect(v.reasons).toContain("email:no_row");
    expect(v.missing_fields).toEqual([]); // the four fields are fine; the email row is the gap
  });

  it("stays 0 when a verification row exists but is not conclusive", () => {
    const v = evaluateLeadProvenance(
      input(),
      ctx(allFetched, () => ({ found: true, reason: "not_verified" as const, row: { ...verifiedRow.row, status: "unverified" } })),
    );
    expect(v.verified_real).toBe(0);
    expect(v.reasons).toContain("email:not_verified");
  });

  it("stays 0 when there is no email at all", () => {
    const v = evaluateLeadProvenance(input({ email: "" }), fullContext());
    expect(v.verified_real).toBe(0);
    expect(v.reasons).toContain("email:no_email");
  });

  it("is total: a null/empty input never throws and stays 0", () => {
    const v = evaluateLeadProvenance({}, ctx(new Set(), () => ({ found: false, reason: "no_row", row: null })));
    expect(v.verified_real).toBe(0);
    expect(v.missing_fields.sort()).toEqual(["company", "email", "name", "website"]);
  });
});

describe("verification_records lookup + write", () => {
  let db: Database.Database;
  beforeEach(() => {
    db = new Database(":memory:");
  });

  it("writes a conclusive row and the lookup then satisfies the email half", () => {
    expect(lookupVerificationRecord(db, "jane@example.com").found).toBe(false);
    const ok = recordVerifiedEmail(db, {
      lead_id: "lead-1",
      email: "Jane@Example.com",
      source_url: URLS.email,
      method: "SMTP_HANDSHAKE",
    });
    expect(ok).toBe(true);

    const lookup = lookupVerificationRecord(db, "jane@example.com");
    expect(lookup.found).toBe(true);
    if (lookup.found) expect(lookup.row.status).toBe("verified");

    const v = evaluateLeadProvenance(input(), ctx(allFetched, (email) => lookupVerificationRecord(db, email)));
    expect(v.verified_real).toBe(1);
    expect(v.email_verified).toBe(true);
  });

  it("does not let an unverified row satisfy the rule", () => {
    db.exec(`
      CREATE TABLE verification_records (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        lead_id TEXT NOT NULL, email TEXT, stage TEXT NOT NULL, method TEXT NOT NULL,
        status TEXT NOT NULL, confidence INTEGER NOT NULL DEFAULT 0,
        evidence_json TEXT NOT NULL DEFAULT '{}', source_url TEXT,
        checked_at DATETIME DEFAULT CURRENT_TIMESTAMP, reason TEXT
      )`);
    db.prepare(`INSERT INTO verification_records (lead_id, email, stage, method, status, confidence, evidence_json, source_url)
                VALUES (?,?,?,?,?,0,'{}',?)`).run("lead-1", "jane@example.com", "email_smtp", "SMTP", "unverified", URLS.email);

    const v = evaluateLeadProvenance(input(), ctx(allFetched, (email) => lookupVerificationRecord(db, email)));
    expect(v.verified_real).toBe(0);
    expect(v.reasons).toContain("email:not_verified");
  });

  it("a missing email never becomes verified even with every URL fetched", () => {
    const v: LeadProvenanceVerdict = evaluateLeadProvenance(
      input({ email: "" }),
      ctx(allFetched, () => ({ found: false, reason: "no_email", row: null })),
    );
    expect(v.verified_real).toBe(0);
    expect(v.missing_fields).toEqual([]);
    expect(v.email_verified).toBe(false);
  });
});