# Zipline — tester-env deployment notes

Upstream: https://github.com/diced/zipline (MIT)
Fork: https://github.com/sma-rl-dev/zipline (branch `tester-env-baseline`)
Tested ref: release tag **v4.8.4** @ commit **7f2b2d0c355810a5159ee53c6fd4facbf6043988**
Canonical checkout: submodule `apps/zipline` in the corpus repo, on branch
`tester-env-baseline` of the fork (this tree). `.work/prospects/zipline` was the
prospect-phase scratch clone and is no longer the source of truth.

Status: `forked_submodule` (fork-backed submodule, deterministic deploy/reset/seed/verify proven from the submodule path).

## Layout

Everything lives in this fork checkout (submodule `apps/zipline` in the corpus repo):

- `docker-compose.tester-env.yml` — the tester-env compose stack (project name pinned).
- `Dockerfile`, `src/`, `drizzle/` — upstream source at v4.8.4, unmodified.

## Compose project / container / volume / image names

- Compose project: `tester-env-zipline`
- Containers: `tester-env-zipline-zipline-1` (app), `tester-env-zipline-postgres-1` (db)
- Volumes (all wiped by `down -v`): `tester-env-zipline_pgdata`, `tester-env-zipline_uploads`, `tester-env-zipline_themes`
- App image: `tester-env-zipline:dev` (overridable via `IMAGE_TAG` env var; no RUN_ID baked in)
- Network: `tester-env-zipline_default`

`public/` is bind-mounted read-only-in-practice from the checkout (static assets required
at runtime; the final Docker stage does not copy them).

## Commands (run from `.work/prospects/zipline`)

```bash
# build (cold: ~1.5 min; cached layers make source edits fast to rebuild)
docker compose -f docker-compose.tester-env.yml build

# start (detached; waits for postgres health, then app)
docker compose -f docker-compose.tester-env.yml up -d

# stop (keeps data)
docker compose -f docker-compose.tester-env.yml stop

# logs
docker compose -f docker-compose.tester-env.yml logs -f zipline

# healthcheck
curl http://127.0.0.1:8150/api/healthcheck        # 200 {"pass":true}

# RESET — full deterministic wipe of ONLY this project (data + uploads + themes)
docker compose -f docker-compose.tester-env.yml down -v

# status
docker compose -f docker-compose.tester-env.yml ps
```

Rebuild after a source mutation: `docker compose -f docker-compose.tester-env.yml up -d --build`.

## Ports

- Host: `8150` (published on **all interfaces**, `8150:3000`) -> container `3000` (Zipline `CORE_PORT`)
  - Host loopback URL: `http://127.0.0.1:8150/`
  - Browser URL (shared chromium-ls* container): `http://172.16.0.1:8150/` (docker bridge gateway)
- Must NOT be published as `127.0.0.1:8150:3000` — loopback-only binding makes the port
  unreachable from other containers (ERR_CONNECTION_REFUSED at 172.16.0.1); corpus
  convention is all-interfaces publish (see status/apps/z-wave-js-ui.toml).
- Verified from a container: one-off `postgres:16-alpine` probe on the default bridge got
  `{"pass":true}` from `http://172.16.0.1:8150/api/healthcheck`.

## Environment pins (all in the compose file, no .env needed)

| Var | Value | Why |
|---|---|---|
| `CORE_SECRET` | `zipline-tester-env-fixed-secret-00000001` | fixed 38-char secret (app requires >= 32); no random secret anywhere |
| `CORE_HOSTNAME` | `0.0.0.0` | listen on all interfaces in-container |
| `CORE_PORT` | `3000` | container port |
| `DATABASE_URL` | `postgres://zipline:zipline@postgres:5432/zipline` | sidecar DB |
| `DATASOURCE_TYPE` | `local` | local filesystem storage |
| `FEATURES_VERSION_CHECKING` | `false` | disables outbound api.github.com version calls for offline determinism |
| Postgres | `POSTGRES_USER/PASSWORD/DB = zipline` | fixed creds |

