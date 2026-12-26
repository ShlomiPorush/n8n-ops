# n8n-ops: Requirements (v1)

Status: approved v1 product requirements (2026-10-14), implemented and verified in the test stack; not yet released. See [project-foundation.md](project-foundation.md) for what exists.

Environment-specific details (instance names, hosts, local paths) are kept in `docs/private/`, which is not tracked.

## 1. Goal

One place to operate all of our n8n instances:

- Replace the tens of error emails per day (currently deleted unread) with a small number of meaningful alerts.
- Give an AI agent an API that returns the full picture of a failure, not only "something failed".
- Reliable, encrypted backups of workflows and credentials to one or more destinations, with tested restore.
- Make it easy to move workflows between instances and consolidate the 16 instances into a few.

## 2. Target environment

The first deployment target is 16 self-hosted n8n instances on one Docker host, each with its own PostgreSQL database and the public API enabled. Exactly one instance runs in queue mode. Today their failures produce tens of error emails per day, which are deleted because of volume. The current n8n release is 2.44.0 (2026-10-13).

The product is generic and must not depend on the details of this environment. Versions, pruning settings and which endpoints are reachable are configuration, read at registration time or set by the operator. `scripts/discover.sh` helps an operator collect them during installation.

## 3. Verified facts about n8n (checked against n8n 2.44.0 source, not against a live instance)

- `GET /api/v1/executions?status=error&includeData=true` returns the error details (`resultData.error`) on the list endpoint. No per-execution fetch is needed for the basics. Large data is cut at `EXECUTIONS_DATA_MAX_DISPLAY_SIZE` unless `ignoreDataSizeLimit=true`.
- The public API never returns credential secret values, encrypted or decrypted. It returns name, type and ID only. `POST /credentials` accepts plaintext values, so restore through the API works if the values come from elsewhere.
- `N8N_ENCRYPTION_KEY` is not available through any API.
- There is no export or backup endpoint. `export:workflow`, `export:credentials --decrypted` and `export:entities` are CLI only and run on the host.
- `GET /api/v1/discover` (since n8n 2.14.0, released 2026-03-24) returns the calling API key's scopes.
- API key scopes are available without an Enterprise license since 2.14.0 (the docs still say Enterprise only).
- There is no supported way to embed n8n's own canvas with real run data without the viewer being logged in to n8n and the instance being reconfigured. n8n-ops draws its own simple workflow view.

## 4. Architecture

- **Language:** TypeScript.
- **Database:** PostgreSQL. Failed executions are stored in full and must be searchable (JSONB).
- **Deployment:** Docker Compose. `server` can run on any host that can reach the instances; it does not have to run next to n8n. Running it elsewhere means it can still alert when the n8n host itself is down.
- **Components:**
  - `server`: UI, REST API, MCP server, pollers, alerting, scheduler. No Docker socket.
  - `worker` (optional, at most one per Docker host): the only n8n-ops component that uses Docker, through `socket-proxy` (recommended; the proxy holds the socket and allows only ping, listing containers, and exec in the listed n8n containers) or the socket itself. It opens an outbound HTTPS connection to `server`, pulls jobs and reports results. It has no inbound ports. Each instance is assigned to at most one worker.
- **Worker pairing:** "Add worker" in the UI creates a one-time pairing token (expires in 15 minutes). The worker exchanges it for a permanent identity; the token is then invalid. Every worker is listed with status and last seen, and can be revoked.
- **Two operating modes:**
  - **API only (no worker):** monitoring, problems, MCP, workflow map, workflow backups, and moves where credentials are recreated empty. The UI states clearly that credential secrets are not backed up.
  - **With worker:** adds credential secrets in backups, moving workflows with their credentials, and exporting decrypted credentials.

## 5. UI

