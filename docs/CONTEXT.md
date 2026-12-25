# n8n-ops

The language of n8n-ops, an operations console for many n8n instances. This file is a glossary: it says what each word means, not how anything is built.

## Language

### Hosts and processes

**Worker**:
The n8n-ops program that runs on the Docker host of an n8n instance and works for the n8n-ops server.
_Avoid_: agent, host agent, n8n worker

**Queue worker**:
An n8n process that runs executions taken from the queue when an instance runs in queue mode. It is part of n8n, never of n8n-ops.
_Avoid_: worker, n8n worker

**Main**:
The n8n main process of an instance and the container it runs in, as n8n itself names it.
_Avoid_: main instance, primary

### Instances

**Capability**:
What the owner chose an instance for: Health, Monitoring and problems, Workflow map, Move workflows, Temporary access for agents, Backup, Restore workflows. A Capability that was not chosen stays off for that instance; one that was chosen works only once its setup checks passed.
_Avoid_: feature, module, permission

**Setup incomplete**:
An instance added but not activated yet: its setup checks have not all passed, or the owner chose Finish later. It does nothing in the background and never alerts. An active instance never returns to it.
_Avoid_: pending, inactive (the code calls such an instance a draft)

### Health

**Collection**:
Gathering an instance's health and queue metrics.
_Avoid_: polling

**Direct collection**:
Collection by the n8n-ops server itself, from outside over the internet, without a Worker.
_Avoid_: API collection, network collection, internet collection

**Worker collection**:
Collection by the Worker on the instance's Docker host. How the Worker reached the Main is a detail of one result, not a kind of collection.
_Avoid_: inside collection, network fallback

**Not collected**:
The result of a collection that ran but could not read the instance. It always carries the reason.
_Avoid_: failed check, error

**Down**:
The health of an instance whose Main does not answer, answers that it is not healthy, or is stopped.
_Avoid_: offline, dead

**Failed checks in a row**:
Collections in a row whose Main (or a queue worker) was Down. Health alerts wait for a number of them (Down alert after failed checks in a row); a passing collection starts the count again, and one Not collected counts neither way. The health shown is each collection's own.
_Avoid_: retries, grace period

**Health history**:
Every applied collection of an instance's Main, kept for Keep health history (days), with how it was made and its response time. Not collected collections are kept too, as such.
_Avoid_: uptime log, metrics

**Failure run**:
Failed checks in a row of the Main in the Health history, from the first failed one to the next passing one (when the recovery was seen, not when it happened). A Not collected collection neither extends nor ends one.
_Avoid_: outage, incident, downtime

**Unknown**:
The health of an instance when there is no current knowledge of its Main: the last collection was not collected, or no collection runs, for example because its Worker is offline or none is assigned.
_Avoid_: stale, n/a

**Last known health**:
The health from the last collection that read the instance, shown beside Unknown with the time it was read. It is never shown as the current health.
_Avoid_: cached health, previous health

### Worker health

**Offline period**:
A time a Worker was offline: from 90 s after its last call to the n8n-ops server until its next call. The parts when n8n-ops was not recording are cut out of it. A job that was running then is shown as a hint, never as the cause.
_Avoid_: outage, downtime, disconnect

**n8n-ops not recording**:
Time when the n8n-ops server was not running or could not record: its process stopped or was blocked, or its database was unreachable. Nothing about a Worker could be observed then, so it is never shown as the Worker offline and never counts in its availability.
_Avoid_: server down, gap, maintenance

**Heartbeat**:
A call a Worker makes on its own timer, also while a job runs, that keeps it online and reports what only it can measure: the round trip of its previous heartbeat, calls to the server that failed, and its latest Docker check. Workers of earlier releases send none.
_Avoid_: ping, keepalive

**Boot**:
One start of a Worker process, known from its heartbeats. A Boot after an earlier one is a restart; the first Boot ever seen is not.
_Avoid_: session, run

### Signing in

**User**:
A person who signs in to n8n-ops with a username, a password and two-factor. An admin adds users; a user is disabled, never deleted.
_Avoid_: account (except for the sign-in credentials themselves), member

**Role**:
What a user may do. A Viewer reads. An Operator also runs instance backups, problem actions, refreshes and workflow syncs. An Admin does everything, including users, settings, restores and agents.
_Avoid_: permission, group

**Instance access**:
The n8n instances an Operator or Viewer sees and acts on: all of them, including later ones, or a list an admin chooses. An Admin always reaches every instance. A Problem that also affects other instances shows such a user only their part.
_Avoid_: scope, tenant

**Invite**:
A link an admin sends by email or copies, with which a new user chooses a password. It works once, for 72 hours, and only until the user has a password.
_Avoid_: invitation code, one-time password

**Passkey**:
A credential on the person's device that signs in to n8n-ops alone, in place of the password and the two-factor code, after the device checks the person (PIN or biometrics). It belongs to the host name of the public URL.
_Avoid_: security key, WebAuthn credential

### Agents

**Agent**:
A program, such as an AI assistant or a script, that uses n8n-ops through MCP or REST.
_Avoid_: client, bot

