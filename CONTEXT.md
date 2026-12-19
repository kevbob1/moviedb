# MovieDB Domain Context

The single source of truth for domain vocabulary. Use these terms in issue titles, refactor proposals, code, tests, and ADRs. Don't drift to synonyms.

---

## Core concepts

### Request
A user-submitted request for a movie or TV show that is not currently on Jellyfin. Lifecycle: `pending` → `downloading` → `fulfilled`. State machine defined in `src/lib/request-lifecycle/fsm.ts`.

**Status values** (`RequestStatus`):
- `pending` — submitted, no work started
- `downloading` — Jellyfin-side download kicked off
- `fulfilled` — content available on Jellyfin (terminal)

Terminal states: `fulfilled`. No transitions out. Entering the terminal state is called **resolution**; it sets `resolved_at` (NULL while the Request is active).

**Cancellation is deletion.** There is no `canceled` status. Cancelling a Request removes the row entirely — the request never happened, and no trace is kept. "Cancel" is an operation, not a state.

**Fields:** `id`, `title`, `tmdb_id`, `season_number` (TV only), `poster_path`, `release_date`, `overview`, `genre_ids`, `requested_at`, `requested_by`, `status`, `media_type`, `resolved_at`.

### MatchSuggestion
A proposed pairing of a `pending` Request with a Transmission torrent, produced by the matcher. A suggestion at or above the **auto-link score** (`0.90`, ADR-0009) links itself: the Request is linked and transitions `pending → downloading` without operator action. Between the suggestion floor (`0.50`) and the auto-link score, the suggestion is surfaced to the operator, who accepts it by invoking the existing `linkTorrent` verb. Below `0.50`, no suggestion is produced.

A `MatchSuggestion` carries the torrent hash, a title-similarity score, an eligibility flag, and reasons when the candidate is rejected. Only the single best suggestion per Request is kept; there is no suggestion history.

**Allocation.** The matcher both scores and allocates. One call — `allocateMatches` — parses the torrent catalogue once, scores every Request, applies the thresholds above, resolves contention, and returns one **outcome** per Request: `auto-link`, `suggestion`, or `none`. It also reports `parserFailures`, the count of release names the parser could not read, because only the module that parses can observe it.

**Torrent claim.** A torrent is *claimed* while its hash appears as `torrent_hash` on any Request row — `pending`, `downloading`, or `fulfilled`. The matcher excludes claimed torrents from every Request's candidates. Cancellation (deletion) releases the claim; fulfillment keeps it. `linkTorrent` is deliberately not claim-filtered, so the operator may link a claimed torrent by hand (for example a multi-season pack to a later season). When several `pending` Requests contend for one torrent in a sync pass, allocation walks them in order `season_number` ASC, `requested_at` ASC, `id` ASC: the first in order auto-links and spends the claim for the rest of the pass, and the losers get no suggestion that pass. A *persisted suggestion* does not spend the claim, so two Requests scoring below the auto-link score may both be offered the same torrent.

### SyncDecision
The job layer's output of observing linked torrents: a per-request `fulfilled` / `problem` verdict. The Request lifecycle module's `applySyncDecisions` verb applies a batch of them atomically in a transaction it owns — the job layer never threads its own transactions into the module. Computed suggestions flow through the same batched shape via `recordSuggestionBatch`.

### Job
A unit of asynchronous work enqueued in the `jobs` table and processed by a registered handler. Distinct from a `Request`: a Request is *user intent*; a Job is *work the system owes*.

**Status values** (lowercase, snake_case literals in code):
- `pending` — waiting for a worker
- `processing` — claimed by a worker, in flight
- `completed` — handler returned successfully (terminal)
- `failed` — handler raised and retries exhausted, or no handler registered (terminal)

A `processing` job that hasn't updated in 5 minutes is reaped back to `pending` (stuck-job recovery, see `src/lib/jobs/queue.ts`).

All job-row SQL lives in the jobs module (`src/lib/jobs/`): `queue.ts` owns the processing machinery (sweep, claim, outcome writes), `enqueue.ts` owns both enqueue disciplines, `latest.ts` projects `JobRun`. Callers never touch the `jobs` table directly.

**Type** values are open-set, registered at startup by `registerAllJobTypes()` — called from the process-jobs cron route, the single registration seam; job handlers register nothing themselves. Current registrations:
- `request_notification` — email a user that their request was processed
- `tv_series_request_notification` — TV-specific variant of the above
- `transmission_sync` — observe linked torrents and drive `downloading → fulfilled`; enqueued (deduped) by `/api/cron/process-jobs` every run (ADR-0005)

When referring to a Job's `type` in docs or logs, use the registered string verbatim.

