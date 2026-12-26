# n8n-ops Project Foundation

Status: Foundation and all v1 features implemented (2026-10-14). Released as 0.1.0 (2026-10-22).

This document separates what exists in the repository from what is still planned. A planned item does not exist until its status and verification evidence say otherwise. Product behavior is specified in [requirements.md](requirements.md).

## Current truth

- Public repository `ShlomiPorush/n8n-ops`, default branch `main`, MIT license. GitHub settings match the owner's other public repositories: secret scanning with push protection, Dependabot security updates and vulnerability alerts on, Actions default token read-only, no rulesets or branch protection, default labels.
- pnpm workspace with `apps/server`, `apps/web`, `apps/worker` and `packages/shared`. Every v1 feature in `requirements.md` is implemented: sign-in with TOTP and setup, instances and scopes, problems and alerts, health, reports, the worker, backups and restore, the workflow map and moves, MCP and REST, settings with overrides, the audit log and live updates.
- Container images for `server` and `worker`, a production Compose file, a development Compose template, the four workflow scripts, path-filtered CI and Dependabot exist.
- `scripts/discover.sh` is a read-only operator tool. It has not been run against a production host; the product does not depend on its output.
- Tooling runs in containers. The development machine needs WSL with Docker only; Node.js, pnpm, shellcheck and shfmt come from the toolchain image.
- `docs/private/` exists only locally and is ignored. It holds environment-specific notes.

Verified locally on 2026-10-14 in WSL (Docker 29.8.2): `scripts/verify.sh` full sweep passes (guards, Biome, types, Vitest, builds, a healthy non-root stack, the readiness endpoint, two Playwright tests); `scripts/local.sh start`, `status`, `down`, `start` again with data kept, and `nuke` with and without confirmation; `scripts/release.sh` argument and preflight refusals. CI results are recorded on the pull request that introduced the foundation.

## Product intent and boundaries

- **Problem:** a team running many self-hosted n8n instances gets tens of failure emails per day and ignores them; backups are unreliable; moving workflows between instances is manual.
- **Product:** one self-hosted web application that monitors n8n instances through their public API, groups failures into problems, sends a small number of Telegram alerts and email reports, exposes failures to AI agents over MCP and REST, backs up workflows and credentials encrypted to one or more destinations, and helps consolidate instances.
- **Users:** one operator (single local account). Agents connect by approval (OAuth) or use read-only tokens made by hand.
- **Stage:** v1 released as 0.1.0 (2026-10-22); production deployment and acceptance pending.
- **Deployment shape:** Docker Compose. `server` and its PostgreSQL run on any host that can reach the n8n instances. An optional `worker` runs on each n8n Docker host.
- **Non-goals for v1:** full-instance backup (`pg_dump`), automatic container discovery, write actions over REST or MCP, multiple users or roles, localization.

## Preparation decisions

