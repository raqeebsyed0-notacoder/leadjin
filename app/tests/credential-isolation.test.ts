import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import Database from 'better-sqlite3';
import {
  resolveCredential,
  hasCredential,
  MissingIntegrationCredentialError,
  encryptSecret,
  decryptSecret,
} from '../src/services/integrationCredentials.js';
import { activeToken, telegramStatus } from '../src/services/jinTelegram.js';

const TEST_TENANT_A = 1;
const TEST_TENANT_B = 2;

let dbA: Database.Database;
let dbB: Database.Database;

beforeAll(() => {
  dbA = new Database(':memory:');
  dbB = new Database(':memory:');
  dbA.exec(`
    CREATE TABLE IF NOT EXISTS integration_credentials (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id INTEGER NOT NULL,
      integration TEXT NOT NULL,
      provider TEXT NOT NULL DEFAULT 'default',
      secret_enc TEXT NOT NULL,
      meta TEXT NOT NULL DEFAULT '{}',
      key_version INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      revoked_at TEXT
    );
  `);
  dbB.exec(`
    CREATE TABLE IF NOT EXISTS integration_credentials (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id INTEGER NOT NULL,
      integration TEXT NOT NULL,
      provider TEXT NOT NULL DEFAULT 'default',
      secret_enc TEXT NOT NULL,
      meta TEXT NOT NULL DEFAULT '{}',
      key_version INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      revoked_at TEXT
    );
  `);
  // Indexes for the resolver
  dbA.exec('CREATE INDEX idx_ica ON integration_credentials (tenant_id, integration)');
  dbB.exec('CREATE INDEX idx_ica ON integration_credentials (tenant_id, integration)');
  dbA.exec('CREATE UNIQUE INDEX idx_icua ON integration_credentials (tenant_id, integration, provider) WHERE revoked_at IS NULL');
  dbB.exec('CREATE UNIQUE INDEX idx_icua ON integration_credentials (tenant_id, integration, provider) WHERE revoked_at IS NULL');
});

afterAll(() => {
  dbA.close();
  dbB.close();
});

