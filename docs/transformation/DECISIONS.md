# Transformation run — decisions (plan §19.6)

One row per call the agent made where the plan was silent. Date · lane · question · options · choice · why. Never ask the owner; record and continue.

| Date | Lane | Question | Options | Choice | Why |
|---|---|---|---|---|---|
| 2026-12-09 | run | Hermes version to pin (L0.8) | pin installed v0.23.6; fetch a newer release | Pin **v0.23.6 (2026.9.24)**, install dir `/home/euphoria/euphoria-v2/apps/hermes/source-v2026.8.27` | It is the version installed and proven on this host; pinning what runs avoids an unverified upgrade mid-run. Revisit only if a lane needs a newer API. |
| 2026-12-09 | run | 10 GB VRAM test box (L6.x, T4) | use this host; mark external | Probe this host's GPU at L6.1; if under 10 GB, run local-model lanes against whatever Ollama/GPU is present and mark the 10 GB measurement external | Plan §19.4: use it if this host is that box, else mark the measurement external. |
| 2026-12-09 | run | Live model API keys (L4.1, L5.1) | use env/CI keys; mock only | Use keys present in the environment or CI secrets only; none → prove adapters against mock servers and mark live smoke external | Plan §19.4. |
| 2026-12-09 | run | Pre-reset runtime DB backup (D7) | search host; mark missing | **Found**: `work/leadjin/backups/pre-wipe-20261209T045921.db` (787 leads, 422 users) | Located in the hourly backup set; restore drill passed (L0.1). |
| 2026-12-09 | run | Original production DB (L0.1) | locate; mark missing | **Found**: `/home/euphoria/LEADJIN COMPLETE FOLDER/LEADJIN SEPERATE BUSINESS MODULE/leadjin/leadjin/data/leadjin.db` (867 leads, 8,333 signals) | Located via `dbTopology.ts` and the `app/data/leadjin.db` symlink; restore drill passed (L0.1). |
| 2026-12-09 | run | Review target (19.3) | whole branch vs `main`; the lane's own diff | Reviews use `git diff <lane-base>..<lane-head>` + the lane row + VERIFY text only | Plan 19.3 names diffing against `main` as the mistake; the 9 pre-existing `fix/p0-tenancy` commits are out of scope for a lane review. |
