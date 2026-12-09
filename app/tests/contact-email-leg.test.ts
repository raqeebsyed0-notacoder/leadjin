/**
 * Contact-email leg: a 422 from the Agent Reach backend must not end the leg.
 *
 * The production hunt on 2026-12-09 logged 7 × `agent-reach … (HTTP 422)` for
 * jadwa.com and the leg returned no contacts. This test reproduces that exact
 * failure mode on a loopback stub: the Agent Reach (Jina) route answers 422 for
 * every page, and a direct HTTPS GET must recover the same page, extract both
 * addresses with the page that answered as provenance, name the person the page
 * shows, and label a role address instead of presenting it as a person.
 *
 * A second case asserts an unreachable host produces a named
 * `agent-reach|direct-fetch:` line rather than an empty, silent result.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import {
  agentReachLeg,
  extractPerson,
  isPersonName,
  isRoleAddress,
} from "../src/services/agentReachLeg.js";
import { harvestContactsForCompany, tinyfishContactName, type FetchLike } from "../src/services/contactHarvest.js";

const PERSON_EMAIL = "sara.alqahtani@stubcompany.sa";
const ROLE_EMAIL = "info@stubcompany.sa";
const LISTEN_PORT = 3781;
const SITE_ORIGIN = `http://127.0.0.1:${LISTEN_PORT}`;
const PUBLIC_ORIGIN = "https://test.local";

const PAGES: Record<string, string> = {
  "/": "<!doctype html><html><head><title>Stub Company</title></head><body><h1>Stub Company</h1><p>Riyadh.</p></body></html>",
  "/contact": `<!doctype html><html><body><h1>Contact Us</h1>
<a href="mailto:sara.alqahtani@stubcompany.sa">Sara Al-Qahtani</a>
<p>General Enquiries: info@stubcompany.sa</p>
</body></html>`,
  "/about": `<!doctype html><html><body><h1>Sara Al-Qahtani</h1>
<p>Chief Executive Officer</p>
<p>sara.alqahtani@stubcompany.sa</p>
</body></html>`,
};

let server: http.Server;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", SITE_ORIGIN);
    // The Agent Reach backend's answer for this page: a 422, as logged in the hunt.
    if (url.pathname.startsWith("/jina/")) {
      res.writeHead(422, { "content-type": "application/json" });
      res.end(JSON.stringify({ code: 422, message: "Failed to goto" }));
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(PAGES[url.pathname] ?? PAGES["/"]);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(LISTEN_PORT, "127.0.0.1", resolve);
  });
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

/** The pipeline's fetch seam: Jina → 422, the public site → loopback stub. */
const fetcher: FetchLike = async (url, init) => {
  if (url.startsWith("https://r.jina.ai/")) {
    return new Response(JSON.stringify({ code: 422, message: "Failed to goto" }), {
      status: 422,
      headers: { "content-type": "application/json" },
    });
  }
  const mapped = url.startsWith(`${PUBLIC_ORIGIN}`) ? url.replace(PUBLIC_ORIGIN, SITE_ORIGIN) : url;
  return fetch(mapped, init);
};

describe("agentReachLeg direct fallback", () => {
  it("falls back from a 422 Agent Reach answer and extracts both addresses with their page", async () => {
    const { contacts, errors } = await agentReachLeg("Stub Company", "test.local", undefined, { fetcher });

    const person = contacts.find((c) => c.email === PERSON_EMAIL);
    const role = contacts.find((c) => c.email === ROLE_EMAIL);

    expect(person).toBeDefined();
    expect(role).toBeDefined();

    // Provenance: the page that actually answered, not the Jina wrapper.
    expect(person!.evidence_url).toMatch(/^https:\/\/test\.local\/(contact|about)$/);
    expect(role!.evidence_url).toBe("https://test.local/contact");

    // The person the page names is named; the role address is not presented as one.
    expect(person!.name).toBe("Sara Al-Qahtani");
    expect(role!.is_role_address).toBe(true);
    expect(role!.name).toBe("");

    // The fallback is visible in the named-error stream, not silent.
    expect(errors.some((e) => e.includes("fallback-ok"))).toBe(true);
    expect(errors.some((e) => e.includes("422"))).toBe(true);
  });

  it("extracts a plain-text address and a mailto address from the same page", async () => {
    const { contacts } = await agentReachLeg("Stub Company", "test.local", undefined, { fetcher });
    const emails = contacts.filter((c) => c.email).map((c) => c.email as string);
    expect(emails).toContain(PERSON_EMAIL);
    expect(emails).toContain(ROLE_EMAIL);
  });
});