**Connection**:
An Agent's standing link to n8n-ops, made when a person approves it. Each Connection is its own identity and ends when it is disconnected, unused for the idle period set in Settings (90 days by default), or when agents are turned off, the public URL changes or two-factor sign-in is reset.
_Avoid_: grant, session, authorization

**Token**:
A secret made by hand in n8n-ops that lets a program use n8n-ops without a Connection.
_Avoid_: API key, access token

**API key**:
The key of an n8n instance that n8n-ops keeps. It is never given to an Agent.
_Avoid_: token

**Agent access**:
How Agents reach the API of n8n instances through n8n-ops: their Access requests, the Temporary access each approval gives, and the record of every Call made with it.
_Avoid_: instance access, proxy access

**Access request**:
An Agent's request to use the API of one or more n8n instances for a while, with a reason, scopes and workflows for each instance, and a duration, which a person approves (as asked, or after changing it within each instance's policy) or denies.
_Avoid_: grant request, permission request

**Temporary access**:
An approved Access request while it lasts. It ends on time, when the Agent releases it, or when a person revokes it.
_Avoid_: grant, session

**Call**:
One request an Agent made to an n8n instance's API with Temporary access. n8n-ops records every Call.
_Avoid_: proxy request, access log entry

### Problems

**Problem**:
One Cause, wherever it happens: in any workflow, and on any instance when its Target is a host. It is what alerts, and what a person resolves or mutes (docs/adr/0003).
_Avoid_: incident, issue, error group, problem group

**Cause**:
Why a failed execution failed: its Target and its Reason, read by fixed rules from what n8n stored with the execution.
_Avoid_: root cause, error type

**Target**:
What the failing node talked to: the workflow an Execute Workflow node runs, the host of its URL, its credential, a host named in the error, or else the node itself. It keeps its identity when it is renamed.
_Avoid_: service, endpoint, destination

**Reason**:
What went wrong at the Target: the answer of the service the node called, with its HTTP status, or else n8n's error message.
_Avoid_: error text, message

**Kind**:
The sort of Cause: your alert (a Stop and Error node), n8n task runner, called workflow failed, certificate, network, sign-in rejected, service error, request rejected, or other.
_Avoid_: category, type

**Known error**:
One line from a fixed table that says what a common Reason means, such as an expired certificate. A Reason not in the table has none.
_Avoid_: hint, explanation, suggestion

**Affected workflow**:
A workflow that a Problem hit, at one node, with its own failures, first and last seen, and its own resolved or muted state. The same workflow failing at two nodes, or at one node for two Causes, is two Affected workflows. A Problem is resolved when all its Affected workflows are.
_Avoid_: occurrence, instance of a problem

**Failing now**:
An open Affected workflow that failed in the last 24 hours. An open one that did not is **Quiet**.
_Avoid_: active, recent

**Regression**:
A new failure of a Problem, or of one of its Affected workflows, after it was resolved. It reopens the same Problem and never makes a new one.
_Avoid_: recurrence, new problem

**Merge**:
Joining two Problems that a person judges to have the same Cause into one.
_Avoid_: combine, link

**Split**:
Moving an Affected workflow out of its Problem into a Problem of its own, when the rules gave it the same Cause but a person sees a different one.
_Avoid_: unmerge, detach

### Backups

**Backup run**:
One backup of an instance, or of n8n-ops itself, at one time. It ends ok, partial or failed.
_Avoid_: job, backup task

**Archive**:
The encrypted file a Backup run makes.
_Avoid_: dump, snapshot

**Destination**:
Where Copies are kept: S3-compatible storage, a mapped folder, SFTP or WebDAV.
_Avoid_: storage, target, bucket

**Copy**:
The delivery of one Archive to one Destination, with its own status. A Backup run has one Copy per Destination it backs up to.
_Avoid_: upload, replica

**Location**:
The exact place of a Destination. It never changes once set, and no two Destinations share it.
_Avoid_: place, path

**Retention**:
How many Copies a Destination keeps, daily, weekly and monthly, for each instance and separately for n8n-ops itself.
_Avoid_: rotation, cleanup

**Default destinations**:
The Destinations an instance backs up to when it has not chosen its own.
_Avoid_: global destinations

**Restore**:
Bringing one item of an Archive back into an instance: a workflow as an inactive copy or over the existing workflow (Replace), or a credential as a new one. It is reviewed first, runs once when confirmed, and ends done, failed or unknown.
_Avoid_: recovery, import

**Replace**:
A Restore of a workflow that writes the archived version over the existing workflow, as its draft, on the instance the Archive is from. n8n-ops never publishes it.
_Avoid_: overwrite, rollback

**Version before replace**:
The workflow as n8n held it right before a Replace wrote over it, kept with that Restore, encrypted like an Archive. It opens like an Archive and can be restored or replace the workflow again.
_Avoid_: snapshot, backup

**Restore code**:
The short code in the name of everything a Restore creates, so n8n-ops can find each item again for that Restore alone.
_Avoid_: tag, suffix
