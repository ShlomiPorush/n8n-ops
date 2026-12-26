# n8n-ops

An operations console for teams that run many self-hosted n8n instances.

- **Failures without the inbox.** Reads every instance's failed executions, groups them into problems by cause (what the failing node called, such as a host or a credential, and what that service answered) and sends one Telegram alert per problem. Several workflows failing for the same cause become one message, which later failures edit instead of repeating. Daily and weekly email reports cover the rest.
- **Health.** Main processes, queue workers and queue backlog, with an alert when something goes down and when it recovers.
- **Agents.** A read-only MCP server and REST API return the full picture of a failure: the failed node, its input, the stack and the stored execution.
- **Backups.** Workflows and credential secrets, encrypted on the n8n host with your public key, written to one or more destinations (S3-compatible storage with optional Object Lock, a folder on the host, SFTP, WebDAV) and verified there, with retention per destination. An archive can be browsed and compared with its instance, and single workflows or credentials restored from it.
- **Consolidation.** A map of every workflow on every instance, duplicates, almost unused instances, and moving a workflow with its credentials after a review of what will change.

Requirements and design: [docs/requirements.md](docs/requirements.md). How the repository works: [docs/project-foundation.md](docs/project-foundation.md).

## Install

Requirements: Docker with Compose, a host that can reach your n8n instances, and [Traefik](https://traefik.io/traefik/) on that host with an external `traefik` network, an `https` entrypoint with TLS, and a `default@file` middleware. With another reverse proxy, replace the Traefik labels and the `traefik` network in `docker-compose.yml` with the way your proxy reaches port 8080 of the `server` service.

```bash
mkdir n8n-ops && cd n8n-ops
curl -O https://raw.githubusercontent.com/ShlomiPorush/n8n-ops/main/docker-compose.yml
curl -o .env https://raw.githubusercontent.com/ShlomiPorush/n8n-ops/main/.env.example
# Edit .env: VERSION, DOMAIN and POSTGRES_PASSWORD.
docker compose up -d
```

The data stays in `data/` (the app key) and `postgres-data/` next to the compose file. `backups/` holds the archives of folder destinations, if you add one.

Open `https://<DOMAIN>`. The first visit runs the setup: your account, two-factor authentication (required), and the backup key pair. **Save the private backup key** when it is shown; without it no backup can be restored. Telegram and the first backup destination can be set then or later in Settings.

`N8N_OPS_PUBLIC_URL` (`https://<DOMAIN>` by default) must be the HTTPS address users open. It enables secure cookies, is trusted for sign-in, and is used in links sent by Telegram and email.

Email goes over TLS from the start (port 465) or STARTTLS, and a mail server that offers neither is refused. Only for a relay you trust on a private network, turn on Settings → Email → "Allow sending without encryption", or set `N8N_OPS_SMTP_ALLOW_UNENCRYPTED=true` in `.env`, which locks that switch.

The compose file pulls the `ghcr.io/shlomiporush/n8n-ops` image of the release set in `VERSION`; the [releases](https://github.com/ShlomiPorush/n8n-ops/releases) list them.

To upgrade, set the new `VERSION` and run `docker compose up -d`; the database is migrated on start. An earlier release cannot run against a database a later one migrated, so before upgrading make sure n8n-ops's own database backup (Backups → n8n-ops database) is recent. To go back, restore that backup into the earlier release.

To upgrade without downtime, install the [docker rollout](https://github.com/wowu/docker-rollout) plugin and copy [`scripts/update.sh`](scripts/update.sh) next to `docker-compose.yml` and `.env`:

```bash
./update.sh 0.10.0   # pulls 0.10.0, updates the services and sets VERSION in .env
./update.sh          # pulls and updates the VERSION already in .env
```

It updates the services that run the `n8n-ops` image and, when the same compose file has one, the `n8n-ops-worker` image, whatever their names, server first. Other services are not updated (docker rollout does start a stopped service that an updated one depends on). Each new container starts beside the old one, and the old one is removed only once the new one is healthy; a new one that does not become healthy is removed and the old one keeps running. Only the `VERSION` lines of `.env` change, right before the first service is updated; when that service does not end up on the new release, they go back to the release that ran before. The image of each of these services must use `${VERSION}`, and none may have a `container_name`. `SERVICES="worker" ./update.sh` updates only the services named. It changes nothing when the server is not exactly one healthy container, when the new release cannot run beside the running one, or for a downgrade; update those with downtime as [docs/deploy.md](docs/deploy.md) shows.

## Backup destinations

Settings → Backup Destinations. Each destination is tested with a small file before it is saved, and every archive written there is checked against its size and SHA-256. Instances back up to the destinations marked as default, unless an instance chooses others on its page.

- **S3**: any S3-compatible service. The keys need to put, get and delete objects in the bucket. With **Object Lock** on (the bucket must have been created with Object Lock), each archive is locked for the days you set, and the keys also need to read and set object retention.
- **Folder**: `/backups` in the server container, mapped to `./backups` beside the compose file. A copy on the same host as n8n-ops is not off-site; pair it with another destination.
- **SFTP**: user name with a password or a private key. The server's host key is pinned: "Read from server" shows it before any password is sent; compare it with the server's own.
- **WebDAV**: an `https://` URL of a folder, for example Nextcloud or a NAS.

Retention is set per destination: the newest archive of each of the last N days, weeks and months, per instance. The worker sends the encrypted archive to n8n-ops, which keeps it in `data/spool` until every copy is written and tries a failed copy again within a day; the largest archive accepted (2 GiB by default) is set under the n8n-ops database backup on the same page.

## Add n8n instances

n8n-ops supports **n8n 2.14.0 or later and n8n 3**, and is tested on both. It reads what each API key allows from `GET /api/v1/discover`.

Instances → Add instance opens a setup. First choose what the instance is for (health, monitoring and problems, the workflow map, moving workflows, Temporary access for agents, backup, restoring workflows); the next steps ask only for what those need and check each one: the API key and its scopes, the worker on the host and the main container, health, the Temporary access policy, the backup destinations. **Finish later** keeps the instance as Setup incomplete: it does nothing in the background and never alerts until its setup is completed and it is activated. Capabilities can be added to an active instance later (only the new checks run) or removed (no check; its history stays).

For the API key, in each n8n instance: Settings → n8n API → create an API key. Monitoring needs `execution:list` and `execution:read`; the map also `workflow:list` and `workflow:read`; moving and restoring workflows also `workflow:create`, `workflow:activate` and `credential:create`. The setup shows what the chosen capabilities need and what the key lacks.

For a queue-mode instance, set `N8N_METRICS=true` and `N8N_METRICS_INCLUDE_QUEUE_METRICS=true` on the main process and `QUEUE_HEALTH_CHECK_ACTIVE=true` on the queue workers, then add the queue worker health URLs. n8n-ops reads the queue from `/metrics` of the base URL; set a metrics URL only when n8n serves it elsewhere.

## The worker (optional, one per n8n Docker host)

Without a worker, backups contain workflows and credential names but not credential secrets. With one, backups include decrypted credentials (encrypted with your key before they leave the host), moves copy credentials, and health can be checked from inside the host.

Workers → Add worker gives a `docker-compose.yml` with the server address and a one-time pairing token in it. In an empty folder on the n8n host, save it as `docker-compose.yml` and run `docker compose up -d`; there is nothing else to fill in or run. The worker keeps its identity in `./data` beside the file, runs as UID 1000, and only makes outbound HTTPS requests; it opens no ports. Then assign it to the instance and set the n8n container name. This needs Docker running as root on the host (the usual install); rootless Docker and user namespace remapping are not supported.

**Docker socket proxy (recommended, on by default).** The worker needs Docker only to run n8n's CLI inside the n8n containers. With the proxy, the worker gets no Docker socket: [wollomatic/socket-proxy](https://github.com/wollomatic/socket-proxy) holds the socket, reachable only by the worker on an internal network, and allows ping and `exec` in the containers you list, nothing else. It runs as root only to open the socket, which belongs to root, with no Linux capabilities and a read-only file system. List container names, or use `*` to cover containers added later (for example `n8n*`); with a plain list, add a new container to `-allowPOST` in the compose file and run `docker compose up -d`. Without the proxy, the worker mounts the socket and has full control of Docker on the host.

## Agents

Agents connect by approval: nothing to create or paste by hand. Turn agents on in Settings → Agent Connections (off on a new installation) and set an https public URL in Settings → General (plain http only on `localhost`, `127.0.0.1` or `[::1]`). The Connected Agents page lists every connected agent with **Disconnect**, and **Disconnect all** ends every connection and every code or approval still waiting. Turning agents off, changing the public URL, and resetting two-factor sign-in (Account → Reset, or `reset-password` below) also end every connection.

- **MCP clients** (Claude Code, Cursor and others): add `https://<your n8n-ops>/mcp` as an MCP server, for example `claude mcp add --transport http n8n-ops https://<your n8n-ops>/mcp`. The client opens n8n-ops in the browser; you sign in, see who asks, where the browser returns to and what it may do, untick what it should not get, and approve. Standard MCP authorization (OAuth 2.1 with PKCE; the client registers itself).
- **Agents that run commands** (T3 Code, Claude Code, Codex and others, including those whose host app cannot sign in to an MCP server): Connected Agents → Coding Agent gives one sentence to paste to the agent. It installs the n8n-ops skill from `https://<your n8n-ops>/connect/skill/` (needs an https public URL) and shows you a link and a code; you compare the code and approve. The skill's command, `n8n-ops`, then keeps the connection and calls the REST API: `n8n-ops access` (what the connection may do), `n8n-ops endpoints` (the calls it may make), `n8n-ops get '/api/v1/problems?status=open'`, `n8n-ops post /api/v1/access-requests --json-file body.json`, `n8n-ops status`, `n8n-ops disconnect`. Every answer is one line of JSON: `{"status": <http>, "data": <answer>}`, or `{"error": "<code>", "message": "..."}`. It sends an action at most once: when the answer to an action is lost it says `outcome_unknown`, and the agent reads the state before it tries again. When the skill is older than n8n-ops, `access` says so (`update_skill`) without stopping it. It needs nothing installed: it uses Node 20+ when there is one, otherwise Windows PowerShell on Windows, or sh and curl on Linux and macOS. The connection belongs to the user on that computer, not to one agent: every agent install of that user (each Claude Code and Codex account, and every session) shares it, so one approval connects them all and one Disconnect ends it for all of them. It is named after the computer (for example `Agents on PC-1`; set `N8N_OPS_AGENT_NAME` to name it otherwise), and its limits on access requests apply to all of them together. A copy of the skill taken from this repository (`packages/skill/n8n-ops`, for example by a tool that installs skills from Git) works the same way: connect it once with `n8n-ops connect --url "https://<your n8n-ops>"`, and the command keeps the address.

  The command keeps the connection in `.n8n-ops` in the user's home folder (`%USERPROFILE%\.n8n-ops\` on Windows, `~/.n8n-ops/` elsewhere), in files only your user can open, and never writes in the skill's own folder; it refuses a folder or file others can read rather than fixing it silently. That protects the tokens from other users of the computer, not from other programs running as you. Tokens never appear in its output or on a command line. It talks to n8n-ops over https only (http only to the same computer) and follows no redirects. Concurrent commands share one refresh under a lock, so parallel agent calls never use a refresh token twice; if a refresh gets no answer, the next command tries the same token once more, which either continues the connection or ends it (and with it any instance access it holds at that moment).
- **Scripts** (device code, RFC 8628): ask for a code, show the link, wait for the approval, then use the tokens. Send `client_label=<a name>` with the code request to name the connection.

  ```bash
  curl -s https://<your n8n-ops>/oauth/device -d client_id=n8n-ops-cli \
    -d resource=https://<your n8n-ops>/api/v1 -d "scope=ops:read offline_access"
  # → user_code, verification_uri_complete, device_code, interval. Open the link: compare the code, approve.
  curl -s https://<your n8n-ops>/oauth/token -d client_id=n8n-ops-cli \
    -d grant_type=urn:ietf:params:oauth:grant-type:device_code -d device_code=<device_code>
  # Every <interval> seconds until it answers with access_token and refresh_token.
  ```

- **What a connection holds**: an access token good for 15 minutes and for one resource only (`/mcp` or `/api/v1`), and a refresh token that is replaced on every use (`grant_type=refresh_token`). A refresh token used a second time ends the connection, since a copy is out. A connection lasts until you disconnect it and ends by itself when it is not used for the period set in Settings → Agent Connections (90 days by default; a shorter period applies at once). n8n-ops keeps access tokens, refresh tokens and authorization codes only as a hash, so a copy of its database holds none of them in a usable form; device codes, which last 10 minutes, are kept as they are. Scopes: `ops:read` (always) and `ops:access` (may ask for temporary access to n8n instances, below).
- **A token made by hand** stays on Connected Agents, under Advanced → New token, for a program that cannot open the approval link. It lasts until revoked.

- **MCP** (Streamable HTTP): `https://<your n8n-ops>/mcp` with the header `Authorization: Bearer <access token>`. A request from a browser is accepted only from n8n-ops's own address. Tools: `get_access` (what the connection may do; call it first), `list_open_problems`, `get_problem`, `get_failed_execution`, `get_instance_health`, `get_health_history`, `get_workers`, `get_worker_health_history`, `get_queue_status`, `get_backup_status`, `search_workflows` (by name, workflow ID, webhook path or tag; each result says whether access to its instance can be requested).
- **REST**: `GET /api/v1/problems`, `/api/v1/problems/{id}`, `/api/v1/problems/{id}/execution`, `/api/v1/instances`, `/api/v1/health?instance=`, `/api/v1/workers`, `/api/v1/worker-health?worker=`, `/api/v1/queues`, `/api/v1/backups`, `/api/v1/workflows?q=&limit=100&offset=0` with `Authorization: Bearer <access token>`. `GET /api/v1/agent/endpoints` lists the calls a connection may make, each with its kind (`read`, or `act` for one that changes something or spends something, whatever its method), and the policy `revision`; `GET /api/v1/agent/access` says what the connection may do and when it ends. Every other call of an agent connected by approval carries `X-N8n-Ops-Policy: <revision>` and `X-N8n-Ops-Kind: <kind>` from that list; n8n-ops refuses a call whose revision or kind differs with `409 policy_changed` before it runs, so a client may send it again. Tokens made by hand need neither. Limits: a body of 256 KB, an answer of 16 MB, 60 seconds (after which the answer is `504 outcome_unknown`: the call may still be running), and 4 calls at once per connection (`429 busy`).

### Temporary access to n8n instances

An agent that needs to change something in n8n asks n8n-ops instead of holding an n8n API key:

1. On each instance, **Agent Access** says whether agents may ask, and which scopes may ever be granted (never more than the instance's API key holds). Settings → Agent Access sets the longest access and how long a request waits.
2. The agent calls `request_instance_access` (MCP) or `POST /api/v1/access-requests` (REST) with a reason, the minutes it needs, and one or more instances, each with its scopes and optionally workflow IDs.
3. You approve or deny it: with the **Approve** and **Deny** buttons on the Telegram message, from the link in the email, or on the **Agent Access** page (also under Needs Attention on the Overview). Before approving you can change it: on the request's page, leave out or add instances and change the scopes, workflows and minutes of each, within what each instance allows; in Telegram, **Edit** leaves out instances and picks another length. In Telegram only the approvers listed in Settings → Agent Access can decide; with none listed, only you in a private chat with the bot. The message then shows who decided and where, and later how the access ended.
4. The agent collects the key once with `get_access_request` (`GET /api/v1/access-requests/{id}`), with what was granted on each instance, and calls the n8n public API at `https://<your n8n-ops>/n8n/<instance>/api/v1` with the key in `X-N8N-API-KEY`, so n8n API clients work by changing only the base URL. One key works on every granted instance.
5. n8n-ops checks every call against the scopes n8n declares for each operation (n8n 2.14 or later) and, when workflow IDs were given, against those workflows: such access reaches only those workflows, their executions and the instance's credentials, and refuses every other operation. Then it forwards the call with the instance's own key and records it on the request.
6. Access ends when its time is up, when the agent calls `release_instance_access` (`POST /api/v1/access-requests/{id}/release`), or when you revoke it. Disconnecting the agent revokes its access too.

## Locked out

```bash
docker compose exec -u node server node dist/cli.js reset-password
```

It prints a new password and turns two-factor off until you sign in and set it up again. Every agent connection ends with it; agents connect again with a new approval.

A new phone or a lost authenticator app, while you are still signed in somewhere: **Account → Two-factor → Reset** signs out your other sessions, turns two-factor off with your password and sets up a new code right away. If turning it off stops halfway, for example when the database fails in the middle, `reset-password` above clears it.

## Development

Requirements: WSL (or Linux) with Docker. Node.js and pnpm run in a container.

```bash
cp docker/docker-compose-dev.example.yml docker-compose-dev.yml   # once per machine
scripts/local.sh start     # server, PostgreSQL, worker, a disposable n8n, S3Mock and Mailpit on http://localhost:8080
scripts/verify.sh          # everything CI checks, including end-to-end tests against real n8n
```

Mailpit in the development stack requires STARTTLS, with a certificate `scripts/local.sh` makes once in the data directory (`mail-tls/`, key readable by you only). A `docker-compose-dev.yml` copied before that needs the `mail` service's `command` and `volumes`, and the `server` service's `NODE_EXTRA_CA_CERTS` and `mail-tls/cert.pem` volume, from the template, or a new copy; without them its mail is refused with "No encrypted connection could be made".

`scripts/discover.sh` is a read-only helper that inventories an n8n Docker host (containers, versions, environment with values masked where the name looks secret and the user and password of URLs masked, and each container's program without its arguments) for planning an installation.

## License

[MIT](LICENSE)