- **English only, LTR only.** No Hebrew, no RTL, no localization layer, no language setting.
- **Component library:** shadcn/ui primitives, Tailwind CSS, lucide icons, with every visual value a design token. Light and dark themes.
- **Two designs.** Settings → General → Design chooses the look for the whole installation: **Regular** (the default, the look of #29: the page as one floating card on a grey canvas, large page titles with icons, white cards, roomy rows, the Inter typeface) or **Compact** (the v3 design language: denser screens and flat tinted panels). They are one app with the same pages, functions and behaviour; only the look differs. A switch shows at once for the person who saved it, in other open tabs when they come back to them, and on every next page load; it is audited.
- **Layout (both designs):**
  - A top bar with where you are (group, page, opened item), the page's actions and one search for pages, settings, problems, instances and workflows. From 1100px a sidebar that folds into an icon rail (Ctrl+B); down to 761px the icon rail; on phones a tab bar with More, and dialogs as bottom sheets.
  - Home (Overview): key figures, what needs attention, the instances by health, and recent activity.
  - Problems, Instances, Backups, Access: a sortable table with filters kept in the address. From 1000px a reading pane beside it opens the first item and follows the selected row; narrower, an item opens as a sheet.
  - Workflows: table with insights; moving a workflow opens a dialog wizard.
  - Settings: grouped sections beside one form, with one save bar for unsaved changes. Workers and Audit Log: own pages.
- **Problem page:** workflow, node, error text, counter, first and last seen; actions Mark resolved, Mute 24 h, Open in n8n (deep link to the execution). A drawn workflow graph with the failed node highlighted, the failed node's input as a key/value table (raw JSON on demand), recent occurrences, and the other workflows with the same cause.
- **Live updates:** pages update by themselves (server-sent events).
- **Mobile:** home and problem page are designed mobile first (Telegram links open there). Other pages work on mobile but are designed for desktop.
- **Heavy actions** (move, restore): one review screen that lists what will happen, then one confirm button. No typed confirmation or extra password. Result and verification are shown after, and the action is audited.
- A throwaway UI prototype of this layout exists outside the repository (location in `docs/private/`). It is a reference for the look and flow only; its code is not to be reused as production code.

## 6. v1 scope

v1 includes all of A to G except the items listed under "Not in v1". Build order inside v1 is Shlomi's call.

### A. Instances

- **A1** Register an instance with a setup wizard (docs/adr/0002): name, base URL and the Capabilities it is for first; then only what those need, each checked before the next step: API key (encrypted at rest), assigned worker and main, mode (regular or queue) with main and queue worker endpoints, Temporary access policy, backup destinations. The owner can finish later; the instance stays Setup incomplete and does nothing until it is activated. Capabilities can be added (with their checks) or removed later.
- **A3** Instance card: n8n version, active and total workflows, executions in 30 days, open problems, last backup, queue metrics (queue instance), overrides.
- **A4** Periodic API key check. On registration and on every check, read the key's scopes from `GET /api/v1/discover` and turn features on or off to match. Changes in scopes are shown in the UI and written to the audit log. n8n-ops supports n8n 2.14.0 or later and n8n 3, and is tested on both; on an older instance every feature that uses the API is unavailable and the UI says to update n8n. n8n 3 removed nodes that n8n 2 still runs: a workflow with such a node can fail after a restore or a move from an n8n 2 instance to an n8n 3 instance, and n8n-ops does not warn about it (the [n8n 3.0 breaking changes](https://docs.n8n.io/changelog/v30-breaking-changes/) list the removed nodes).
- **A5** For each feature, the UI and the docs list the exact scopes it needs (table built from the n8n source, not from memory). Features whose scopes are missing are shown as unavailable with the missing scopes.

### B. Errors

- **B1** Poll `GET /api/v1/executions?status=error&includeData=true` on every instance. Chosen over Error Workflows because those must be set on each workflow and any workflow without one would be missed. Polling needs no change to the instances.
- **B2** Extract: failing node, error message, stack, the failing node's input, workflow name and version, trigger type, and what the cause is read from: the failing node's type, URL and credential, the answer of the service it called (n8n's error description), and the workflow an Execute Workflow node runs.
- **B3** Group failures into **problems** by their **cause**: the target the failing node talked to and the reason it failed there, read by fixed rules (docs/adr/0003, which replaces grouping by exact error text). A host joins failures across instances; a workflow, credential or node joins them only within one instance. Each workflow and node a problem hit, with one cause, is an **affected workflow** with its own count, first seen, last seen and state; the problem's are those of its affected workflows. The UI allows merging problems manually, and splitting an affected workflow into a problem of its own when a person sees another cause there.
- **B4** Store each failed execution in full before n8n prunes it, encrypted at rest and searchable. Retention is configurable globally and per instance (default 30 days). Poll interval must be shorter than each instance's `EXECUTIONS_DATA_MAX_AGE`.
- **B5 (basic)** Problem states: open, resolved, muted, kept per affected workflow. A problem is open while any of its affected workflows is, muted while none is open and one is muted, else resolved. Resolved automatically after N days without failures (default 7, per affected workflow), manually in the UI for the whole problem or one affected workflow, or with the Telegram button (the whole problem). A failure after resolved is a regression of the same problem. A workflow that starts failing with the cause of a problem joins it: it alerts when the problem is open, regresses it when it is resolved, and stays muted without an alert while the problem is muted. A problem that still fails after its mute ended alerts again at its first failure from then on.
- **B6** First sync of each instance is silent: existing failures are imported without alerts and appear in the UI and the first report.
- **B7** Notifications, see section 7.

### C. Health and queue

- **C1** Health of every main and every queue worker (`/healthz`, `/healthz/readiness`). Endpoints are polled directly when `server` can reach them; when they are only reachable on the n8n host, the n8n-ops `worker` on that host collects them and reports to `server`. Both paths are supported; the choice is per instance. Every check of the main is kept as its health history (1 to 30 days, per instance): its response time and what failed, shown as a chart in the instance's Health tab and readable by agents, with the runs of failed checks in a row.
- **C2** Queue metrics from the queue instance `/metrics`: jobs waiting, active, completed, failed; which queue workers are alive. Same direct-or-worker collection as C1.
- **C3** Alerts: instance down, queue worker down, queue backlog above threshold for longer than N minutes.
- **C4** Version of each instance compared with the latest n8n release, including which instances are below 2.14.0, the minimum n8n-ops supports.

### D. Backups

Workflow-level only in v1. Full-instance backup (`pg_dump` plus `N8N_ENCRYPTION_KEY`) is out of v1; Shlomi already has another tool for it.

- **D1** Per instance, on a schedule: export workflows, and with a worker, `export:credentials --decrypted` through `docker exec`. Decrypted credentials are kept on purpose so they can be moved to systems other than n8n.
- **D2** Every archive is encrypted with **age** on the host where it is produced, using a public key. If no key is configured the job fails; there is never an unencrypted fallback. Keys never appear on a command line or in the repository.
- **D3** Each instance is backed up independently; one failure never stops the others. Status, size, counts and history are stored per instance, with every copy of every run.
- **D4** Retention per destination (default 7 daily, 4 weekly, 6 monthly), applied per instance on that destination. The newest archive is always kept. (Added after v1: until then retention was global with a per-instance override; the upgrade keeps, per field, the largest value in use.)
- **D5** Destinations (added after v1; v1 had one S3-compatible store): S3-compatible storage, a folder on the host mapped into the server container at `/backups`, SFTP with a pinned host key, and WebDAV over HTTPS. Several at once; each is tested before it is saved, and every copy is verified with the archive's size and SHA-256 (the service's own checksum, or reading it back) before it counts. The worker sends the encrypted archive to the server, which keeps it in its data directory until every copy is written, and tries a failed copy again within a day. Each instance backs up to the default destinations, as they change, or to those it chose. The Location of a destination never changes once set; two destinations may not share a Location.
- **D5a** S3 Object Lock per destination (added after v1): every new copy is locked for a number of days in Compliance (default, 30 days) or Governance mode, and retention removes it only after the lock ends.
- **D6** Browse an Archive and restore single items from it, into the same instance or another. The private key is pasted when the Archive is opened, used in memory for each request that reads it, and never stored; credential secrets never leave the server. Tested in a scratch container before v1 is accepted.
  - The Archive page lists its workflows and credentials, compares each workflow with its instance where the API key may read workflows (same, changed and in what, or not found with that key; otherwise it says why it cannot compare), shows a workflow's JSON and downloads it.
  - A Restore brings back one workflow as an inactive copy, or one credential as a new credential. Before it runs, a review lists every action and every field that is not restored. On the same instance a credential the workflow uses is linked when it still exists there (same ID and type, and the same creation time when both sides have one, otherwise the review says the match is by ID and type only); a missing one is created from the Archive's secrets; one that cannot be is removed from the workflow and named. Without the right to list credentials nothing is created and the references stay as they are. Into another instance credentials are created from the Archive. A workflow kept inside an Execute Workflow node is handled the same way.
  - The confirm runs only what was reviewed, once: when anything changed since the review it is refused. A review not confirmed within an hour is dropped. Everything a Restore creates carries its Restore code in the name.
  - A call to n8n that ends in an error is checked in n8n at once: proven written counts as done, refused as failed, anything else as unknown, and the steps after it do not run. An unknown Restore can be checked again by hand and is never retried by itself; the next review of the same item names it. Every Restore is audited with who confirmed it, also when it failed or its outcome is unknown.
  - Copy is the default. A workflow can instead **replace** the existing one, published or not: the archived version becomes the workflow's draft and n8n-ops never publishes it (every write uses `publishIfActive=false`). It is offered only on n8n 2.35.0 or later, on the instance the Archive is from, with an API key that may read and update workflows, when the workflow still exists there, is not archived and has the same creation time as the archived one, and when every credential it uses is linked or created; otherwise the review says why and offers the copy. A published workflow keeps its own settings (a change of settings makes n8n publish again) and the review says the archived settings are not restored; an unpublished one gets the archived settings, and the review shows the settings after n8n merges them. The workflow is read again right before the write and not replaced when it changed since the review. What n8n held right before the write is kept first as the Version before replace, encrypted to the backup key and to the key pasted for the restore, for as long as the restore's record; without it nothing is written. It opens like an Archive from the instance's backup pane and can be restored as a copy or replace the workflow again. After the write n8n-ops reads the workflow and says loudly when it is not what was sent or n8n unpublished it. Accepted risks the n8n API cannot prevent: the write is not conditional, so a save in the n8n editor in the instant before it is overwritten (and not in the Version before replace), and n8n may still see a settings change, publish again and, if that fails, unpublish the workflow.
- **D7** Alert when a backup fails or the last successful backup is older than a threshold (default 26 h), per destination: the alert names the destination, and a destination that recovers says so.
- **D8** n8n-ops backs up its own database nightly, encrypted with the same age key, to the default destinations or those chosen for it.

### E. API and agent

- **E1** REST API with tokens.
- **E5** Agents connect by approval instead of a token made by hand (added after v1). MCP clients use the standard MCP authorization flow (OAuth 2.1: discovery, self-registration, authorization code with PKCE); scripts use the device flow (a code and a link). A signed-in person with two-factor approves each connection on an n8n-ops page that shows who asks, where the browser returns to and what it may do, and may untick instance access. Access tokens last 15 minutes and are bound to one resource; refresh tokens rotate, and a reused one ends the connection. A connection lasts until disconnected and ends after an idle period set in Settings (90 days by default), when agents are turned off, when the public URL changes, or when two-factor sign-in is reset; Disconnect all ends every connection and every waiting request. Tokens and codes are stored only as a hash (device codes, which last 10 minutes, excepted). Agents reach only a closed table of routes, each a read or an act by its effect; agent REST calls carry the policy revision and the kind, and an action whose answer was lost is never sent again by the skill. Every connection is its own identity, belongs to the user who approved it, acts with that user's current role and instances, is listed on the Connected Agents page (each user sees their own, admins see all) and audited. Tokens made by hand remain as an advanced option. Agents that run commands but whose host cannot run the MCP flow use the n8n-ops skill, served by n8n-ops: its command connects with a code and needs nothing installed (Node, Windows PowerShell, or sh and curl), and its connection belongs to the computer user, shared by every agent install of that user.
- **E2** MCP server: list open problems, problem details, full failed execution, instance health, an instance's health history, queue status, backup status, search workflows across all instances.
- **E3** Read only in v1, except E4.
- **E4** Temporary access to n8n instances (added after v1 was implemented). A token allowed to ask requests one or more instances, each with scopes and optional workflow IDs, with a reason and a duration; the approver may change the instances, scopes, workflows and duration before approving, within each instance's policy. Settings decide which instances are open, which scopes may be granted on each (never beyond the instance's API key) and the longest duration. A person approves each request: in the UI, by Telegram button, or through the link in an email. Admins and Operators who act on every instance of a request may decide it; in Telegram they must have linked their Telegram first, and a request's email goes to each of them. A request is sent to Telegram, email or both: the agent may name the channels when its person asks, otherwise the default channels in Settings apply, and a channel that is off or not set up is replaced by the default ones. The agent never receives an n8n key: it calls the n8n public API through an n8n-ops proxy with a temporary key, and n8n-ops checks every call against the scopes n8n declares per operation and the approved workflows, forwards it with the instance's key and records it. Access ends on time, on release by the agent, or on revoke. Agents can find which instance holds a workflow by name, ID, webhook path or tag, but only need to when the instance is not already known.