### JobRun
The domain projection of one job run, returned by the jobs module's `latestRun(type)` and consumed by reads, pages, and client components: `{ status, queuedAt, finishedAt, error, trigger?, terminal }`. `queuedAt` ← `created_at`, `finishedAt` ← `completed_at`, `trigger` is lifted from the singleton payload when present, and `terminal` is `completed | failed`. The interface never exposes DB column names (`created_at`, `completed_at`) or the raw row shape — timestamps are ISO strings converted inside the module. There is deliberately no `startedAt`: the `jobs` table has no such column, and `status === 'processing'` covers it coarsely; if duration-per-run ever needs measuring, that is an explicit schema migration, not a naming accident.

**Enqueue disciplines** are part of the jobs module's interface, per type:
- `enqueue(type, payload)` — module-owned; per-type queue policy sits inside (`transmission_sync` is singleton-guarded by the partial unique index with manual-trigger upgrade and 23505 race retry; notification types are plain inserts with no coalescing). Callers never know the queue discipline of the job they enqueue.
- `enqueueInTx(tx, type, payload)` — the transaction-threaded verb; its caller is the Request lifecycle module's intake (notification jobs commit atomically with the Request rows inside the caller's own transaction — see `createRequest` / `createTvRequests`). Request-lifecycle keeps receiving this as its injected `enqueueJob` dependency.
- Payloads are typechecked per type via the `JobPayloads` map; stored payload shapes are unchanged (`request_notification` still spreads the snake_case request row).

**Client seam.** Status vocabulary lives in the module: the `JobStatus` union, `jobStatusLabel`/`syncRunLabel` projections, and `terminal` on `JobRun`. Client components consume the projection and keep no hardcoded status sets; the poll cadence (5 s / 75 s timeout on `/needs-match`) stays a client concern. The needs-match read module receives `latestSyncRun` (`latestRun('transmission_sync')`) as an injected port.

### Sync pass
The module-level unit of Transmission observation (ADR-0005) and suggestion computation (ADR-0008): one run of the `transmission_sync` job. A single pass refreshes the catalog cache, observes linked torrents (deciding `fulfilled` / `problem` per downloading Request), computes suggestions for unmatched pending Requests, and persists both batches through the `request-lifecycle` module's sync verbs. Its output is one `SyncPassReport` (`downloading`, `fulfilled`, `problems`, `pending`, `suggestions`, `autoLinked`, `medianScore`, `parserFailures`). `medianScore` covers every scored match, whether persisted as a suggestion or auto-linked. Owned by `src/lib/sync-pass/index.ts`; the jobs module adapts the pass to the `transmission_sync` job.

### Jellyfin (catalog)
The media server whose library the app reflects. A `JellyfinCatalog` exposes the questions callers actually ask ("is X on Jellyfin?", "what seasons of show X exist?") and delegates transport to a `JellyfinAdapter` seam.

- **Port**: `JellyfinAdapter { fetchCatalog(), ping() }` (`src/lib/jellyfin/adapter.ts`)
- **Adapters**: `HttpJellyfinAdapter` (production), `InMemoryJellyfinAdapter` (tests)
- **Catalogue data**: `JellyfinCatalogData { movies: Set<string>, seasons: Map<string, Set<number>>, error? }` — TMDB IDs as the universal key

"Available" / "on Jellyfin" is a *Jellyfin catalog* question, not a `Request.status === 'fulfilled'` question. The two are related but distinct: a Request can be `pending` while the underlying content is already on Jellyfin.

### Import flow
The operator-facing flow of searching TMDB for titles the operator wants, checking Jellyfin availability, and submitting Requests from the results. The `src/lib/import-flow/` module owns all three: TMDB search, Jellyfin availability/season projection, and Request creation from a search result. The client (`src/app/page.tsx`) calls one surface — search returns `ImportResult[]` with availability merged per result (embedded, not side-maps); requests go through the `requestImport` server action which delegates to the same module and returns the refreshed projection.

Error posture is asymmetric and part of the module's interface: a TMDB failure fails the search (`TmdbError`); a Jellyfin catalog failure degrades softly — availability data is absent and the result set still renders (see `availability.error` on the search return).

### TMDB
Third-party movie/TV metadata provider. The app never calls TMDB from the client; all TMDB requests flow through API routes (`/api/**`). Configuration: `TMDB_API_KEY` (Secret), `TMDB_URL` (ConfigMap). See ADR-0001 for the dev-side env story.

---

## People / actors

- **`requested_by`** — opaque string identifying the user who submitted a Request. Not modelled as a separate User entity. The app has no auth surface; this is a hint, not an identity.

---

## Conventions

