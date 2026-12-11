import path from 'path';
import { fileURLToPath } from 'url';
import { defineConfig } from 'vitest/config';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Default config used by `npm test` — targets the live runtime (port 3001).
 * Unchanged by the DB-isolation work so other teams keep using it unchanged.
 */
export default defineConfig({
  resolve: {
    alias: {
      '@': path.resolve(__dirname),
    },
  },
  test: {
    globals: true,
    fileParallelism: false,
    sequence: {
      shuffle: false,
    },
    globalSetup: ['./tests/global-setup.ts'],
    include: [
      'tests/auth.test.ts',
      'tests/subscription.test.ts',
      'tests/leads.test.ts',
      'tests/enrichment.test.ts',
      'tests/enrich-credit-guard.test.ts',
      'tests/enrich-single-and-csv-credits.test.ts',
      'tests/credit-integrity.test.ts',
      'tests/credits.test.ts',
      'tests/sequences.test.ts',
      'tests/signals.test.ts',
      'tests/whatsapp.test.ts',
      'tests/wa-sequences.test.ts',
      'tests/csv-upload.test.ts',
      'tests/artisan-module3.test.ts',
      'tests/artisan-module4.test.ts',
      'tests/artisan-module5.test.ts',
      'tests/artisan-modules-unit.test.ts',
      'tests/email-ladder.test.ts',
      'tests/hunt-orchestrate.test.ts',
      'tests/hunt-cookie-rejected.test.ts',
      'tests/places-wiring.test.ts',
      'tests/pdpl-gate.test.ts',
      'tests/pdpl-reach.test.ts',
      'tests/brain-slot.test.ts',
      'tests/memory-tiers.test.ts',
      'tests/company-interview.test.ts',
      'tests/autopilot-loop.test.ts',
      'tests/sending-policy.test.ts',
      'tests/observability.test.ts',
      'tests/company-dataset.test.ts',
      'tests/jurisdiction.test.ts',
      'tests/lead-outcomes.test.ts',
      'tests/lead-prioritization.test.ts',
      'tests/privacy-requests.test.ts',
      'tests/privacy-dsar-actions.test.ts',
      'tests/harvest-async.test.ts',
      'tests/db-guard.test.ts',
      'tests/enrichment-credits-both.test.ts',
      'tests/jin-kpi-scope.test.ts',
      'tests/model-connection-test.test.ts',
      'tests/ai-connection-settings.test.tsx',
      'tests/ai-settings-wiring.test.ts',
      'tests/lead-provenance-rule.test.ts',
      'tests/purpose-gate.test.ts',
      'tests/ui-navigation.test.tsx',
      'tests/wathq-optional.test.ts',
      'tests/tenant-lead-sync.test.ts',
      'tests/tenant-isolation.test.ts',
      'tests/tenant-isolation-b.test.ts',
      'tests/tenant-isolation-jin.test.ts',
      'tests/tenant-isolation-status.test.ts',
      'tests/tenant-isolation-activity.test.ts',
      'tests/lead-provenance.test.ts',
      'tests/reset-and-unsubscribe.test.ts',
      'tests/agentmail-transport.test.ts',
      'tests/security-hardening.test.ts',
      'tests/agentmail-worker.test.ts',
      'tests/agentmail-reply-to.test.ts',
    ],
  },
});

/**
 * Isolated config used by `npm run test:isolated`.
 *
 * Runs the suite against a throwaway service that owns its own database
 * (app/data/test-gate1.db) on its own port (3456). The live runtime DB is never
 * touched by this run.
 */
export const isolatedTestConfig = defineConfig({
  resolve: {
    alias: {
      '@': path.resolve(__dirname),
    },
  },
  test: {
    globals: true,
    fileParallelism: false,
    sequence: {
      shuffle: false,
    },
    globalSetup: ['./tests/global-setup.ts'],
    include: [
      'tests/auth.test.ts',
      'tests/subscription.test.ts',
      'tests/leads.test.ts',
      'tests/enrichment.test.ts',
      'tests/enrich-credit-guard.test.ts',
      'tests/enrich-single-and-csv-credits.test.ts',
      'tests/credit-integrity.test.ts',
      'tests/credits.test.ts',
      'tests/sequences.test.ts',
      'tests/signals.test.ts',
      'tests/whatsapp.test.ts',
      'tests/wa-sequences.test.ts',
      'tests/csv-upload.test.ts',
      'tests/artisan-module3.test.ts',
      'tests/artisan-module4.test.ts',
      'tests/artisan-module5.test.ts',
      'tests/artisan-modules-unit.test.ts',
      'tests/email-ladder.test.ts',
      'tests/hunt-orchestrate.test.ts',
      'tests/hunt-cookie-rejected.test.ts',
      'tests/places-wiring.test.ts',
      'tests/pdpl-gate.test.ts',
      'tests/brain-slot.test.ts',
      'tests/memory-tiers.test.ts',
      'tests/company-interview.test.ts',
      'tests/autopilot-loop.test.ts',
      'tests/sending-policy.test.ts',
      'tests/observability.test.ts',
      'tests/company-dataset.test.ts',
      'tests/jurisdiction.test.ts',
      'tests/lead-outcomes.test.ts',
      'tests/lead-prioritization.test.ts',
      'tests/privacy-requests.test.ts',
      'tests/privacy-dsar-actions.test.ts',
      'tests/harvest-async.test.ts',
      'tests/db-guard.test.ts',
      'tests/enrichment-credits-both.test.ts',
      'tests/jin-kpi-scope.test.ts',
      'tests/model-connection-test.test.ts',
      'tests/ai-connection-settings.test.tsx',
      'tests/ai-settings-wiring.test.ts',
      'tests/lead-provenance-rule.test.ts',
      'tests/purpose-gate.test.ts',
      'tests/ui-navigation.test.tsx',
      'tests/wathq-optional.test.ts',
      'tests/tenant-lead-sync.test.ts',
      'tests/tenant-isolation.test.ts',
      'tests/tenant-isolation-b.test.ts',
      'tests/lead-provenance.test.ts',
      'tests/agentmail-reply-to.test.ts',
    ],
  },
});