Build arg `ZIPLINE_GIT_SHA=7f2b2d0c355810a5159ee53c6fd4facbf6043988` (shallow clone had no
git SHA access inside the build context, so it is passed explicitly).

## First-run behavior

- Migrations auto-apply on boot (embedded drizzle, advisory-locked).
- Fresh DB => `GET /api/setup` returns `{"firstSetup":true}`; the SPA redirects unauthenticated
  users to the **first-run setup wizard at `/auth/setup`**, where the superadmin
  username/password are **user-chosen** (deterministic: the browser-checker decides them,
  e.g. always the same admin/password pair).
- Do not walk the wizard beyond curl probes in this phase; do not seed data yet.

## Reset evidence (2026-12-17)

- Marker state created on purpose: a file `uploads/reset-marker.txt` and a row in table
  `"Tag"` (`reset-marker`).
- `down -v` (11.7s) removed containers, all three volumes, and the network; `up -d`
  recreated everything.
- After reset + up: `/api/healthcheck` -> 200 `{"pass":true}`; `/api/setup` ->
  `{"firstSetup":true}`; `/` -> 301 `/dashboard` -> 200 SPA HTML; `/auth/setup` -> 200;
  `"Tag"` count 0, `"User"` count 0; uploads marker gone. Both containers `healthy`
  in `docker ps`.

## Caveats

- `node:24-alpine3.23` + `corepack`/`pnpm` build needs network on the *build host* only;
  the running app makes no outbound calls with the pins above (only the `/api/version`
  route would, and it is disabled for non-admins).
- Postgres image tag `postgres:16-alpine` (16.x floating minor); pinned major is the same
  convention as upstream compose.
- uploads/themes are compose volumes, not bind mounts: docker-created bind dirs are
  root-owned and made host-side cleanup unreliable without sudo.
- Build uses BuildKit pnpm cache mount (`id=pnpm`); incremental rebuilds after small source
  edits re-run `pnpm run build` (~1 min) without reinstalling deps.

## Handoff

Stack left RUNNING at `http://127.0.0.1:8150/` (browser: `http://172.16.0.1:8150/`) in
first-run state (setup wizard reachable). Next: `browser-checker` to create the superadmin
via the UI and smoke the flows.

## 2026-12-17 retry: port publish fix

Browser smoke failed with ERR_CONNECTION_REFUSED on `http://172.16.0.1:8150/` because the
port was published as `127.0.0.1:8150->3000` (loopback only). Fixed to `8150:3000`
(all interfaces) and recreated only the zipline service
(`docker compose -f docker-compose.tester-env.yml up -d` — compose recreated the app
container, postgres and its volume untouched). Re-verified: container-perspective probe of
`http://172.16.0.1:8150/api/healthcheck` -> `{"pass":true}`; host
`http://127.0.0.1:8150/api/healthcheck` -> 200; `GET /api/setup` -> `{"firstSetup":true}`
(superadmin not yet created); both containers healthy; port listening on `0.0.0.0:8150`.

## Deterministic seed / verify / reset (seed-engineer, 2026-12-17)

Status: `data seeded` (deterministic, API-verified; browser verification pending browser-checker).

Tooling (all inside the prospect checkout, committed to the fork later):

- `tester-env` — tester-env CLI (deploy / reset / seed / verify / stop / logs / status).
- `tester-env-seed.mjs` — seed/verify/snapshot harness; runs inside the app container
  via `docker exec` (Node built-ins only), talks to the app at `127.0.0.1:3000`.
- `tester-env-seed.json` — static seed manifest: full record inventory, requirements,
  determinism proof, caveats.

### Commands (run from `.work/prospects/zipline`)

```bash
./tester-env deploy   # compose build + up -d + wait for /api/healthcheck (keeps data)
./tester-env reset    # scoped down -v + up -d; ends in first-run state ({"firstSetup":true})
./tester-env seed      # fresh DB: POST /api/setup superadmin, then seed via public API
                       # already-seeded DB: verifies + reports (never duplicates)
./tester-env verify    # assert every seeded record; exit 0 on match, non-zero on mismatch
./tester-env status    # compose ps + healthcheck/setup probes
./tester-env logs      # follow zipline logs
./tester-env stop      # stop containers (data preserved)
```