- **Status enums** are stored as `String` columns in Postgres and typed at the TypeScript boundary via `RequestStatus` / `Job.status` literals. Don't add Postgres `enum` types unless typecheck enforcement at the DB layer is wanted.
- **Date fields** are stored as `DateTime`. `release_date` on `Request` is intentionally a `String` (year, or year-month-day depending on source) — it does not represent a precise moment.
- **Media type** is `String` with values `movie` | `tv`. Not modelled as a relation; the data is one-table.
- **Identifiers**: TMDB IDs are the cross-system key between TMDB, Jellyfin, and the local `Request` table.

---

## Architecture terms

These are the deepening-skill vocabulary. Use them exactly when writing architecture reviews or refactor proposals.

- **Module** — anything with an interface and an implementation (function, class, package, slice).
- **Interface** — what a caller must know to use the module: types, invariants, error modes, ordering, config. Not just the type signature.
- **Implementation** — the code inside.
- **Depth** — leverage at the interface: lots of behaviour behind a small interface.
- **Seam** — where an interface lives; a place behaviour can be altered without editing in place.
- **Adapter** — a concrete thing satisfying an interface at a seam.
- **Leverage** — what callers get from depth.
- **Locality** — what maintainers get from depth: change, bugs, knowledge concentrated in one place.

**Deletion test:** if you can delete a module and no complexity reappears elsewhere, it was a pass-through.

---

## Pointer to ADRs

- `docs/adr/0001-makefile-compose-dev-stack.md` — Makefile + Compose dev stack (replaces VSCode `.devcontainer/`)
- `docs/adr/0002-warm-cinema-visual-direction.md` — Warm Cinema visual direction (dark, charcoal+amber)
- `docs/adr/0003-mobile-first-a11y.md` — Mobile-first + accessibility baseline
- `docs/adr/0004-ui-primitive-layer.md` — UI primitive layer (CVA + Radix + motion)
- `docs/adr/0005-transmission-read-only-observation.md` — Transmission as a read-only observed downloader
- `docs/adr/0006-request-cancellation-is-deletion.md` — Cancellation is deletion; cron cleanup of resolved Requests
- `docs/adr/0007-request-lifecycle-module.md` — One seam for the Request lifecycle
- `docs/adr/0008-auto-match-suggestions.md` — Suggestion-only auto-match for torrent↔request pairing
- `docs/adr/0009-auto-link-high-confidence.md` — auto-link at ≥ 0.90 confidence
- `docs/adr/0010-import-flow-module.md` — one module for the import flow (search → availability → request)
- `docs/adr/0011-drizzle-migration-authority.md` — Drizzle is the migration authority (removes Prisma)
- `docs/adr/0012-jobs-module.md` — one module for Job state (enqueue · latestRun · process)

**Request lifecycle read surface:** the Request lifecycle module owns *all* Request state access behind the `RequestService` interface — not just writes. The operator-facing reads live on `reads.ts`: `listRequests({ page, includeResolved })` (newest-first page with `{ rows, total, totalPages }`; resolved excluded unless asked, page size internal) and `requestById(id)` (`null` when the row is gone). The job-facing reads live on `jobsync.ts`: `pendingRequestsForNeedsMatch()`, `downloadingRequestsWithHashes()`, `claimedTorrentHashes()`, `queueStats()` (needs-match / needs-attention counts), `downloadingRequestsWithTorrentProblems()`, `activeRequestsForSummary()` (pending+downloading for the daily summary). `retireResolved(olderThanDays)` (retention cleanup) is a delete, so it lives on the write side with the other job-sync writes in `lifecycle.ts`. This keeps the match/index/retention policy local to the module — the Requests pages cross the seam instead of importing query predicates.

**Single write path:** every transition write — named verbs and the sync batch verbs — crosses the private transition core in `src/lib/request-lifecycle/lifecycle.ts`, so FSM side-effects (`resolved_at`, `torrent_problem` clearing, suggestion clears) are applied uniformly. The write is guarded by the status observed before the update; if another writer changes the status concurrently, the core re-reads it and resolves the attempt as `invalid_transition` with the current status. Named verbs throw `InvalidTransitionError` for that outcome, while batch verbs count it as a skip.

**Job state module:** the jobs module (`src/lib/jobs/`) owns *all* job state behind one interface — `enqueue` / `enqueueInTx` / `latestRun` / `processPendingJobs` / `registerAllJobTypes` — with the per-type coalescing policy and the stuck-sweep/claim/retry machinery as implementation. No file outside the module contains jobs-table SQL; the needs-match read crosses the seam via the `latestSyncRun` port instead of selecting job rows; client components consume the `JobRun` projection (with `terminal`) instead of hardcoding status sets. See ADR-0012.
