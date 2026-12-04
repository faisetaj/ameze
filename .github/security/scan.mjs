#!/usr/bin/env node
// Weekly security scan. No dependencies; runs on Node 20+.
//
// Checks the repo and its live site, then sends one summary to the ops panel.
// It prints almost nothing on purpose: workflow logs on a public repo are public,
// and a list of what is missing is a map for an attacker.
//
// Installed and updated by the site-security skill. Do not edit by hand in a repo;
// change the skill's copy and re-run its rollout.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';

const ROOT = process.cwd();
const SKIP_DIRS = new Set([
  'node_modules', '.git', '.next', 'dist', 'build', '.netlify', 'ios', 'android', 'Pods',
  '.expo', 'vendor', '.venv', 'venv', 'coverage', '.turbo', 'out', '.cache', '.vercel',
]);
const ORDER = { ok: 0, na: 0, warn: 1, bad: 2 };

const readText = (p) => { try { return fs.readFileSync(path.join(ROOT, p), 'utf8'); } catch { return null; } };
const readJson = (p) => { try { return JSON.parse(readText(p)); } catch { return null; } };
const cfg = readJson('.github/security/config.json') || {};
if (process.env.SECURITY_SITE) cfg.site = process.env.SECURITY_SITE; // local testing

function walk(dir, depth, out = []) {
  let entries = [];
  try { entries = fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const rel = dir ? `${dir}/${e.name}` : e.name;
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name) || depth <= 0) continue;
      walk(rel, depth - 1, out);
    } else if (e.isFile()) out.push(rel);
  }
  return out;
}
const FILES = walk('', 7);
const filesMatching = (re) => FILES.filter((f) => re.test(f));

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, {
    cwd: opts.cwd || ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
    timeout: opts.timeout || 180000, env: { ...process.env, ...(opts.env || {}) },
  });
  return { code: r.status, out: r.stdout || '', err: r.stderr || '' };
}

const check = (id, label, status, summary, items = []) =>
  ({ id, label, status, summary, items: items.slice(0, 12).map((s) => String(s).slice(0, 200)) });

// ── 1. Packages with known vulnerabilities ────────────────────────────────────
function auditOne(lockfile) {
  const dir = path.dirname(lockfile) || '.';
  const isPnpm = lockfile.endsWith('pnpm-lock.yaml');
  const base = isPnpm ? ['corepack', ['pnpm', 'audit', '--json']] : ['npm', ['audit', '--package-lock-only', '--json']];
  const prodFlag = isPnpm ? '--prod' : '--omit=dev';
  const parse = (r) => { try { return JSON.parse(r.out); } catch { return null; } };
  const env = { COREPACK_ENABLE_DOWNLOAD_PROMPT: '0' };
  const all = parse(run(base[0], base[1], { cwd: path.join(ROOT, dir), env }));
  const prod = parse(run(base[0], [...base[1], prodFlag], { cwd: path.join(ROOT, dir), env }));
  const counts = (j) => (j && j.metadata && j.metadata.vulnerabilities) || null;
  const names = [];
  if (prod) {
    if (prod.vulnerabilities) {
      for (const [name, v] of Object.entries(prod.vulnerabilities)) {
        if (v.severity === 'critical' || v.severity === 'high') {
          names.push(`${v.severity}: ${name}${v.fixAvailable ? ' (fix available)' : ' (no fix yet)'}`);
        }
      }
    } else if (prod.advisories) {
      for (const a of Object.values(prod.advisories)) {
        if (a.severity === 'critical' || a.severity === 'high') names.push(`${a.severity}: ${a.module_name}`);
      }
    }
  }
  return { dir, all: counts(all), prod: counts(prod), names };
}