### F. Consolidation

- **F1** Map of all workflows on all instances: active state, trigger, webhook path or schedule, last run, runs in 30 days, error rate.
- **F2** Duplicates: same structure (same node types and connections, names may differ). Almost unused instance: no executions in 30 days or no active workflow. Shown only; no automatic action.
- **F3** Move a workflow with its credentials to another instance. Before every move the review screen shows: webhook URL changes, Execute Workflow nodes that reference workflows left behind, credentials that will be created. Order: create on target, verify, then deactivate the source. Nothing is deleted. Without a worker, credentials are created empty.

### G. System

- **G1** Local users with roles (Admin, Operator, Viewer), each Operator and Viewer limited to the instances an admin chooses (all, or a list), built on a ready-made auth library (Better Auth): password plus **mandatory TOTP**, lockout after repeated failures. An admin adds a user with an invite link (mailed or copied, valid 72 hours) with which the user chooses a password, changes roles, and disables or enables users; users are never deleted, and one active admin with TOTP always remains. A forgotten password or lost TOTP of an active user is reset from the server CLI only (`reset-password [username]`). Passkeys (added after v1, through Better Auth's passkey plugin) sign in alone, in place of password and TOTP: each must verify the person (PIN or biometrics), and the server refuses one that did not. They are managed on the Account page: added from a live session created within the last day (Better Auth's fresh-session rule) on an account with TOTP on, renamed and deleted from any live session, also while passkeys are off. They work at the public URL in effect, which must use a domain name and HTTPS, belong to its host name, and are audited. TOTP stays mandatory: after the CLI reset, a passkey signs in but the person sets up TOTP again before anything else. The reset keeps passkeys.
- **G2** Audit log: logins, settings changes, scope changes, restores, moves, exports, worker pairing, Telegram button presses, MCP reads.
- **G3** English, LTR, light and dark themes.
- **G4** Settings in the UI: alerts, Telegram, email reports, backup destinations, keys, instance defaults. The account (password, two-factor) and the connected agents and tokens have pages of their own. Instance-related settings (backup schedule, poll interval, alert thresholds, auto-resolve days) have a global default with per-instance override; which destinations an instance backs up to is chosen on the instance. SMTP, Telegram and the destinations themselves are global.
- **G5** First-run setup wizard: the first admin and TOTP (a later user sees only the TOTP step), backup key pair (private key shown once, must confirm it was saved), then Telegram, the first backup destination and first instance (these three can be skipped and finished later; home shows what is missing).
- **G6** Browser sessions end on three clocks, set under Settings → Sign-in security (added after v1): an idle timeout after the last real input (keys, pointer, wheel, touch; default 60 minutes, can be off, at least 5), a maximum length from sign-in whatever the activity (default 12 hours, 1 to 720), and a lifetime after the last request of any kind, polling included (default 24 hours, 1 to 720). Polling never counts as activity. The page asks a minute before an idle sign-out, after checking with the server so input in another tab counts, and says so five minutes before the maximum length. An ended session answers every request with its reason, the sign-in page says why, and the end is audited once. A session that replaces another (password change, two-factor enrolment) keeps its sign-in time. A longer limit, or the idle timeout turned off, signs out every other session of the account, and the browser that saved it says so; a shorter one applies to sessions already open. Agents and tokens are not affected.