| Decision | Status | Choice | Rationale |
|---|---|---|---|
| Publication posture | Approved | Public-ready; repository is public | Free CI. Environment-specific details live only in ignored `docs/private/`. |
| Repository language | Approved | English everywhere; no Hebrew in tracked files | Public-ready posture; the product has no localization. |
| Runtime shape | Approved | Docker Compose: `server`, `postgres`, optional `worker` per n8n host | Only `worker` has the Docker socket. |
| Language and runtime | Approved | TypeScript on Node.js 24 LTS (24.21.0) | Same ecosystem as n8n. |
| Package manager | Approved | pnpm 12 workspaces, pinned through `packageManager` and corepack | Three deployables sharing types. pnpm 12 runs install scripts only for packages listed under `allowBuilds` in `pnpm-workspace.yaml`. |
| Server framework | Approved | Hono with `@hono/node-server` | Small, typed. |
| Database | Approved | PostgreSQL 18 with Drizzle ORM and Drizzle migrations (postgres.js driver) | JSONB search of stored executions; Better Auth supports Drizzle. |
| Authentication | Approved | Better Auth: one user, password plus mandatory TOTP | Arrives with the first feature. |
| UI | Approved | React 19, Vite 8, Tailwind CSS 4, shadcn/ui (Vega style), lucide icons; served by `server` | Chosen from a prototype; English and LTR only; light and dark themes. |
| TypeScript | Approved | 6.0 | 7.0 is out, but the ecosystem templates still target 6.0. |
| Format and lint | Approved | Biome 2 | One tool for TS, JSON and CSS. |
| Tests | Approved | Vitest for unit tests, Playwright for end to end | Integration runs against the real container stack. |
| Bundling | Approved | esbuild bundles `server` and `worker` into single files; Vite builds `web` | Runtime images need no `node_modules`. |
| Workflow scripts | Approved | WSL Bash under `scripts/`, tooling in the toolchain container | Host needs Docker only. |
| Release artifact | Approved | `ghcr.io/shlomiporush/n8n-ops` and `ghcr.io/shlomiporush/n8n-ops-worker`, SemVer tags plus `latest` | Release publishes images only; deploying is the operator's action. |
| Versioning | Approved | SemVer in the root `VERSION` file, which both images copy and report; `CHANGELOG.md` with `Unreleased` | One product version for both images. |
| License | Approved | MIT | Owner's choice. |
| UI localization baseline | Approved override | No Hebrew, no RTL, no localization layer | The owner decided the product is English only. |
| GitHub configuration | Approved | Same as the owner's other public repositories; no rulesets | Owner's standard. |

## Publication and language policy

- Tracked files, commit messages, Issues and pull requests are in English. `scripts/verify.sh` fails on Hebrew characters in any non-ignored file.
- No environment-specific names, hostnames, IP addresses, instance lists or secrets in tracked files.

## Architecture

| Component | Responsibility | Path | Status |
|---|---|---|---|
| `server` | Better Auth, API for the UI, REST (`/api/v1`) and MCP (`/mcp`) for agents, pollers, alerts, reports, backups, scheduler, server-sent events; serves the built UI. | `apps/server` | Implemented |
| `web` | Variant D UI: sidebar shell, Overview, Problems, Instances, Workflows, Backups, Workers, Settings, Audit log, login and setup | `apps/web` | Implemented |
| `worker` | Pairing, job polling, n8n CLI exports through the Docker socket, age encryption, upload to a presigned URL, host-side health probes | `apps/worker` | Implemented |
| `shared` | Schemas, API key capability table, tar format; `@n8n-ops/shared/archive` (Node only) for sealed archives | `packages/shared` | Implemented |
| Database schema | Drizzle schema for all features; migration `0000_initial` | `apps/server/src/db`, `apps/server/drizzle` | Implemented |
| Images | Multi-stage builds; runtime runs as `node` (UID 1000) with a health check | `docker/server.Dockerfile`, `docker/worker.Dockerfile` | Implemented |
| Toolchain image | Node, pnpm, git, jq, shellcheck, shfmt for scripts and CI | `docker/toolchain.Dockerfile` | Implemented |
| Discovery script | Read-only inventory of an n8n Docker host | `scripts/discover.sh` | Exists, not run on a production host |
| Update script | Moves a deployment to a release with docker rollout, without downtime | `scripts/update.sh` | Exists, tested on a disposable stack |

Boundaries: only `server` opens the database; `worker` never receives database credentials; `server` never mounts the Docker socket; credential secrets will exist in plaintext only inside `worker` memory and are age-encrypted before leaving the host.

## Repository root

