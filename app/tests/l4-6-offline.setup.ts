/**
 * L4.6 offline test setup.
 *
 * Runs before any module reads process.env at load time. Providers are
 * non-secret dummy values and the tests stub global fetch, so no real
 * provider call can happen. The per-tenant pre-crawl caps are set here,
 * before the server module is dynamically imported in the test.
 */
process.env.LEADJIN_PROVIDER = 'openrouter';
process.env.OPENROUTER_API_KEY = 'openrouter-dummy-key-for-tests';
process.env.PRECRAWL_DAILY_TENANT_JOB_CEILING = '3';
process.env.PRECRAWL_MAX_CONCURRENT_PER_TENANT = '1';
process.env.PRECRAWL_MAX_VERIFY_BATCH_SIZE = '100';