### Not in v1

- **A2** Automatic discovery of new containers.
- Full-instance backup and restore (`pg_dump`).
- Problem notes.
- Write actions through REST or MCP.

## 7. Alerts

The system must not recreate the inbox that is deleted today. This is a hard requirement.

**Telegram (real time), only for:**

1. A new problem.
2. A regression.
3. Instance down, queue worker down, queue backlog (C3).
4. Backup failed or late (D7).

**Rules:**

- Each problem alerts once. Further failures only increase its counter.
- New problems are held for a grouping window (default 2 minutes). New problems with the same cause in that window go out as one message listing all affected workflows.
- A workflow that later fails with the same cause, while the original message is less than 60 minutes old, **edits** the original message (for example "8 workflows affected") instead of sending a new one.
- Health and worker alerts are sent without a window, once the main or a queue worker failed a number of health checks in a row (3 by default, 3 to 20, per instance). A passing check starts the count again; a collection that was not collected counts neither way.
- Messages are queued in the database and retried every 5 minutes on failure, respecting Telegram's `retry_after`. There is no hourly cap.
- Messages have buttons "Resolved" and "Mute 24 h". Telegram calls n8n-ops by webhook, verified with the secret-token header, and presses are accepted only from the configured chat. Every press is audited.
- The chat ID is configuration.
- Forum topics (added after v1): in a group with topics, an ordered list of routes sends an alert to the topic of the first route it matches, by instance, workflow name pattern or workflow tag (health and backup alerts match by instance only), else to a default topic, else to General. Access requests have a topic of their own. Grouping and edits stay within one topic. When a topic is gone, the message goes to General with a line saying so.

