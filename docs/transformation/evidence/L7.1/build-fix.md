# L7.1 Build Fix Evidence — SUPERSEDED

This file recorded the wrong conclusion: it claimed `@/api/client` was the correct specifier and that `tsc --noEmit` exited 0. Both are false.

- The `@` alias maps to `app/` (vite: `path.resolve(__dirname, '.')`; tsconfig: `@/*` → `./*`). So `@/api/client` → `app/api/client`, which does not exist, and the build failed with `ENOENT` on that path.
- `tsc --noEmit` exited 2 before this change (ten `TS2307` for the unresolvable `@/api/client`), not 0.

See `alias-resolution.md` for the verbatim alias definitions, the mapping arithmetic, the corrected specifier and the verification output.