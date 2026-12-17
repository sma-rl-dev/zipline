#!/usr/bin/env node
// Deterministic "Northwind Labs" seed/verify harness for Zipline v4.8.4.
//
// Runs INSIDE the app container (docker exec, see ./tester-env seed|verify),
// against the app at 127.0.0.1:3000 (override with ZIPLINE_BASE). Uses only
// Node built-ins. No npm install, no external network, fixed names/contents -
// reset + seed reproduces this state exactly.
//
// Modes:
//   node tester-env-seed.mjs seed      Fresh DB: create superadmin + all records
//   node tester-env-seed.mjs verify    Assert desired state, exit 1 on any gap
//   node tester-env-seed.mjs snapshot   Print stable-field JSON (determinism diff)
//
// Seeding goes through the app's own public API (the same calls the UI makes):
//   POST /api/setup                    superadmin (first run only)
//   POST /api/auth/login               session cookie
//   POST /api/user/urls                URL shortcuts (vanity, destination)
//   POST /api/upload                   multipart file upload (x-zipline-filename)
//   POST /api/user/folders             folder + file membership
//   POST /api/auth/invites             invite (long explicit expiry + maxUses)
//   POST /api/users                    non-admin user (admin only)

import http from 'node:http';

const BASE = process.env.ZIPLINE_BASE ?? 'http://127.0.0.1:3000';
const ADMIN_USER = process.env.ZIPLINE_USERNAME ?? 'admin';
const ADMIN_PASS = process.env.ZIPLINE_PASSWORD ?? 'zipline-admin-2026';

// ---------------------------------------------------------------- desired state
// Theme: a small internal file-sharing instance used by the fictional
// "Northwind Labs" team - link shortcuts for their docs/support sites,
// release/onboarding files, one archive folder, one standing invite.

const URLS = [
  { vanity: 'docs', destination: 'https://docs.northwind-labs.example/zipline-guide', enabled: true },
  { vanity: 'changelog', destination: 'https://changelog.northwind-labs.example/2026-q4', enabled: true },
  { vanity: 'support', destination: 'https://support.northwind-labs.example/helpdesk', enabled: true },
];

const FILES = [
  {
    filename: 'release-notes.txt',
    storedName: 'release-notes.txt',
    mimetype: 'text/plain',
    content:
      'Northwind Labs - Zipline v4.8.4 Release Notes\n' +
      '\n' +
      '- Deterministic tester-env baseline seeded through the public API\n' +
      '- URL shortcuts: docs, changelog, support\n' +
      '- See onboarding.md for the team guide\n',
  },
  {
    filename: 'onboarding.md',
    storedName: 'onboarding.md',
    mimetype: 'text/markdown',
    content:
      '# Northwind Labs Onboarding\n' +
      '\n' +
      'Welcome to the team file share.\n' +
      '\n' +
      '- Use the `docs` shortcut for internal guides.\n' +
      '- File an issue via the `support` shortcut.\n' +
      '- Release history lives in the Release Archive folder.\n',
  },
  {
    filename: 'team-directory.txt',
    storedName: 'team-directory.txt',
    mimetype: 'text/plain',
    content:
      'Northwind Labs Team Directory\n' +
      '\n' +
      'admin - System Administrator (SUPERADMIN)\n' +
      'casey - Support Engineer (USER)\n',
  },
];

// Folder contains the first and third file (by stored name); onboarding.md
// stays at root so list/breadcrumb views show both states.
const FOLDER = {
  name: 'Release Archive',
  isPublic: false,
  files: ['release-notes.txt', 'team-directory.txt'],
};

// Long explicit expiry (2099) + explicit maxUses so the background
// clearInvites task (deletes expired or fully-used invites) never removes it.
const INVITE = {
  expiresAt: 'date=2099-01-01T00:00:00.000Z', // stored verbatim as a Date
  maxUses: 50,
};

const CASEY = { username: 'casey', password: 'zipline-casey-2026', role: 'USER' };

// ---------------------------------------------------------------- plumbing