function checkDeps() {
  const locks = filesMatching(/(^|\/)(package-lock\.json|pnpm-lock\.yaml)$/);
  const manifests = filesMatching(/(^|\/)package\.json$/);
  const yarn = filesMatching(/(^|\/)yarn\.lock$/);
  if (!locks.length && !manifests.length) return check('deps', 'Packages', 'na', 'No packages to check');
  const sum = { critical: 0, high: 0, moderate: 0, low: 0 };
  const dev = { critical: 0, high: 0, moderate: 0, low: 0 };
  const items = [];
  let failed = 0;
  for (const l of locks) {
    const r = auditOne(l);
    if (!r.all || !r.prod) { failed++; items.push(`${r.dir}: audit could not run`); continue; }
    for (const k of Object.keys(sum)) {
      sum[k] += r.prod[k] || 0;
      dev[k] += Math.max(0, (r.all[k] || 0) - (r.prod[k] || 0));
    }
    for (const n of r.names) items.push(`${r.dir === '.' ? '' : r.dir + ': '}${n}`);
  }
  const lockDirs = new Set(locks.map((l) => path.dirname(l)));
  const unlocked = manifests.filter((m) => {
    const d = path.dirname(m);
    if (lockDirs.has(d) || yarn.some((y) => path.dirname(y) === d)) return false;
    const pj = readJson(m) || {};
    const has = Object.keys(pj.dependencies || {}).length + Object.keys(pj.devDependencies || {}).length;
    // A workspace member is covered by the lockfile at the root.
    return has > 0 && !lockDirs.has('.');
  });
  for (const m of unlocked.slice(0, 3)) items.push(`${m}: no lockfile, cannot be checked`);
  for (const y of yarn.slice(0, 2)) items.push(`${y}: yarn lockfile is not checked by this scan`);

  const live = sum.critical + sum.high;
  const devBad = dev.critical + dev.high;
  let status = 'ok';
  if (live > 0) status = 'bad';
  else if (sum.moderate > 0 || devBad > 0 || failed > 0 || unlocked.length) status = 'warn';
  const parts = [];
  if (live) parts.push(`${sum.critical} critical, ${sum.high} high in live code`);
  if (sum.moderate) parts.push(`${sum.moderate} moderate`);
  if (devBad) parts.push(`${devBad} critical/high in build tools only`);
  if (failed) parts.push(`${failed} lockfile(s) could not be checked`);
  return check('deps', 'Packages', status, parts.length ? parts.join('; ') : 'No known vulnerabilities', items);
}

// ── 2. Leaked keys ────────────────────────────────────────────────────────────
const BASIC_SECRET_RE = new RegExp([
  'sk_live_[0-9a-zA-Z]{16,}', 'rk_live_[0-9a-zA-Z]{16,}', 'sk-ant-[A-Za-z0-9_-]{20,}',
  'AKIA[0-9A-Z]{16}', 'ghp_[A-Za-z0-9]{30,}', 'github_pat_[A-Za-z0-9_]{30,}',
  're_[A-Za-z0-9]{8}_[A-Za-z0-9]{20,}', 'sb_secret_[A-Za-z0-9_-]{20,}', 'nfp_[A-Za-z0-9]{30,}',
  'xox[bp]-[0-9A-Za-z-]{20,}', '-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----',
].join('|'));

function jwtRole(s) {
  try {
    const body = s.split('.')[1];
    return JSON.parse(Buffer.from(body, 'base64url').toString('utf8')).role || null;
  } catch { return null; }
}

// Keys that are designed to ship in a browser or app, so finding them is not a leak:
// Supabase publishable, Stripe publishable, PostHog project, AWS AppSync API keys.
const PUBLIC_KEY_RE = /^(sb_publishable_|pk_live_|pk_test_|phc_|da2-)/;
// Identifiers the generic rule mistakes for keys: UUIDs and Stripe object ids.
const NOT_A_KEY_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|(acct|cus|prod|price|sub|pi|pm|ch|in|evt)_[A-Za-z0-9]+)$/i;
// Rules that match by shape alone and need a human look rather than an alarm.
const REVIEW_RULES = /^(generic-api-key|gcp-api-key|curl-auth-header|curl-auth-user)$/;

