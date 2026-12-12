/**
 * L4.3 test setup — runs before the test module, before any server import.
 *
 * Dummy, non-secret provider values only. No real key, no network: the tests
 * replace global fetch. The log file is redirected into /tmp so the repo's
 * logs/ is not written by tests. LEADJIN_ADMIN_SECRET is a dummy: the server
 * refuses to boot without a named admin secret, and this process holds no
 * production secret.
 */
process.env.NODE_ENV = 'test';
process.env.LEADJIN_PROVIDER = 'openrouter';
process.env.OPENROUTER_API_KEY = 'openrouter-dummy-key';
process.env.LEADJIN_LOG_FILE = '/tmp/leadjin-l43-setup.jsonl';
process.env.LEADJIN_ADMIN_SECRET = 'l43-test-only-admin-secret-not-a-production-secret';