function request(method, path, opts = {}) {
  const { json, raw, headers = {}, cookie } = opts;
  const data = raw ?? (json !== undefined ? Buffer.from(JSON.stringify(json)) : null);
  const h = { ...headers };
  if (json !== undefined) h['Content-Type'] = 'application/json';
  if (cookie) h.Cookie = cookie;
  if (data) h['Content-Length'] = data.length;
  return new Promise((resolve, reject) => {
    const req = http.request(BASE + path, { method, headers: h }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed = null;
        try {
          parsed = JSON.parse(text);
        } catch {
          /* non-JSON body */
        }
        resolve({ status: res.statusCode, text, json: parsed, setCookie: res.headers['set-cookie'] ?? [] });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

function expectOk(r, what) {
  if (r.status !== 200) {
    throw new Error(`${what} failed: HTTP ${r.status}: ${r.text.slice(0, 200)}`);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The login route is rate-limited (10 requests / 7s) and one process run may
// log in as admin + casey back-to-back, so retry politely on HTTP 429.
async function login(username, password) {
  for (let attempt = 1; ; attempt++) {
    const r = await request('POST', '/api/auth/login', { json: { username, password } });
    if (r.status === 429 && attempt < 5) {
      await sleep(1500);
      continue;
    }
    expectOk(r, `login as ${username}`);
    const cookie = r.setCookie.map((c) => c.split(';')[0]).join('; ');
    return { cookie, user: r.json.user };
  }
}

async function firstSetup() {
  const r = await request('GET', '/api/setup');
  return { fresh: r.status === 200 && r.json?.firstSetup === true, status: r.status };
}

function multipart(filename, content, mimetype) {
  const boundary = 'zipline-tester-env-seed-7f2b2d0c';
  const head = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${mimetype}\r\n\r\n`;
  const tail = `\r\n--${boundary}--\r\n`;
  return {
    body: Buffer.concat([Buffer.from(head, 'utf8'), Buffer.from(content, 'utf8'), Buffer.from(tail, 'utf8')]),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

// -------------------------------------------------------------- state reading

// Collects the seeded-surface state as stable fields only (no random ids,
// no timestamps). Used by verify (compare) and snapshot (determinism diff).
// GET /api/users only lists roles the admin can interact with (USER/ADMIN),
// so the superadmin identity comes from the login response instead.
async function collect(cookie, selfUser) {
  const get = (p) => request('GET', p, { cookie });

  const [urlsR, filesR, foldersR, invitesR, usersR] = await Promise.all([
    get('/api/user/urls'),
    get('/api/user/files?page=1&perpage=100'),
    get('/api/user/folders'),
    get('/api/auth/invites'),
    get('/api/users'),
  ]);
  for (const [r, what] of [[urlsR, 'list urls'], [filesR, 'list files'], [foldersR, 'list folders'], [invitesR, 'list invites'], [usersR, 'list users']]) {
    expectOk(r, what);
  }

  return {
    urls: urlsR.json
      .map((u) => ({ vanity: u.vanity, destination: u.destination, enabled: u.enabled, maxViews: u.maxViews }))
      .sort((a, b) => a.vanity.localeCompare(b.vanity)),
    files: filesR.json.page
      .map((f) => ({ name: f.name, type: f.type, size: f.size, originalName: f.originalName }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    folders: foldersR.json
      .map((f) => ({
        name: f.name,
        public: f.public,
        files: (f.files ?? []).map((x) => x.name).sort((a, b) => a.localeCompare(b)),
      }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    invites: invitesR.json
      .map((i) => ({
        expiresAt: new Date(i.expiresAt).toISOString(),
        maxUses: i.maxUses,
        uses: i.uses,
        inviter: i.inviter?.username,
      }))
      .sort((a, b) => a.expiresAt.localeCompare(b.expiresAt)),
    users: usersR.json
      .map((u) => ({ username: u.username, role: u.role }))
      .concat([{ username: selfUser.username, role: selfUser.role }])
      .sort((a, b) => a.username.localeCompare(b.username)),
  };
}

// Desired state in the same canonical shape as collect().
function desired() {
  return {
    urls: URLS.map((u) => ({ vanity: u.vanity, destination: u.destination, enabled: u.enabled, maxViews: null })).sort(
      (a, b) => a.vanity.localeCompare(b.vanity),
    ),
    files: FILES.map((f) => ({
      name: f.storedName,
      type: f.mimetype,
      size: Buffer.byteLength(f.content, 'utf8'),
      originalName: f.storedName,
    })).sort((a, b) => a.name.localeCompare(b.name)),
    folders: [{ name: FOLDER.name, public: FOLDER.isPublic, files: [...FOLDER.files].sort() }],
    invites: [{ expiresAt: '2099-01-01T00:00:00.000Z', maxUses: INVITE.maxUses, uses: 0, inviter: ADMIN_USER }],
    users: [
      { username: ADMIN_USER, role: 'SUPERADMIN' },
      { username: CASEY.username, role: CASEY.role },
    ].sort((a, b) => a.username.localeCompare(b.username)),
  };
}

function diffState(actual, want) {
  const failures = [];
  const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const groups = ['urls', 'files', 'folders', 'invites', 'users'];
  for (const g of groups) {
    if (!eq(actual[g], want[g])) {
      failures.push(`${g}: expected ${JSON.stringify(want[g])}, got ${JSON.stringify(actual[g])}`);
    }
  }
  return failures;
}

function printSummary(state, failures) {
  const mark = failures.length ? 'FAIL' : 'ok';
  console.log(`  urls    [${mark}] ${state.urls.map((u) => u.vanity).join(', ')}`);
  console.log(`  files   [${mark}] ${state.files.map((f) => `${f.name} (${f.size}B)`).join(', ')}`);
  console.log(`  folders [${mark}] ${state.folders.map((f) => `${f.name} {${f.files.join(', ')}}`).join(', ')}`);
  console.log(
    `  invites [${mark}] ${state.invites.map((i) => `${i.expiresAt} maxUses=${i.maxUses} uses=${i.uses}`).join(', ')}`,
  );
  console.log(`  users   [${mark}] ${state.users.map((u) => `${u.username}:${u.role}`).join(', ')}`);
}

// ------------------------------------------------------------------- seeding

async function seedRecords(cookie) {
  const post = (p, body, extra = {}) => request('POST', p, { cookie, json: body, ...extra });

  for (const u of URLS) {
    const r = await post('/api/user/urls', { vanity: u.vanity, destination: u.destination, enabled: u.enabled });
    expectOk(r, `create url ${u.vanity}`);
  }

  const fileIds = {};
  for (const f of FILES) {
    const mp = multipart(f.filename, f.content, f.mimetype);
    const r = await request('POST', '/api/upload', {
      cookie,
      raw: mp.body,
      headers: {
        'Content-Type': mp.contentType,
        'x-zipline-filename': f.storedName.replace(/\.[^.]+$/, ''),
        'x-zipline-original-name': 'true',
      },
    });
    expectOk(r, `upload ${f.filename}`);
    const created = r.json.files.find((x) => x.name === f.storedName);
    if (!created) throw new Error(`upload ${f.filename}: stored name ${f.storedName} not in response`);
    fileIds[f.storedName] = created.id;
  }

  const folderR = await post('/api/user/folders', {
    name: FOLDER.name,
    isPublic: FOLDER.isPublic,
    files: FOLDER.files.map((n) => fileIds[n]),
  });
  expectOk(folderR, `create folder ${FOLDER.name}`);

  const inviteR = await post('/api/auth/invites', { expiresAt: INVITE.expiresAt, maxUses: INVITE.maxUses });
  expectOk(inviteR, 'create invite');

  const caseyR = await post('/api/users', { username: CASEY.username, password: CASEY.password, role: CASEY.role });
  expectOk(caseyR, `create user ${CASEY.username}`);
}

// ---------------------------------------------------------------- entry points

async function verify() {
  const { fresh } = await firstSetup();
  if (fresh) throw new Error('DB is in first-run state; run seed first (setup not completed)');

  const { cookie, user } = await login(ADMIN_USER, ADMIN_PASS);
  const [state, want] = [await collect(cookie, user), desired()];
  const failures = diffState(state, want);

  // Cross-checks the casey account actually authenticates.
  try {
    await login(CASEY.username, CASEY.password);
  } catch (e) {
    failures.push(`casey login: ${e.message}`);
  }

  printSummary(state, failures);
  if (failures.length) {
    console.error(`!! verify FAILED (${failures.length} mismatch group(s)):`);
    for (const f of failures) console.error('    ' + f);
    process.exit(1);
  }
  console.log('==> verify PASS: all seeded records match tester-env-seed.json');
}

async function seed() {
  const { fresh } = await firstSetup();
  if (!fresh) {
    // Setup already done: either already seeded (verify + report), or a
    // non-fresh non-seeded DB (refuse; determinism requires reset first).
    const { cookie, user } = await login(ADMIN_USER, ADMIN_PASS);
    const failures = diffState(await collect(cookie, user), desired());
    if (failures.length) {
      console.error('!! DB is not fresh and not fully seeded. Run "./tester-env reset" first.');
      process.exit(1);
    }
    console.log('==> already seeded (setup done, all records present); verified.');
    return verify();
  }

  console.log(`==> Fresh DB: creating superadmin '${ADMIN_USER}' via POST /api/setup...`);
  const setupR = await request('POST', '/api/setup', { json: { username: ADMIN_USER, password: ADMIN_PASS } });
  expectOk(setupR, 'first-run setup');

  const { cookie } = await login(ADMIN_USER, ADMIN_PASS);
  console.log('==> Seeding URLs, files, folder, invite, and second user via the public API...');
  await seedRecords(cookie);
  console.log('==> Seed complete. Verifying...');
  return verify();
}

async function snapshot() {
  const { fresh } = await firstSetup();
  if (fresh) throw new Error('nothing seeded yet (first-run state)');
  const { cookie, user } = await login(ADMIN_USER, ADMIN_PASS);
  console.log(JSON.stringify(await collect(cookie, user), null, 2));
}

const mode = process.argv[2] ?? 'seed';
if (mode === 'seed') await seed();
else if (mode === 'verify') await verify();
else if (mode === 'snapshot') await snapshot();
else {
  console.error(`usage: node tester-env-seed.mjs <seed|verify|snapshot>`);
  process.exit(1);
}