function checkSecrets() {
  const items = [];
  const tracked = run('git', ['ls-files']).out.split('\n').filter(Boolean);
  const envFiles = tracked.filter((f) => /(^|\/)\.env(\.[\w-]+)?$/.test(f) && !/example|sample|template/i.test(f));
  for (const f of envFiles) items.push(`${f} is committed to the repo`);
  const ignorePaths = (cfg.ignoreSecretPaths || []).map((p) => String(p));
  const ignored = (file) => ignorePaths.some((p) => file === p || file.startsWith(p.replace(/\/?$/, '/')));

  let leaks = 0, review = 0;
  let engine = 'basic';
  const has = run('gitleaks', ['version']);
  if (has.code === 0) {
    engine = 'gitleaks';
    const report = path.join(os.tmpdir(), `gl-${process.pid}.json`);
    run('gitleaks', ['git', '--no-banner', '--log-level', 'error', '--exit-code', '0',
      '--report-format', 'json', '--report-path', report, '.'], { timeout: 420000 });
    let findings = [];
    try { findings = JSON.parse(fs.readFileSync(report, 'utf8')) || []; } catch { engine = 'basic'; }
    try { fs.unlinkSync(report); } catch {}
    const seen = new Set();
    const sure = [], maybe = [];
    for (const f of findings) {
      const secret = f.Secret || '';
      const file = f.File || '';
      const rule = f.RuleID || '';
      if (PUBLIC_KEY_RE.test(secret) || NOT_A_KEY_RE.test(secret)) continue;
      // Supabase anon keys are meant to be public; only the service key is a leak.
      if (/jwt/i.test(rule) && ['anon', 'authenticated'].includes(jwtRole(secret))) continue;
      if (/(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock)$/.test(file)) continue;
      if (/\.(example|sample|template)$|(^|\/)(test|tests|__tests__|fixtures)\//i.test(file)) continue;
      if (ignored(file)) continue;
      // One line per distinct key, however many commits or files it appears in.
      if (seen.has(secret)) continue;
      seen.add(secret);
      const current = secret.length > 0 && (readText(file) || '').includes(secret);
      const line = `${rule} in ${file}${current ? ' (still in the code)' : ' (in history, commit ' + String(f.Commit || '').slice(0, 7) + ')'}`;
      if (REVIEW_RULES.test(rule)) maybe.push(line); else sure.push(line);
    }
    leaks = sure.length; review = maybe.length;
    items.push(...sure, ...maybe);
  }
  if (engine === 'basic') {
    for (const f of tracked) {
      if (/\.(png|jpe?g|gif|webp|avif|ico|pdf|woff2?|ttf|mp4|mov|zip|lock)$/i.test(f) || ignored(f)) continue;
      const t = readText(f);
      if (t && t.length < 2_000_000 && BASIC_SECRET_RE.test(t)) { leaks++; items.push(`key pattern in ${f}`); }
    }
  }
  const scope = engine === 'basic' ? ' (basic scan, current files only)' : ' (full history)';
  const total = leaks + envFiles.length;
  if (total) {
    return check('secrets', 'Leaked keys', 'bad',
      `${total} leaked key(s)${review ? `, ${review} more to review` : ''}`, items);
  }
  if (review) return check('secrets', 'Leaked keys', 'warn', `${review} key-like value(s) to review`, items);
  return check('secrets', 'Leaked keys', 'ok', `None found${scope}`, items);
}

// ── 3 + 4. Live site: HTTPS and security headers ──────────────────────────────
function certDays(host) {
  return new Promise((resolve) => {
    const s = tls.connect({ host, port: 443, servername: host, timeout: 10000 }, () => {
      const c = s.getPeerCertificate();
      s.end();
      resolve(c && c.valid_to ? Math.floor((new Date(c.valid_to) - Date.now()) / 864e5) : null);
    });
    s.on('error', () => resolve(null));
    s.on('timeout', () => { s.destroy(); resolve(null); });
  });
}

async function checkLive() {
  if (!cfg.site) {
    return [check('https', 'HTTPS', 'na', 'No live address on record'),
            check('headers', 'Browser protections', 'na', 'No live address on record')];
  }
  const url = new URL(cfg.site);
  let res = null;
  try { res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(20000) }); } catch {}
  if (!res) {
    return [check('https', 'HTTPS', 'bad', 'Site did not answer over HTTPS'),
            check('headers', 'Browser protections', 'na', 'Site did not answer')];
  }
  const httpsItems = [];
  let httpsStatus = 'ok';
  let redirected = false;
  try {
    const plain = await fetch(`http://${url.host}/`, { redirect: 'manual', signal: AbortSignal.timeout(15000) });
    redirected = [301, 302, 307, 308].includes(plain.status) && /^https:/i.test(plain.headers.get('location') || '');
  } catch {}
  if (!redirected) { httpsStatus = 'bad'; httpsItems.push('Plain http:// is not redirected to https://'); }
  const days = await certDays(url.hostname);
  if (days === null) { httpsStatus = ORDER[httpsStatus] < 1 ? 'warn' : httpsStatus; httpsItems.push('Could not read the certificate'); }
  else if (days < 14) { httpsStatus = 'bad'; httpsItems.push(`Certificate expires in ${days} days`); }
  else if (days < 25) { httpsStatus = ORDER[httpsStatus] < 1 ? 'warn' : httpsStatus; httpsItems.push(`Certificate expires in ${days} days`); }
  if (res.status >= 500) { httpsStatus = 'bad'; httpsItems.push(`Home page returns HTTP ${res.status}`); }
  const httpsSummary = httpsItems.length ? httpsItems[0] : `On everywhere; certificate good for ${days} days`;

  const h = res.headers;
  const csp = h.get('content-security-policy') || '';
  const missing = [];
  if (!h.get('strict-transport-security')) missing.push('Strict-Transport-Security');
  if (!h.get('x-content-type-options')) missing.push('X-Content-Type-Options');
  if (!h.get('referrer-policy')) missing.push('Referrer-Policy');
  if (!h.get('x-frame-options') && !/frame-ancestors/i.test(csp)) missing.push('X-Frame-Options');
  if (!h.get('permissions-policy')) missing.push('Permissions-Policy');
  const items = missing.map((m) => `Missing ${m}`);
  if (!csp) items.push('No Content-Security-Policy (optional, needs per-site tuning)');
  return [
    check('https', 'HTTPS', httpsStatus, httpsSummary, httpsItems),
    check('headers', 'Browser protections', missing.length ? 'warn' : 'ok',
      missing.length ? `${missing.length} of 5 headers missing` : 'All 5 headers set', items),
  ];
}