Full baseline in one line: `./tester-env reset && ./tester-env seed && ./tester-env verify`.

### Seeded record inventory (theme: "Northwind Labs" internal file share)

Credentials:

| Username | Password | Role |
|---|---|---|
| `admin` | `zipline-admin-2026` | SUPERADMIN (created via `POST /api/setup`) |
| `casey` | `zipline-casey-2026` | USER (created via `POST /api/users`) |

URL shortcuts (`POST /api/user/urls`, vanity routes served under default `/go/` prefix):

| Vanity | Destination | Enabled |
|---|---|---|
| `docs` | `https://docs.northwind-labs.example/zipline-guide` | yes |
| `changelog` | `https://changelog.northwind-labs.example/2026-q4` | yes |
| `support` | `https://support.northwind-labs.example/helpdesk` | yes |

Files (`POST /api/upload` multipart with `x-zipline-filename` + `x-zipline-original-name`,
so stored names/types/sizes are fixed):

| Name | Type | Size | Folder |
|---|---|---|---|
| `release-notes.txt` | text/plain | 194 B | Release Archive |
| `onboarding.md` | text/markdown | 208 B | (root — deliberate contrast) |
| `team-directory.txt` | text/plain | 105 B | Release Archive |

Folder: `Release Archive` (private), containing `release-notes.txt` + `team-directory.txt`.

Invite: `expiresAt` **2099-01-01T00:00:00.000Z**, `maxUses` **50**, `uses` 0, inviter `admin`
(long explicit expiry + explicit maxUses so the background `clearInvites` task — which
deletes expired or fully-used invites — never removes it).

Users: `admin` (SUPERADMIN) + `casey` (USER); verify also asserts casey can log in.

### Determinism proof (all exit 0)

- Cycle 1: `reset` (0) -> `seed` (0, includes embedded verify) -> `verify` (0)
- Cycle 2: `reset` (0) -> `seed` (0) -> `verify` (0)
- Cycle 3 (after final script revision, adds HTTP-429 retry on the rate-limited login
  route): `reset` (0) -> `seed` (0) -> `verify` (0)
- Stable-field snapshots (`node tester-env-seed.mjs snapshot`: urls, files with exact
  sizes, folders + membership, invite expiry/maxUses, users + roles) were captured after
  each cycle and are **byte-identical** (`diff` clean), stored under
  `.work/tmp/zipline-seed-snapshots/` (scratch, not committed).
- Idempotency: `./tester-env seed` on an already-seeded DB prints
  "already seeded (setup done, all records present); verified." and exits 0;
  a non-fresh, non-seeded DB is refused with a "run reset first" error (exit 1).

### Post-seed probes

- `GET /go/docs` -> 302 `https://docs.northwind-labs.example/zipline-guide` (same for
  changelog/support); note vanity shortcuts live under the default `urls.route` `/go/`,
  not at the site root.
- `GET /raw/release-notes.txt` -> 200 file content.
- Container-perspective probe: `http://172.16.0.1:8150/api/healthcheck` -> `{"pass":true}`.

### Seed caveats

- `POST /api/setup` works exactly once per database — this is what makes reset->seed
  deterministic; seed refuses to run on a non-fresh DB unless the full seed is present.
- The login route is rate-limited (10 req / 7 s); the harness retries on HTTP 429.
- `GET /api/users` lists only roles the caller can interact with (SUPERADMIN never
  appears in it); verify takes the admin identity from the login response.
- Known nondeterministic fields (never asserted): random `url.code` (unused — every
  seeded URL has a vanity), cuid2 ids, timestamps, session cookie values.

## Handoff (updated)

