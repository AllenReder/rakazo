# AGENTS.md

Rules a check cannot hold. `pnpm checks`, `pnpm lint`, typecheck and the PR metadata job enforce the rest, and each failure names its fix: run them before pushing and follow what they say.

## Product

- Public repository: never commit secrets, `.env` files, private URLs, personal or customer data, or real production data; use fake placeholders. If private data appears, stop and alert the maintainer.
- One product across web, Electron (hosts the web UI) and Expo mobile. Shared behavior, contracts, API logic and reusable UI go in packages; only native navigation, storage, permissions and interactions stay per platform. A core workflow covers every applicable surface or degrades safely for a stated reason. Exact (the Rust app) is alpha: change it only when required.
- No hosted vendor is required to run the core product. A vendor service is welcome when it meets a general need, sits behind a provider-neutral interface in `packages/adapters/src/providers/<family>/<id>/`, and stays off until configured; build the feature behind the interface rather than dropping it. No one-off integrations with a niche company's own API. Outside adapters, declare capabilities in the provider's descriptor and render labels and defaults the server sends. User-picked names (messaging apps, model providers, the integrations catalog) are product data in `packages/core/src` catalogs. Rarely used packages load with dynamic `import()` once configured.
- Configure providers and models through the shared connection settings and standard protocol capabilities, never provider- or model-specific environment variables.
- A/B tests: register in `packages/contracts/src/experiments.ts` (first variant is the control), read with `experiments.variant(key, subjectId)`, tag judged events with `experiments.tags(...)`. They run only when `EXPERIMENTS` lists the key.
- Lifecycle email wording never lives here, only keys and `{placeholders}` (`packages/auth/src/email-copy/email-keys.ts`).

## UI

- Use the `ui-design` skill for any UI work.
- Start by asking what can be removed. Show advanced capability only when relevant; no explainer text that repeats the interface. Minimal never means unexplained: a newcomer can tell what each control acts on, a picker carries a label, one job uses one kind of control, and no raw id reaches the screen. Order lists by what matters most to users.
- On mobile use native controls (Expo UI SwiftUI, native header items, menus, alerts, pickers, switches) wherever they exist.

## Architecture

- Frontends express intent and render state; the backend owns orchestration, authorization, validation, retries, recovery and provider translation.
- Work starts at once in the process that has it: never wait on a queue, worker slot, global cap or polling loop. Graphile Worker is only the durable backup: record a keyed backup job in the same transaction (run-at = attempt timeout plus margin), do the work after commit, delete the job on success, move it to now on a clean failure. Limit only the specific resource that needs it; coordinate across processes with Postgres transactions, leases and notifications. Sweeps are a slow safety net. Delivery is at-least-once, so make side effects idempotent.
- Clients never poll: read once, then re-read when the server publishes a content-free signal on a narrow topic over `notifications.subscribe` after the write commits. Reconnect, focus and foreground are the catch-up.
- Migrations must keep working with the previous release's code (it runs alongside during deploys). Drop a column or table in a migration whose first line is `-- deferred`, and make a dropped column nullable or defaulted while it waits; rename by add, backfill, switch, then deferred drop. Code kept only for the previous release carries `compat-shim(after vX.Y.Z)`.
- A refusal the caller caused is a domain error extending `ClientError` from `@rakazo/core`; let it propagate.
- Treat auth, secrets, sandbox boundaries, host commands and integrations as security-sensitive.
- Keep model-facing text in `*.prompt.ts` and `*.tool-definition.ts` (`docs/prompts.md`). State the general rule in the fewest words that preserve behavior. Keep per-run data out of the cached prefix.
- Keep `threads/send` and `assembleRunTurn` within the DB query budget (`apps/api/src/threads/thread-send-db-budget.postgres.test.ts`) and preserve the hot-path cache and deferred-discovery invariants in `docs/response-timing.md`.
- Let the model interpret intent across languages, typos and paraphrases. Avoid matching user phrases with regexes in code or prescribing exact trigger words in prompts. Enforce permissions and validate structured actions in code.
- For prompt or tool description changes, report the evals you ran and their results under `## Tested` (`pnpm test:evals:compare`). If you skipped them, say “Evals not run” and explain why.

## Code and tests

- Keep code simple: reuse existing primitives and one source of truth, no speculative abstractions or unused flexibility. Comment only when the code cannot explain why. Group files into topic folders.
- Add a test only for a behavior no existing test would catch breaking; call functions directly instead of mocking modules. Tests are deterministic and offline. Process-starting tests go in `vitest.processes.json`.
- Do not write tests that: exercise plain Zod, framework, or runtime primitives with no custom logic; mirror static copy or RN styles; echo arguments through mocks on thin wrappers; or duplicate coverage already in shared package or `.postgres.test.ts` suites.
- Leave the desktop and web E2E suites to CI; run the tests that cover your change locally.
- Marketing pages (`apps/www`) may name vendors and need no new tests; check them visually and with a build.

## Pull requests

- One feature or fix per PR. Write title, description, commits and replies for a public reader: plain words, no business metrics, nothing that identifies a person, machine or account.
- Description: `## What` (plain-language), `## Why` (product reason), `## Changes` (decisions a reviewer needs, at most ~8 bullets), optional `## Risk`, `## Tested` (kinds of tests, what was not tested). Under ~350 words. For schema, UI or prompt changes, say why a smaller change would not do; quote any new user-facing copy and why it must be there. Embed the CI screenshot for UI changes.
- After opening a PR, follow `.agents/skills/pr-watch/SKILL.md` until CI and review bots finish. Before fixing a bot finding, decide whether the code belongs; refute wrong findings with evidence instead of adding guards, and fix real ones in one push.
- When reviewing a PR, judge it against this file and recommend removing code that does not belong.
- New convention that can be checked mechanically: add a check under `scripts/checks/` (see its README) instead of prose here.

## The `personal` branch

This section exists only on `personal`. Pull request branches start from `upstream/main`, so it stays out of upstream.

- `personal` is the fork owner's self-hosted edition: an upstream release, the owner's open upstream pull requests, and the native Telegram client. It runs on the owner's live server and Mac, so treat its head as production.
- It is long-lived and shared. Merge into it and push normally, keeping published history intact.
- Merge upstream releases rather than `main`: every week or two, or sooner for a security fix or a wanted feature.
- `docs/personal-changes.md` lists everything `personal` has that its upstream release lacks. Update it in the same change that adds, updates or drops an item.
- A feature, an upstream pull request or an upstream release enters through a pull request in the fork (`gh pr create -R <fork> --base personal`), merged with a merge commit so ancestry survives. Small fixes, wording, docs and follow-ups to a feature already here are pushed directly.
- To bring in an upstream pull request, merge its branch if that adds only its own commits. If the branch also contains newer upstream `main`, pick its commits with `git cherry-pick -x` on a branch from `personal`.
- A fix to a feature with an open pull request goes on that pull request's branch, then comes here. Telegram work, and code that joins two open pull requests, belongs only here. The description format above applies to upstream pull requests; one in the fork needs what changed, why and how it was tested.
- Prefer new files and small hooks into upstream code, so later merges stay cheap. Once upstream merges a feature, its version replaces ours.
- A migration that has run on the live server is frozen: keep its folder name and SQL, and correct it with a new migration.
- Name builds with tags such as `personal-v0.47.0-1`. A tag starting with `v` would run the fork's release workflows. Keep the version in `apps/desktop/package.json` equal to upstream's, because a suffix sorts below the plain release.
- Switching the live server and replacing the installed Mac app each need the owner's approval at that time. Use the `personal-update` skill to update, deploy, roll back or tag.