// ── 5. Row-level security (Supabase) ──────────────────────────────────────────
function checkRls() {
  const sqlFiles = filesMatching(/\.sql$/i);
  const usesSupabase = FILES.some((f) => f.startsWith('supabase/') || f.includes('/supabase/')) ||
    FILES.filter((f) => /(^|\/)package\.json$/.test(f)).some((f) => /@supabase\//.test(readText(f) || ''));
  if (!usesSupabase || !sqlFiles.length) return check('rls', 'Row-level security', 'na', 'No Supabase schema in this repo');
  const tables = new Map();
  const rls = new Set();
  let dynamicLoop = false;
  const norm = (n) => n.replace(/"/g, '').toLowerCase();
  for (const f of sqlFiles.sort()) {
    const t = (readText(f) || '').replace(/--[^\n]*/g, '');
    for (const m of t.matchAll(/create\s+table\s+(?:if\s+not\s+exists\s+)?([\w."]+)/gi)) {
      const name = norm(m[1]);
      const [schema, table] = name.includes('.') ? name.split('.') : ['public', name];
      if (schema === 'public') tables.set(table, f);
    }
    for (const m of t.matchAll(/drop\s+table\s+(?:if\s+exists\s+)?([\w."]+)/gi)) tables.delete(norm(m[1]).replace(/^public\./, ''));
    for (const m of t.matchAll(/alter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?([\w."]+)\s+enable\s+row\s+level\s+security/gi)) {
      rls.add(norm(m[1]).replace(/^public\./, ''));
    }
    // RLS switched on inside a loop: either over a literal list of names, or over a catalog query.
    for (const block of t.matchAll(/do\s+\$\$([\s\S]*?)\$\$/gi)) {
      const b = block[1];
      if (!/enable\s+row\s+level\s+security/i.test(b)) continue;
      const arr = b.match(/array\s*\[([\s\S]*?)\]/i);
      if (arr) for (const n of arr[1].matchAll(/'([\w.]+)'/g)) rls.add(norm(n[1]).replace(/^public\./, ''));
      if (/information_schema|pg_tables|pg_class/i.test(b)) dynamicLoop = true;
    }
  }
  const missing = [...tables.keys()].filter((t) => !rls.has(t));
  if (!tables.size) return check('rls', 'Row-level security', 'na', 'No tables defined in the schema files');
  if (!missing.length) return check('rls', 'Row-level security', 'ok', `On for all ${tables.size} tables (schema files)`);
  if (dynamicLoop) {
    return check('rls', 'Row-level security', 'ok',
      `On for ${tables.size - missing.length} tables by name; the rest are switched on by a loop in the schema`,
      [`Not individually confirmed: ${missing.slice(0, 8).join(', ')}${missing.length > 8 ? '…' : ''}`]);
  }
  return check('rls', 'Row-level security', 'bad', `${missing.length} of ${tables.size} tables have no RLS`,
    missing.map((t) => `${t} (${tables.get(t)})`));
}

// ── 6. Rate limiting ──────────────────────────────────────────────────────────
function checkRateLimit() {
  const endpoints = filesMatching(/(^|\/)(netlify\/(functions|edge-functions)|supabase\/functions)\/.+\.(m?js|ts)$/)
    .concat(filesMatching(/(^|\/)(app|pages)\/api\/.+\.(m?js|ts)$/))
    .concat(filesMatching(/(^|\/)app\/.*\/route\.(m?js|ts)$/));
  const pkgs = filesMatching(/(^|\/)package\.json$/).map((f) => readText(f) || '').join('\n');
  const server = /"express"|"fastify"|"hono"|"koa"/.test(pkgs);
  if (!endpoints.length && !server) return check('ratelimit', 'Rate limiting', 'na', 'No server endpoints');
  const evidence = [];
  if (/rate_limit/.test(readText('netlify.toml') || '')) evidence.push('netlify.toml');
  for (const f of endpoints) if (/rateLimit\s*:/.test(readText(f) || '')) evidence.push(f);
  if (/express-rate-limit|@upstash\/ratelimit|rate-limiter-flexible/.test(pkgs)) evidence.push('rate-limit package');
  for (const f of FILES) {
    if (/rate-?limit/i.test(path.basename(f)) && /\.(m?js|ts)$/.test(f)) evidence.push(f);
  }
  if (evidence.length) return check('ratelimit', 'Rate limiting', 'ok', 'In place', evidence.slice(0, 5));
  return check('ratelimit', 'Rate limiting', 'warn', `${endpoints.length || 'Server'} endpoint(s) with no rate limit`);
}

// ── 7. Bot protection on forms ────────────────────────────────────────────────
function checkBots() {
  const pages = filesMatching(/\.(html|astro|jsx|tsx|vue|svelte)$/i);
  let forms = 0, captcha = 0, honeypot = 0;
  for (const f of pages) {
    const t = readText(f);
    if (!t || !/<form[\s>]/i.test(t)) continue;
    forms++;
    if (/turnstile|recaptcha|hcaptcha/i.test(t)) captcha++;
    else if (/netlify-honeypot|bot-field|honeypot/i.test(t)) honeypot++;
  }
  if (!forms) return check('bots', 'Bot protection', 'na', 'No forms');
  const open = forms - captcha - honeypot;
  // A hidden trap field can have any name; the reliable sign is the server code that checks it.
  const serverSide = filesMatching(/(^|\/)(netlify\/functions|supabase\/functions|server|api)\/.+\.(m?js|ts)$/)
    .filter((f) => /honeypot|turnstile|recaptcha|hcaptcha/i.test(readText(f) || ''));
  if (open > 0 && serverSide.length) {
    return check('bots', 'Bot protection', 'ok',
      `Bot check found in server code; ${open} form page(s) not individually confirmed`, serverSide.slice(0, 4));
  }
  if (open > 0) return check('bots', 'Bot protection', 'warn', `${open} of ${forms} form page(s) have no CAPTCHA or honeypot`);
  return check('bots', 'Bot protection', 'ok', captcha ? `CAPTCHA on ${captcha}, honeypot on ${honeypot} form page(s)` : `Honeypot on all ${forms} form page(s)`);
}

// ── 8. Auto-updates and patches waiting ───────────────────────────────────────
async function gh(pathname) {
  const token = process.env.GITHUB_TOKEN;
  if (!token || !process.env.GITHUB_REPOSITORY) return null;
  try {
    const r = await fetch(`https://api.github.com${pathname}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' },
      signal: AbortSignal.timeout(15000),
    });
    return r.ok ? await r.json() : null;
  } catch { return null; }
}

async function checkUpdates() {
  const hasConfig = FILES.includes('.github/dependabot.yml') || FILES.includes('.github/dependabot.yaml');
  const repo = process.env.GITHUB_REPOSITORY;
  const prs = (repo && await gh(`/repos/${repo}/pulls?state=open&per_page=100`)) || [];
  const waiting = prs.filter((p) => p.user && p.user.login === 'dependabot[bot]');
  const items = waiting.map((p) => {
    const d = Math.floor((Date.now() - new Date(p.created_at)) / 864e5);
    return `#${p.number} ${p.title} (${d}d) ${p.html_url}`;
  });
  const old = waiting.filter((p) => (Date.now() - new Date(p.created_at)) / 864e5 > 7).length;
  if (!hasConfig) return { c: check('updates', 'Auto-updates', 'warn', 'Not set up', items), prs: waiting.length };
  if (old) return { c: check('updates', 'Auto-updates', 'warn', `${waiting.length} update(s) waiting for your click, ${old} for over a week`, items), prs: waiting.length };
  return { c: check('updates', 'Auto-updates', 'ok', waiting.length ? `On; ${waiting.length} update(s) waiting for your click` : 'On; nothing waiting', items), prs: waiting.length };
}

// ── 9. AI review on pull requests ─────────────────────────────────────────────
function checkReview() {
  const installed = FILES.includes('.github/workflows/ai-security-review.yml');
  if (!installed) return check('review', 'AI code review', 'na', 'Not installed');
  if (process.env.HAS_AI_KEY === 'true') return check('review', 'AI code review', 'ok', 'Reviews every pull request');
  return check('review', 'AI code review', 'warn', 'Installed but waiting on an API key');
}

// ── Run and report ────────────────────────────────────────────────────────────
const safe = async (id, label, fn) => {
  try { return await fn(); } catch (e) { return check(id, label, 'warn', 'Check could not run', [String(e && e.message || e)]); }
};

const checks = [];
checks.push(await safe('deps', 'Packages', checkDeps));
checks.push(await safe('secrets', 'Leaked keys', checkSecrets));
const live = await safe('https', 'HTTPS', checkLive);
checks.push(...(Array.isArray(live) ? live : [live]));
checks.push(await safe('rls', 'Row-level security', checkRls));
checks.push(await safe('ratelimit', 'Rate limiting', checkRateLimit));
checks.push(await safe('bots', 'Bot protection', checkBots));
const up = await safe('updates', 'Auto-updates', checkUpdates);
checks.push(up.c || up);
checks.push(await safe('review', 'AI code review', checkReview));

const repoInfo = process.env.GITHUB_REPOSITORY ? await gh(`/repos/${process.env.GITHUB_REPOSITORY}`) : null;
const status = checks.reduce((w, c) => (ORDER[c.status] > ORDER[w] ? c.status : w), 'ok');
const report = {
  v: 1,
  repo: process.env.GITHUB_REPOSITORY || cfg.repo || path.basename(ROOT),
  name: cfg.name || null,
  profile: cfg.profile || 'site',
  site: cfg.site || null,
  public: repoInfo ? !repoInfo.private : null,
  sha: (process.env.GITHUB_SHA || '').slice(0, 7),
  runUrl: process.env.GITHUB_RUN_ID
    ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}` : null,
  ranAt: new Date().toISOString(),
  status,
  checks,
};

if (process.argv.includes('--print')) {
  // Local use only. Never pass --print in a workflow.
  console.log(JSON.stringify(report, null, 2));
}

const hub = process.env.SECURITY_HUB_URL;
const key = process.env.SECURITY_INGEST_KEY;
if (hub && key) {
  try {
    const r = await fetch(`${hub.replace(/\/$/, '')}/api/security`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-ingest-key': key },
      body: JSON.stringify({ op: 'report', report }),
      signal: AbortSignal.timeout(20000),
    });
    console.log(`Scan finished. Report delivered: ${r.ok ? 'yes' : 'no (HTTP ' + r.status + ')'}.`);
    if (!r.ok) process.exitCode = 1;
  } catch {
    console.log('Scan finished. Report could not be delivered.');
    process.exitCode = 1;
  }
} else {
  console.log('Scan finished. No ops panel address configured, so nothing was sent.');
}
