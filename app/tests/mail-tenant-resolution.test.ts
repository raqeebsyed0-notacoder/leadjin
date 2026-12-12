import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';

import './admin-secret.js';
import { resolveMailTransport } from '../src/services/agentmailTransport.js';
import { saveCredential } from '../src/services/integrationCredentials.js';

/**
 * L7.5b — the mail transport resolver must choose AgentMail from the tenant's
 * own credential, not from the process env.
 *
 * Offline and side-effect free: an in-memory database, a scrubbed process env,
 * no server, no fetch, no real send. The resolver is a pure selection; the
 * only thing it can do is name a transport.
 */

const ENV_KEYS = ['AGENTMAIL_API_KEY', 'AGENTMAIL_INBOX_ID', 'AGENTMAIL_BASE_URL'] as const;

const TENANT_WITH_CREDENTIAL = 1;
const TENANT_WITHOUT_CREDENTIAL = 2;

let savedEnv: Record<string, string | undefined>;
let db: Database.Database;

beforeEach(() => {
  savedEnv = {};
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  db = new Database(':memory:');
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  db.close();
});

function tenantWithMailCredential(
  tenantId: number,
  provider: 'agentmail' | 'default' = 'agentmail',
): void {
  saveCredential(db, {
    tenantId,
    integration: 'mail',
    provider,
    secret: `tenant-agentmail-key-${tenantId}`,
    meta: { inboxId: `inbox-${tenantId}` },
  });
}

describe('resolveMailTransport: the tenant credential selects AgentMail', () => {
  it('selects agentmail when the tenant holds the credential, with no env key and no SMTP', () => {
    tenantWithMailCredential(TENANT_WITH_CREDENTIAL);

    // The only AgentMail mailbox this tenant can have is the per-tenant row:
    // the process env is deliberately empty.
    expect(process.env.AGENTMAIL_API_KEY).toBeUndefined();
    expect(process.env.AGENTMAIL_INBOX_ID).toBeUndefined();

    expect(resolveMailTransport(db, TENANT_WITH_CREDENTIAL, false)).toBe('agentmail');
  });

  it('does not select agentmail when the tenant has no mail credential and nothing is configured', () => {
    expect(resolveMailTransport(db, TENANT_WITHOUT_CREDENTIAL, false)).toBeNull();
  });

  it('falls back to SMTP when the tenant has no credential and SMTP is configured', () => {
    expect(resolveMailTransport(db, TENANT_WITHOUT_CREDENTIAL, true)).toBe('smtp');
  });

  it('prefers the tenant credential over a configured SMTP server', () => {
    tenantWithMailCredential(TENANT_WITH_CREDENTIAL);

    expect(resolveMailTransport(db, TENANT_WITH_CREDENTIAL, true)).toBe('agentmail');
  });

  it('falls back to the process env default when the tenant has no row but the process default exists', () => {
    process.env.AGENTMAIL_API_KEY = 'process-default-key';
    process.env.AGENTMAIL_INBOX_ID = 'process-default-inbox';

    expect(resolveMailTransport(db, TENANT_WITHOUT_CREDENTIAL, false)).toBe('agentmail');
  });

  it('accepts the provider default row as the tenant mail credential', () => {
    tenantWithMailCredential(TENANT_WITH_CREDENTIAL, 'default');

    expect(resolveMailTransport(db, TENANT_WITH_CREDENTIAL, false)).toBe('agentmail');
  });

  it('fails closed on an incomplete tenant row instead of sending through another mailbox', () => {
    saveCredential(db, {
      tenantId: TENANT_WITH_CREDENTIAL,
      integration: 'mail',
      provider: 'agentmail',
      secret: 'tenant-agentmail-key-incomplete',
      meta: {}, // no inboxId
    });

    expect(() => resolveMailTransport(db, TENANT_WITH_CREDENTIAL, false)).toThrow(/not configured/i);
  });
});