| Root file | Git tracking policy | Why this exact root location is required | Status |
|---|---|---|---|
| `README.md` | Tracked | GitHub and contributor convention | Exists |
| `AGENTS.md` | Tracked | Agent instruction discovery | Exists |
| `LICENSE` | Tracked | GitHub license detection | Exists |
| `CHANGELOG.md` | Tracked | Release workflow and contributor convention | Exists |
| `.gitignore` | Tracked | Git reads it from the root | Exists |
| `.gitattributes` | Tracked | Git reads it from the root; enforces LF | Exists |
| `package.json` | Tracked | pnpm workspace root | Exists |
| `VERSION` | Tracked | Product version: the last release, updated only by the Release workflow; copied into both images | Exists |
| `pnpm-workspace.yaml` | Tracked | pnpm requires it at the workspace root | Exists |
| `pnpm-lock.yaml` | Tracked | pnpm writes the lockfile at the workspace root | Exists |
| `biome.json` | Tracked | Biome 2 rejects a configuration outside the scanned root ("nested root configuration"); `--config-path` to `config/` does not work for a repository-wide check | Exists |
| `docker-compose.yml` | Tracked | Production deployment contract | Exists |
| `.env.example` | Tracked | Environment contract read by Compose | Exists |
| `docker-compose-dev.yml` | Ignored | Machine-local development stack used only by `scripts/local.sh`; created with `cp docker/docker-compose-dev.example.yml docker-compose-dev.yml` | Created per machine |
| `.env` | Ignored | Real environment values for a deployment | Created per deployment |

Shared TypeScript settings are in `config/tsconfig.base.json`. Dockerfiles, their per-Dockerfile ignore files, the development Compose template, `docker/n8n3/docker-compose.yml` (the n8n 3 image, see `scripts/verify.sh`), `docker/verify-queue.yml` and `docker/env/*.env.example` are in `docker/`. The examples hold no secret: the scripts make each stack's env files from them with new random secrets (AGENTS.md, Secrets).

## Containers