describe('L7.5 credential isolation & missing-credential', () => {
  describe('crmSync', () => {
    beforeAll(() => {
      const enc = (s: string) => [ 'v1', 'iv', 'tag', Buffer.from(s, 'utf8').toString('base64') ].join(':');
      dbA.exec(`INSERT INTO integration_credentials (tenant_id, integration, provider, secret_enc, meta, key_version) VALUES (1, 'crmSync', 'attio', '${enc('attio-secret-A')}', '{}', 1)`);
    });

    it('tenant A has attio, tenant B does not', () => {
      expect(hasCredential(dbA, TEST_TENANT_A, 'crmSync', 'attio')).toBe(true);
      expect(hasCredential(dbB, TEST_TENANT_B, 'crmSync', 'attio')).toBe(false);
    });

    it('missing crmSync/attio throws typed error', () => {
      let caught: any = null;
      try {
        resolveCredential(dbB, TEST_TENANT_B, 'crmSync', { provider: 'attio' });
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(MissingIntegrationCredentialError);
      expect((caught as MissingIntegrationCredentialError).code).toBe('missing_integration_credential');
      expect((caught as MissingIntegrationCredentialError).tenantId).toBe(TEST_TENANT_B);
      expect((caught as MissingIntegrationCredentialError).integration).toBe('crmSync');
    });
  });

  describe('social', () => {
    beforeAll(() => {
      const enc = (s: string) => [ 'v1', 'iv', 'tag', Buffer.from(s, 'utf8').toString('base64') ].join(':');
      dbA.exec(`INSERT INTO integration_credentials (tenant_id, integration, provider, secret_enc, meta, key_version) VALUES (1, 'social', 'postiz', '${enc('postiz-secret-A')}', '{"baseUrl":"https://api.postiz.com"}', 1)`);
    });

    it('tenant A has postiz, tenant B does not', () => {
      expect(hasCredential(dbA, TEST_TENANT_A, 'social', 'postiz')).toBe(true);
      expect(hasCredential(dbB, TEST_TENANT_B, 'social', 'postiz')).toBe(false);
    });

    it('missing social/postiz throws typed error', () => {
      let caught: any = null;
      try {
        resolveCredential(dbB, TEST_TENANT_B, 'social', { provider: 'postiz' });
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(MissingIntegrationCredentialError);
    });
  });

  describe('mail', () => {
    beforeAll(() => {
      const enc = (s: string) => [ 'v1', 'iv', 'tag', Buffer.from(s, 'utf8').toString('base64') ].join(':');
      dbA.exec(`INSERT INTO integration_credentials (tenant_id, integration, provider, secret_enc, meta, key_version) VALUES (1, 'mail', 'agentmail', '${enc('agentmail-key-A')}', '{"inboxId":"inbox-A"}', 1)`);
    });

    it('tenant A has agentmail, tenant B does not', () => {
      expect(hasCredential(dbA, TEST_TENANT_A, 'mail', 'agentmail')).toBe(true);
      expect(hasCredential(dbB, TEST_TENANT_B, 'mail', 'agentmail')).toBe(false);
    });

    it('missing mail/agentmail throws typed error', () => {
      let caught: any = null;
      try {
        resolveCredential(dbB, TEST_TENANT_B, 'mail', { provider: 'agentmail' });
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(MissingIntegrationCredentialError);
      expect((caught as MissingIntegrationCredentialError).code).toBe('missing_integration_credential');
    });
  });

  describe('whatsapp', () => {
    beforeAll(() => {
      const enc = (s: string) => [ 'v1', 'iv', 'tag', Buffer.from(s, 'utf8').toString('base64') ].join(':');
      dbA.exec(`INSERT INTO integration_credentials (tenant_id, integration, provider, secret_enc, meta, key_version) VALUES (1, 'whatsapp', 'default', '${enc('whatsapp-secret-A')}', '{"phoneNumberId":"PN123"}', 1)`);
    });

    it('tenant A has whatsapp, tenant B does not', () => {
      expect(hasCredential(dbA, TEST_TENANT_A, 'whatsapp')).toBe(true);
      expect(hasCredential(dbB, TEST_TENANT_B, 'whatsapp')).toBe(false);
    });

    it('missing whatsapp throws typed error', () => {
      let caught: any = null;
      try {
        resolveCredential(dbB, TEST_TENANT_B, 'whatsapp');
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(MissingIntegrationCredentialError);
      const msg = (caught as Error).message;
      expect(msg).toContain('tenant');
      expect(msg).toContain('whatsapp');
    });
  });

  describe('telegram', () => {
    beforeAll(() => {
      const enc = (s: string) => [ 'v1', 'iv', 'tag', Buffer.from(s, 'utf8').toString('base64') ].join(':');
      dbA.exec(`INSERT INTO integration_credentials (tenant_id, integration, provider, secret_enc, meta, key_version) VALUES (1, 'telegram', 'default', '${enc('bot-token-A')}', '{}', 1)`);
    });

    it('tenant A has telegram, tenant B does not', () => {
      expect(hasCredential(dbA, TEST_TENANT_A, 'telegram')).toBe(true);
      expect(hasCredential(dbB, TEST_TENANT_B, 'telegram')).toBe(false);
    });

    it('activeToken returns token for A and null for B', () => {
      const tokenA = activeToken(dbA, TEST_TENANT_A);
      const tokenB = activeToken(dbB, TEST_TENANT_B);
      expect(tokenA).not.toBeNull();
      expect(tokenB).toBeNull();
    });

    it('telegramStatus configured=false for tenant B', () => {
      const statusB = telegramStatus(dbB, TEST_TENANT_B);
      expect(statusB.configured).toBe(false);
    });

    it('missing telegram throws typed error in message', () => {
      let caught: any = null;
      try {
        resolveCredential(dbB, TEST_TENANT_B, 'telegram');
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(MissingIntegrationCredentialError);
      const msg = (caught as Error).message;
      expect(msg).toContain('tenant');
      expect(msg).toContain('telegram');
    });
  });

  describe('encryption at rest', () => {
    it('secret is ciphertext, decrypt round-trip works', () => {
      const secret = 'my-super-secret-telegram-bot-token';
      const enc = encryptSecret(secret);
      const dec = decryptSecret(enc);
      expect(dec).toBe(secret);
      expect(enc).not.toContain(secret);
    });
  });
});