**Email (reports):** daily and weekly report with open problems by instance, top failing workflows, health incidents, backup status, version drift. Schedule configurable.

Everything else is visible only in the UI and the API.

## 8. Security and data handling

- The UI is reachable from the internet behind a reverse proxy with TLS or behind Cloudflare Access. Login requires TOTP.
- Secrets (instance API keys, SMTP, Telegram token, backup destination credentials) are encrypted at rest with an app key generated in the UI on first run and stored in a file in the data volume. Not in environment variables, not in the repository.
- Backups use age with a public key on the server; the private key exists only with Shlomi (password manager). An attacker on the server cannot read any archive.
- Failed executions may contain customer data: encrypted at rest, retention limited.
- Only the worker uses Docker, by default through a socket proxy that alone holds the socket and allows ping, listing containers, and exec in the listed n8n containers. Neither has inbound ports.
- With an instance checked through the worker and its main container named, the worker reads health, readiness, metrics, the execution mode and the version inside the main container, and in queue mode finds the n8n queue workers in the main's Compose project (one n8n instance per project) and checks each one inside its container. Listing containers gives the worker, for every container on the host, its name, image, command and arguments, labels, ports, state, networks and addresses, and mounts with host paths, but not its environment. Secrets put in commands or labels are therefore visible to the worker; only the names and states of the queue workers leave it. Inspecting a container, which shows its environment, stays refused. Exec in a queue worker container is granted only by listing it, like the main.
- API keys for n8n are read-only by default. Write scopes are optional and enable only the features that need them.
- The repository is public: no environment-specific names, addresses or secrets in it.

## 9. Prerequisites on production instances

These change and restart production containers. They are Shlomi's call and are done by him or with his explicit approval.

- Queue instance main: `N8N_METRICS=true`, `N8N_METRICS_INCLUDE_QUEUE_METRICS=true`.
- Queue instance workers: `QUEUE_HEALTH_CHECK_ACTIVE=true`.
- One API key per instance for n8n-ops (read only, plus write scopes where moves or restores are wanted).
- Turning off the old error emails, after a period of running in parallel: Shlomi.

## 10. Open items

1. **Scope table per feature (A5):** to be built from the n8n source during implementation.

## 11. Acceptance for v1

- All 16 instances registered and polled; failures grouped into problems; first sync silent.
- Telegram receives only the events in section 7, with grouping and message edits working; buttons work.
- Daily email report arrives.
- An agent can retrieve full failure details through MCP.
- Backups of all instances land encrypted in S3; one single-workflow restore is performed in a scratch container and verified.
- One workflow is moved between two instances in a test and verified.
- Login with TOTP works; the setup wizard works on a fresh install.