| Service | Runtime user | Health check | Persistent state | Host directory | Named volume | Backup lifecycle |
|---|---|---|---|---|---|---|
| `server` | `node`, UID 1000 (the entrypoint starts as root to hand `/data` to `node`, then drops) | `node dist/healthcheck.js` calls `/healthz/ready` (database reachable) | App secrets key file (from the first feature on); encrypted archives waiting for their copies (`/data/spool`); archives of folder destinations (`/backups`) | `./data` and `./backups` (production), `${N8N_OPS_DATA_DIR}/server` and `${N8N_OPS_DATA_DIR}/backups` (development) | None | Operator downloads the key from Settings; never in the repository. `./backups` holds backups, so it belongs on another disk or with another destination |
| `postgres` | `postgres`, UID 999 (official entrypoint drops privileges) | `pg_isready` | Database files | `./postgres-data` (production), `${N8N_OPS_DATA_DIR}/postgres` (development) | None | Nightly encrypted dump to the backup destinations (requirement D8) |
| `worker` | `node`, UID 1000 (the entrypoint starts as root to hand `/data` to `node` and, without the proxy, to add the Docker socket's group, then drops); Docker through `socket-proxy` | `node dist/healthcheck.js` checks that the worker process marked itself alive in the last minute; a server it cannot reach shows as the worker being offline in n8n-ops, not as an unhealthy container | Worker identity file (planned) | `./data` beside the compose file that Add worker generates (production), `${N8N_OPS_DATA_DIR}/worker` (development) | None | Re-pair on loss |
| `socket-proxy` | root, only to open the Docker socket that root owns; all capabilities dropped, no new privileges, read-only | `./healthcheck` | None | None | None | Not applicable |

Socket access is root-equivalent on the host even for a non-root process. It is accepted for `worker` and `socket-proxy` only and contained by no inbound ports, outbound HTTPS, a revocable identity, no database credentials and, with the proxy, an allowlist of ping, listing containers (never inspecting one) and exec in the listed n8n containers on an internal network. `scripts/local.sh status` and `scripts/verify.sh` fail if any process of `server`, `postgres` or `worker` runs as UID 0, and check the proxy's restrictions instead (`check_socket_proxy`). Rootless Docker and user namespace remapping are not supported: the proxy relies on root in the container owning the socket.

Development data lives in `${XDG_DATA_HOME:-~/.local/share}/n8n-ops-dev` on the Linux file system (PostgreSQL does not work reliably on `/mnt/c`). Verification uses a temporary directory and removes it.

## Foundation implementation

| Order | Deliverable | Status | Evidence |
|---|---|---|---|
| 1 | Repository baseline | Done | Workspace builds; lockfile committed |
| 2 | Toolchain container | Done | All scripts run on WSL without Node installed |
| 3 | Runtime and development environment | Done | Stack healthy; UIDs 1000, 999, 1000; no `build:` in Compose files |
| 4 | Local workflow | Done | `start`, `status`, `down`, data kept, `nuke` confirmed and refused |
| 5 | Verify workflow | Done | Full sweep passes locally and in CI |
| 6 | Try PR workflow | Done | Exercised against the foundation pull request (see the pull request) |
| 7 | Release workflow | Done | `scripts/test-release.sh`, a rehearsal against a local registry, and the 0.1.0 release |
| 8 | Path-filtered CI | Done | Change detection, guards, verify, summary job |
| 9 | Dependency management | Done | `.github/dependabot.yml` for npm, Actions, Docker and Compose. The n8n 2 and n8n 3 images are in separate folders and get no major updates, so that no update replaces one with the other |
| 10 | GitHub configuration | Done | Matches the owner's standard; nothing changed |

Deferred from the foundation, with reason:

- None. Integration and end-to-end tests run against a disposable n8n 2 or n8n 3 and S3Mock in the test stack; the backup destination stores are also tested against OpenSSH (SFTP) and rclone (WebDAV over HTTPS), and the database upgrades against a real PostgreSQL.

## Workflow contracts

All scripts: Bash inside WSL (or any Linux with Docker), `#!/usr/bin/env bash`, `set -euo pipefail`, LF, executable, repository root from the script location, Node tooling inside the toolchain container. Shared helpers are in `scripts/lib/common.sh`.

- **`scripts/local.sh`** `build | up | start | down | status | logs | nuke`. `start` and `up` make the stack's secrets once in `<data dir>/env` and check them. Builds `n8n-ops-server:dev` and `n8n-ops-worker:dev`; requires root `docker-compose-dev.yml` and never falls back to the production file; `start` waits for health and checks runtime UIDs; `down` keeps data; `nuke` asks for the word `nuke` and deletes only a directory whose name starts with `n8n-ops-dev`.
- **`scripts/verify.sh`** `[--changed [BASE]] [--guards-only] [--skip-guards] [--skip-integration] [--design regular|compact] [--only checks|integration|e2e]`. Guards: Hebrew, Compose `build:`, shellcheck, shfmt, executable bits, `scripts/test-release.sh`, `scripts/test-ci-result.sh`, `scripts/test-discover.sh`, `scripts/test-try-pr.sh`. Checks: Biome, `tsc`, Vitest, builds (filtered to changed packages and dependents with `--changed`; shared root files force a full run; documentation-only changes skip checks), and that the database schema needs no migration it lacks. Integration: builds `:verify` images, fails when either image lacks its health check or the server image the `docker-rollout.pre-stop-hook` label `node /app/dist/drain.js`, starts the stack from `docker/docker-compose-dev.example.yml` and `docker/verify-proxy.yml` (its socket proxy also allows exec in the queue checks' main and queue workers) with a temporary data directory, checks UIDs and readiness, that the socket proxy was made from those files, and that it refuses exec in other projects' containers, another replica and another service, runs the server integration tests once (database upgrades, and each backup destination store against S3Mock, an OpenSSH server and rclone WebDAV over HTTPS, started beside the stack and removed after), checks the n8n queue workers against an official n8n in queue mode started beside the stack from `docker/verify-queue.yml`, once on n8n 2 and once on n8n 3 (found and checked by the stack's worker through its socket proxy: ready, not ready while Redis is stopped, down once stopped; then, through a socket proxy of the queue project used only by a probe container, a refused main reported with its queue workers, the lines n8n-ops computes for it applied to that proxy until the probe reads inside, inspection and commands in an unlisted container still refused, and a refused exec inspection; `scripts/lib/queue-proxy-override.mjs` turns a report into those lines with the server's function), runs Playwright from the official image once per design on a fresh stack each time, Regular on n8n 2 (the image in the development template) and Compact on n8n 3 (`docker/n8n3/docker-compose.yml`) (`--design` picks one), then removes everything. External images start to download in the background when the script starts (three tries each, images already present are not pulled again) and are waited for right before their first use. `--only` runs the guards (unless `--skip-guards`) and one part: `checks` (everything before the stack), `integration` (images, one stack in the regular design with its UID, socket proxy and readiness checks, the server integration tests and the queue checks) or `e2e` (images and the Playwright suite, each design on a fresh stack, which also gets the UID and socket proxy checks). `--changed` decides for each part as it does for a full sweep.
- **`scripts/try-pr.sh`** `<number> [--any-author] | status | restore`. Before anything is fetched or changed, refuses a pull request that the owner of the github.com repository `origin` points at did not open (asked with `gh api --hostname github.com`; `--any-author` skips only this check), a `server`, `worker` or `socket-proxy` in `docker-compose-dev.yml` that Compose renders, with what they depend on and their networks, other than the template's, a running `socket-proxy` not made from the template (`check_socket_proxy_config`, by its `com.docker.compose.config-hash` label), and an `n8n-ops-dev-n8n-1` that is missing or belongs to another project; the template's proxy allows exec only in that container. `scripts/test-try-pr.sh` covers these checks. Fetches the pull request into a worktree under `~/.cache/n8n-ops/try-pr`, dumps the development database, rebuilds only affected images, restarts only those services, confirms the running image is the new one. `restore` puts back the previous images and the database and removes the worktree. Never merges, pushes or touches the checkout.
- **`scripts/release.sh`** `--target ghcr --bump <patch|minor|major> [--skip-verify --expect-sha SHA] [--dry-run]`, run by the Release workflow. Preflight: on `main`, clean, in sync with `origin/main` and, with `--expect-sha`, at the verified commit; release notes under `Unreleased`; a migration added since the newest tag whose first line is `-- rollout: downtime` needs a `Needs downtime` entry there; the newest tag's migration journal stays an unchanged prefix with strictly increasing timestamps, and no released migration file changes; tag and image version unused (a registry or GitHub that cannot be read stops it). Then full verify unless `--skip-verify`, version and changelog update, release commit of exactly `VERSION` and `CHANGELOG.md` and an annotated tag pushed together (`--atomic`), both images built from the tag with provenance, an SBOM and the commit as `org.opencontainers.image.revision`, both images also with `n8n-ops.rollout-from` (the newest version whose CHANGELOG section in the tag has an entry starting `- **Needs downtime.**`, else the version itself; an image resumed from the tag must carry the same value; see `docs/deploy.md`), `:latest` moved once both are published, and the GitHub Release from the version's CHANGELOG section. When the newest tag has no GitHub Release, the run finishes that version instead: images built from the tag are reused, an image of that version from another commit stops it. `VERSION` holds the last released version; the images read their copy of it. Never deploys.
- **`scripts/update.sh`** `[X.Y.Z]`, copied beside a deployment's `docker-compose.yml` and `.env` and run from there, not from the repository. One run at a time (`flock` on the folder). Refuses to run with `VERSION` exported in the shell (docker rollout sets a `VERSION` of its own). Resolves and pulls the release with `VERSION` set for those Compose commands only; finds the services that run the `n8n-ops` or `n8n-ops-worker` image (by image, as Compose resolves it, not by name); refuses a resolved tag that is not a release (such as an empty `VERSION` in `.env`), and one whose image tag is not the release, or that has a `container_name`; pulls; refuses, before `.env` changes, a server service that is not exactly one healthy container whose image has a release version, a new server image whose version is not the release or whose `n8n-ops.rollout-from` is missing or newer than the running release, and a service with stopped containers beside a running one (docker rollout would replace only those), pointing to the update with downtime in `docs/deploy.md`, and a downgrade, pointing to restoring the database backup; a server already on the release is not rolled; then, reading each service's containers right before acting, rolls the server and then the worker with docker rollout and `--wait-after-healthy 3` (`docker compose up -d --no-deps --wait` for a worker that is not running). Whether a service is on the new release is read from the images its running containers use, not from the exit code alone. Right before the first service is acted on, every `VERSION` line of `.env` as it is then is set to the release, writing into the existing file (owner, mode and symlink target stay; a write cut short leaves the full text in a private `.env.update.*` file); when that service does not end up running the new image, the lines go back to the release Compose resolved before. When Docker cannot say what runs, `.env` is left as it is. It ends by reading the version the server reports at `/healthz/live` from inside its container. `SERVICES` limits it to the services named, in the same order; `ROLLOUT_TIMEOUT` (default 180 seconds) bounds each wait.
- **`scripts/ci-result.sh`** `--sha SHA (--wait | --expect-run ID)`, run by the Release workflow. Finds the newest CI run of the commit: runs of the workflow file `ci.yml` (by its workflow id) with that head commit on `main`, started by `push` or `workflow_dispatch` (never pull request or scheduled runs; the CI a release runs through `workflow_call` belongs to the Release run and is not listed under `ci.yml`), newest by creation time, judged by the run's current record (its latest attempt), with exact values compared inside `jq`. `--wait` waits for a queued or running one (30 minutes of elapsed time, looking again every 30 seconds and selecting again each time; each API call is limited to 30 seconds) and prints `reuse=true` only when it ended in success; anything else, including an API answer that fails or is unexpected or more runs than one page, gives `reuse=false`. `--expect-run` repeats the selection without waiting and fails unless the newest run is still that run and succeeded. Prints `reuse=`, `run_id=` and `reason=` for `GITHUB_OUTPUT`; needs `gh` and `jq`. `scripts/test-ci-result.sh` runs it against a stand-in `gh`.

## CI

`.github/workflows/ci.yml`: `Detect changes` (paths filter: anything except documentation), `Guards` (always), then side by side the parts of the script, each with `--only`: `Checks`, `Integration`, and `E2E (regular)` and `E2E (compact)` (one job per design, with `--design`); together they run what a full sweep runs, the design-independent parts once (only when code changed on pull requests; always on `main`, manual runs, the Release workflow and the weekly Monday sweep), `CI summary` (fails if any job failed or was cancelled; skipped jobs count as success). Pull request runs cancel superseded runs; `main` runs are never cancelled. Actions are pinned to commit SHAs; the token is read-only except `pull-requests: read` for change detection.

`.github/workflows/release.yml` (**Release**, run by hand on `main` with patch, minor or major): `Find a green CI run` (`scripts/ci-result.sh --wait`, with `actions: read`) reuses the newest CI run of the commit on `main` when it succeeded; otherwise, or when its result cannot be read, `Verify` calls `ci.yml` (`workflow_call`) on the commit as before. `Release` runs only on `main`, after the find succeeded and either a reused run (with `Verify` skipped) or a green `Verify`; it repeats the selection right before publishing when it reuses a run (`--expect-run`, stopping if a newer run appeared or the run started again), then runs `scripts/release.sh --skip-verify --expect-sha <that commit>` with `contents: write`, `packages: write` and `actions: read` for that job only. Runs never overlap and a running release is never cancelled; a press while one runs waits, and a later press replaces one that is still waiting. To continue a release that stopped, start a new run (Run workflow): after the release commit is on `main`, "Re-run failed jobs" keeps the old commit and stops at `--expect-sha`. CI's concurrency group carries the workflow name, so a release's CI is never held behind or replaced by the CI of `main`. The release commit is pushed with the workflow token, which does not start the CI of `main` again; it changes only `VERSION` and `CHANGELOG.md`. So a run that finishes a stopped release, whose commit is then the release commit, finds no CI run to reuse and runs the CI itself.

## Known unknowns

| Question | Why it matters | Needed | Owner |
|---|---|---|---|
| Where `server` is hosted (the reverse proxy is Traefik) | Production deployment only | Decide before the first deployment | Shlomi |
| Encrypted versus searchable stored executions (B4) | Stored executions are plain JSONB for search; at-rest protection relies on the database host | Owner decision | Shlomi |

## Next step

Production deployment and the production prerequisites in `requirements.md` section 9. Accepting v1 (section 11) needs the real instances, Telegram and storage.
