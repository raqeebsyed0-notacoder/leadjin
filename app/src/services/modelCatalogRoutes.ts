import { Router } from 'express';
import { PROVIDER_DEFAULTS, SUPPORTED_PROVIDERS, nousOnboarding } from './userBrainClient.js';

/**
 * modelCatalogRoutes.ts — caller-owned provider catalogue (P2-02/05/06/12).
 * Derived only from userBrainClient's canonical table: no gateway, no host env
 * key presence (a host key never makes a provider "configured" for a user),
 * payer is always the user. keyPresent/configured are per-caller facts the
 * settings GET owns, so here they are false until the caller connects.
 */
export function createModelCatalogRouter(): Router {
  const router = Router();
  router.get('/models', (_req, res) => {
    res.json(SUPPORTED_PROVIDERS.map((provider) => {
      const d = PROVIDER_DEFAULTS[provider];
      return {
        provider, label: d.label, model: d.model, baseUrl: d.baseUrl,
        keyRequired: d.keyRequired, keyPresent: false, configured: false,
        payer: 'user' as const,
        ...(provider === 'nous' ? { nous: nousOnboarding('guided_signup') } : {}),
        ...(d.local ? { topology: 'user_endpoint' as const } : {}),
      };
    }));
  });
  return router;
}