describe("contactHarvest provenance and role labelling", () => {
  it("stores the page URL as evidence and labels the role address", async () => {
    const result = await harvestContactsForCompany(
      { company: "Stub Company", domain: "test.local", city: "Riyadh" },
      { fetcher },
    );

    const person = result.contacts.find((c) => c.email === PERSON_EMAIL);
    const role = result.contacts.find((c) => c.email === ROLE_EMAIL);

    expect(person).toBeDefined();
    expect(role).toBeDefined();
    expect(person!.evidence_url).toMatch(/^https:\/\/test\.local\/(contact|about)$/);
    expect(person!.name).toBe("Sara Al-Qahtani");
    expect(role!.is_role_address).toBe(true);
    expect(role!.name).toBe("");
    expect(role!.evidence_url).toMatch(/^https:\/\/test\.local\//);
  });
});

describe("unreachable host is named, not silent", () => {
  it("appends a direct-fetch error line for a host that will not answer", async () => {
    const { contacts, errors } = await agentReachLeg("Unreachable", "unreachable.invalid", undefined, { fetcher });

    expect(errors.length).toBeGreaterThan(0);
    expect(
      errors.some((e) =>
        /^agent-reach\|direct-fetch: https:\/\/unreachable\.invalid\/[^ ]+ \(.+\)$/.test(e),
      ),
    ).toBe(true);
    // No contact is invented from a page that never answered.
    expect(contacts.filter((c) => c.email).map((c) => c.email)).not.toContain(
      "someone@unreachable.invalid",
    );
  });
});

describe("person extraction rejects roles and company names", () => {
  it("does not treat a department or the company as a person", () => {
    expect(isPersonName("Jadwa Investment", "Jadwa Investment")).toBe(false);
    expect(isPersonName("Commercial Manager", "Jadwa Investment")).toBe(false);
    expect(isPersonName("Web Address", "Jadwa Investment")).toBe(false);
    expect(isPersonName("Sara Al-Qahtani", "Jadwa Investment")).toBe(true);
  });

  it("labels role addresses and leaves a person address alone", () => {
    expect(isRoleAddress("info@jadwa.com")).toBe(true);
    expect(isRoleAddress("media@qiddiya.com")).toBe(true);
    expect(isRoleAddress("clients@jadwa.com")).toBe(true);
    expect(isRoleAddress("sara.alqahtani@stubcompany.sa")).toBe(false);
  });

  it("finds the person from a Name/Title block next to the address", () => {
    const page = "Sara Al-Qahtani\nChief Executive Officer\nsara.alqahtani@stubcompany.sa";
    expect(extractPerson(page, "sara.alqahtani@stubcompany.sa", "Jadwa Investment").name).toBe(
      "Sara Al-Qahtani",
    );
  });

  it("returns no person for a page that only has a role line", () => {
    expect(
      extractPerson("Commercial Manager\ninfo@jadwa.com", "info@jadwa.com", "Jadwa Investment").name,
    ).toBe("");
  });
});

describe("tinyfish person naming", () => {
  it("names the person from the result title, not the job title in the snippet", () => {
    expect(
      tinyfishContactName(
        "Shabaz Shaikh",
        "https://linkedin.com/in/shabaz-shaikh-ab011781",
        "shabaz.shaikh@neom.com",
      ),
    ).toBe("Shabaz Shaikh");
  });

  it("rejects a job title or a place as a contact name", () => {
    expect(
      tinyfishContactName(
        "System Engineer at NEOM",
        "https://example.com/post/1",
        "sara.alqahtani@example.com",
      ),
    ).toBe("");
    expect(
      tinyfishContactName(
        "PIF Companies in Saudi Arabia Hiring 2026",
        "https://example.com/post/2",
        "sara.alqahtani@example.com",
      ),
    ).toBe("");
  });

  it("recovers the person from a LinkedIn slug when the title is the company", () => {
    expect(
      tinyfishContactName(
        "NEOM",
        "https://sa.linkedin.com/in/shabaz-shaikh-ab011781",
        "shabaz.shaikh@neom.com",
      ),
    ).toBe("Shabaz Shaikh");
  });

  it("never names a role inbox", () => {
    expect(
      tinyfishContactName("Shabaz Shaikh", "https://example.com/post/4", "careers@neom.com"),
    ).toBe("");
  });
});