Stack left RUNNING in the **SEEDED** state at `http://127.0.0.1:8150/`
(browser: `http://172.16.0.1:8150/`), both containers healthy, verify exit 0.
Next: `browser-checker` for visible seed verification (login as
admin/zipline-admin-2026; URLs dashboard should show docs/changelog/support,
files list release-notes.txt / onboarding.md / team-directory.txt, folder
"Release Archive" with 2 files, admin/invites page one 2099 invite, admin/users
page casey:USER).

## Fork / baseline / submodule integration (fork-integrator, 2026-12-17)

Status: `forked_submodule`. All tester-env tooling now lives inside this fork;
the prospect checkout `.work/prospects/zipline` is scratch only.

- Fork: https://github.com/sma-rl-dev/zipline, created with
  `gh repo fork https://github.com/diced/zipline --org sma-rl-dev --remote=false`
  (org namespace, NOT personal; gh names the fork after the upstream repo, which
  already matches the slug `zipline`). Verified via `gh repo view
  sma-rl-dev/zipline`: parent = `diced/zipline`.
- Branch: `tester-env-baseline`, created at upstream v4.8.4
  (`7f2b2d0c355810a5159ee53c6fd4facbf6043988`, upstream source unmodified) plus
  tooling commit `1810f282bdcc24ff2bade9d8faeb50a29d784b39` (docker-compose.tester-env.yml,
  tester-env, tester-env-seed.mjs, tester-env-seed.json, DEPLOY-SMA.md — the only
  files added; no build artifacts, no .env secrets). The branch tip is this
  DEPLOY-SMA.md evidence commit; the exact tip SHA is pinned in the corpus repo
  (`status/apps/zipline.toml`, `[fork].submodule_commit`).
- Submodule: added from the corpus repo root with
  `git submodule add -b tester-env-baseline https://github.com/sma-rl-dev/zipline.git apps/zipline`
  and checked out at the pushed branch tip; `.gitmodules` + gitlink staged in the
  corpus repo, uncommitted (corpus convention).

### Fork-path proof (run from the SUBMODULE checkout apps/zipline, not the prospect)

Replaced the prospect-launched stack (same compose project `tester-env-zipline`,
same image `tester-env-zipline:dev` and volume names):

- `./tester-env reset` -> exit 0: scoped `down -v` (3 volumes + network removed),
  fresh start, `/api/healthcheck` -> 200 `{"pass":true}`, `/api/setup` ->
  `{"firstSetup":true}` (first-run state confirmed).
- `./tester-env seed` -> exit 0: superadmin created via `POST /api/setup`, then
  URLs/files/folder/invite/second user via the public API; embedded verify PASS.
- `./tester-env verify` -> exit 0: urls [ok] changelog/docs/support; files [ok]
  onboarding.md (208B), release-notes.txt (194B), team-directory.txt (105B);
  folders [ok] Release Archive {release-notes.txt, team-directory.txt}; invites
  [ok] 2099-01-01T00:00:00.000Z maxUses=50 uses=0; users [ok] admin:SUPERADMIN,
  casey:USER. "verify PASS: all seeded records match tester-env-seed.json".
- `curl http://127.0.0.1:8150/api/healthcheck` -> `{"pass":true}`.

### Final stop (browser work complete)

- `./tester-env stop` (CLI's own stop) then
  `docker compose -f docker-compose.tester-env.yml down -v` (the CLI's reset
  wipe) from the submodule: containers `tester-env-zipline-zipline-1` and
  `tester-env-zipline-postgres-1` removed; volumes
  `tester-env-zipline_pgdata/_uploads/_themes` and network
  `tester-env-zipline_default` removed; port 8150 closed (curl -> HTTP 000,
  nothing listening).
- Verified afterwards: `docker ps -a` shows no tester-env-zipline containers,
  `docker volume ls` shows no tester-env-zipline volumes, image
  `tester-env-zipline:dev` (914a79423fd8) kept per the no-rmi reset policy.
  No alearn/chromium-browser image, chromium-ls* container, or
  tester-env.launcher=1 tunnel was touched.
