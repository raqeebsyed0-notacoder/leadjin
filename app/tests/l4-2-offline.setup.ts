/**
 * L4.2 offline test setup.
 *
 * Runs before each test file in the L4.2 config, before any module reads
 * process.env at load time. Providers are non-secret dummy values and the tests
 * stub global fetch, so no real provider call can happen.
 */
process.env.LEADJIN_PROVIDER = 'openrouter';
process.env.OPENROUTER_API_KEY = 'openrouter-dummy-key';