# L7.1 Build Fix Evidence

## Wrong import
`import { api } from '@/src/api/client'` — the `@/src/` prefix is incorrect; the `@` alias already resolves to the project root, so `src/` is extraneous and causes a resolution failure at build time.

## Correct import
`import { api } from '@/api/client'` — resolves correctly via the Vite alias `@` → project root and the tsconfig path `@/*` → `./*`.

## Grep verification
- Command: `grep -rn '@/src/api/' app/src`
- Result: **0 matches** (all 11 sites fixed)

## Build gate
- `npm run build` — exit code **0** (was failing before the fix)
- `npx tsc --noEmit` — exit code **0** (matches original reported behavior)

## Summary
All 11 component files that carried the wrong-prefix import `from '@/src/api/client'` were updated to `from '@/api/client'`. The build now passes and no remaining `@/src/api/` imports exist in `app/src`.