#!/usr/bin/env node
/**
 * FlowKy Bot — dependency updates that arrive already tested.
 *
 * Dependabot opens a pull request and leaves you to find out whether it builds.
 * This does the opposite: it applies the updates, runs your verification, and
 * when something breaks it binary-searches for the culprit, drops it, and ships
 * everything that passed. What lands is green by construction.
 *
 * Node, not shell — one runtime that works on macOS, Linux and Windows runners
 * alike. Zero dependencies, so the tool that audits your supply chain does not
 * add to it.
 *
 * Exit codes: 0 = report written (with or without changes), 1 = internal error.
 */

import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { appendFileSync } from 'node:fs';

const CWD = process.cwd();
const DRY_RUN = process.argv.includes('--dry-run');

/** Majors are held back by default: they are the ones that need a human. */
const ALLOW_MAJOR = process.env.FLOWKY_ALLOW_MAJOR === 'true';

/* ------------------------------------------------------------------ shell -- */

/**
 * `npm outdated` and `npm audit` both exit non-zero when they have something to
 * report, which is the normal case here. Capture output and ignore the code.
 */
/**
 * On Windows `npm` is a `.cmd` shim, and since the fix for CVE-2024-27980 Node
 * refuses to spawn one without a shell. So Windows gets `shell: true` — which
 * concatenates rather than passes arguments, and would therefore be an
 * injection surface for anything registry-supplied. `assertSafeSpec` below is
 * what makes that safe: nothing unvalidated ever reaches this.
 */
const NEEDS_SHELL = process.platform === 'win32';

function run(cmd, args, { allowFail = false } = {}) {
  try {
    return execFileSync(cmd, args, {
      cwd: CWD,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 32 * 1024 * 1024,
      shell: NEEDS_SHELL
    });
  } catch (err) {
    // A non-zero exit is expected from `npm outdated` and `npm audit` and is
    // handled by the caller. A failure to *start* the process is not: it would
    // otherwise surface as empty output, which parses as "nothing to update"
    // and reports success having done nothing at all.
    if (err.status === undefined || err.status === null) {
      throw new Error(`could not run \`${cmd}\`: ${err.code ?? err.message}`);
    }
    if (allowFail) return err.stdout ?? '';
    throw err;
  }
}

/**
 * npm package names and versions cannot contain shell metacharacters. Anything
 * that does is not a real package, so refusing it costs nothing and closes the
 * hole the Windows shell above would otherwise open.
 */
const SAFE_NAME = /^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;
const SAFE_VERSION = /^[0-9A-Za-z.+-]+$/;

function assertSafeSpec(name, version) {
  if (!SAFE_NAME.test(name) || !SAFE_VERSION.test(version)) {
    throw new Error(`refusing to install suspicious spec: ${name}@${version}`);
  }
  return `${name}@${version}`;
}

function json(text, fallback) {
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

/* ----------------------------------------------------------------- semver -- */

function parts(v) {
  const m = /^\D*(\d+)\.(\d+)\.(\d+)/.exec(String(v ?? ''));
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** 'major' | 'minor' | 'patch' | null — null when unparseable or not an upgrade. */
function bump(from, to) {
  const a = parts(from);
  const b = parts(to);
  if (!a || !b) return null;
  if (b[0] !== a[0]) return b[0] > a[0] ? 'major' : null;
  if (b[1] !== a[1]) return b[1] > a[1] ? 'minor' : null;
  if (b[2] !== a[2]) return b[2] > a[2] ? 'patch' : null;
  return null;
}

/* --------------------------------------------------------------- discover -- */

function outdated() {
  const raw = json(run('npm', ['outdated', '--json', '--long'], { allowFail: true }), {});
  const out = [];

  for (const [name, value] of Object.entries(raw)) {
    // npm returns an array here when a package resolves differently across
    // workspaces. Take the lowest current version: updating to satisfy that one
    // satisfies the rest.
    const entries = Array.isArray(value) ? value : [value];
    const entry = entries.slice().sort((x, y) => String(x.current).localeCompare(String(y.current)))[0];
    if (!entry?.current || !entry?.latest) continue;

    const level = bump(entry.current, entry.latest);
    if (!level) continue;

    out.push({
      name,
      current: entry.current,
      latest: entry.latest,
      wanted: entry.wanted ?? entry.latest,
      level,
      type: entry.type ?? 'dependencies'
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** Package names with a known advisory, by highest severity. */
function advisories() {
  const raw = json(run('npm', ['audit', '--json'], { allowFail: true }), {});
  const found = new Map();

  for (const [name, v] of Object.entries(raw.vulnerabilities ?? {})) {
    if (v?.severity && v.severity !== 'info') found.set(name, v.severity);
  }
  return found;
}

/* ----------------------------------------------------------------- verify -- */

function scripts() {
  if (!existsSync(`${CWD}/package.json`)) return {};
  return json(readFileSync(`${CWD}/package.json`, 'utf8'), {}).scripts ?? {};
}

/**
 * The scripts that make up the verification gate. Runs whatever the project
 * already has — we do not invent a command, because a made-up one either fails
 * on every project or passes vacuously on all of them.
 *
 * A `verify` script is the project's own statement of what green means, and is
 * run alone. Without one the gate is guessed from the conventional names, and
 * the guess misses tests kept under other names: flowky-vscode keeps its tests
 * in `test:unit`, `test:bridge` and `test:claude`, so a guessed gate ran lint and
 * typecheck only and called an update that broke CI verified.
 */
function gate() {
  const s = scripts();
  if (s.verify) return ['verify'];
  return ['build', 'test', 'lint', 'typecheck'].filter(n => s[n]);
}

function verify() {
  // Files derived from the lockfile are regenerated first, so the gate checks
  // them as they will be committed.
  const steps = [...(scripts()['deps:refresh'] ? ['deps:refresh'] : []), ...gate()];
  if (steps.length === 0) return { ok: true, steps: [], note: 'no verify, build, test, lint or typecheck script' };

  for (const step of steps) {
    try {
      const before = step === 'deps:refresh' ? changedFiles() : null;
      run('npm', ['run', step, '--if-present']);
      if (before) {
        // Only what the refresh itself rewrote: the install may have touched
        // other tracked files, which are not the refresh's to commit.
        const after = changedFiles();
        refreshed = [...after.keys()].filter(
          f => f !== 'package.json' && f !== 'package-lock.json' && before.get(f) !== after.get(f)
        );
      }
    } catch (err) {
      const output = `${err.stdout ?? ''}${err.stderr ?? ''}`;
      return { ok: false, failed: step, steps, output: output.slice(-4000) };
    }
  }
  return { ok: true, steps };
}

/**
 * Tracked files that `deps:refresh` rewrote for the current install — files
 * derived from the lockfile, such as a third-party notices file. They belong in
 * the same commit as the lockfile, and are reset with it between attempts.
 */
let refreshed = [];

/** Tracked files that differ from the last commit, each with its content hash ('' when deleted). */
function changedFiles() {
  const names = run('git', ['diff', '--name-only', '--relative'])
    .split('\n')
    .map(f => f.trim())
    .filter(Boolean);
  const out = new Map();
  for (const f of names) {
    out.set(f, existsSync(`${CWD}/${f}`) ? run('git', ['hash-object', '--', f]).trim() : '');
  }
  return out;
}

/** Restores the manifest, the lockfile and whatever the last refresh rewrote. */
function reset() {
  run('git', ['checkout', '--', 'package.json', 'package-lock.json', ...refreshed], { allowFail: true });
  refreshed = [];
}

/**
 * How package.json writes a version range: '' for an exact pin, or its prefix.
 * npm saves every install with `^` by default, which would quietly turn an
 * exact pin, or a `~` range, into a `^` range. Null when the range is anything
 * else, which npm's default then writes.
 */
const declared = (() => {
  if (!existsSync(`${CWD}/package.json`)) return new Map();
  const pkg = json(readFileSync(`${CWD}/package.json`, 'utf8'), {});
  const out = new Map();
  for (const section of ['dependencies', 'devDependencies', 'optionalDependencies']) {
    for (const [name, range] of Object.entries(pkg[section] ?? {})) {
      const m = /^([~^]?)\d+\.\d+\.\d+$/.exec(String(range));
      out.set(name, m ? m[1] : null);
    }
  }
  return out;
})();

function install(set) {
  reset();
  if (set.length === 0) {
    run('npm', ['ci'], { allowFail: true });
    return;
  }
  // One install per range style, so each package keeps the one it was declared with.
  const byPrefix = new Map();
  for (const u of set) {
    const prefix = declared.get(u.name) ?? '^';
    byPrefix.set(prefix, [...(byPrefix.get(prefix) ?? []), assertSafeSpec(u.name, u.latest)]);
  }
  for (const [prefix, specs] of byPrefix) {
    const style = prefix === '' ? ['--save-exact'] : [`--save-prefix=${prefix}`];
    run('npm', ['install', '--no-audit', '--no-fund', ...style, ...specs]);
  }
}

/**
 * Delta debugging. Isolates one culprit per pass with a binary search, drops it,
 * and retries the remainder — so several independent breakages still resolve.
 *
 * Cost is O(k log n) verifications for k culprits, rather than the O(n) of
 * testing every update on its own.
 */
function isolate(candidates, log) {
  // Establish the tree is green BEFORE touching anything.
  //
  // Without this the search is meaningless on an already-red suite: no subset
  // ever verifies, so it narrows to one arbitrary package, blames it, drops it,
  // and repeats until nothing is left. Observed in the wild — 15 packages each
  // "breaking test", 37 minutes of CI, and a conclusion that was pure noise.
  const baseline = verify();
  if (!baseline.ok) {
    log(`\`${baseline.failed}\` fails on the unmodified tree — no update is responsible`);
    return { keep: [], culprits: [], result: baseline, preexisting: true };
  }

  let keep = candidates.slice();
  const culprits = [];

  for (let pass = 0; pass < candidates.length; pass++) {
    install(keep);
    const result = verify();
    if (result.ok) return { keep, culprits, result };

    log(`  verification failed on \`${result.failed}\` with ${keep.length} update(s) — isolating`);

    // Find one package whose removal is necessary for the suite to pass.
    let lo = keep.slice();
    while (lo.length > 1) {
      const half = lo.slice(0, Math.ceil(lo.length / 2));
      const rest = keep.filter(u => !half.includes(u));
      install(rest);
      if (verify().ok) {
        // Removing this half fixed it, so a culprit lives in it.
        lo = half;
      } else {
        // Still broken without that half, so a culprit is in the other one.
        const other = lo.slice(Math.ceil(lo.length / 2));
        if (other.length === 0) break;
        lo = other;
      }
    }

    const culprit = lo[0];
    if (!culprit) {
      // Nothing isolable: the failure predates our changes. Say so rather than
      // blaming a dependency at random.
      install([]);
      return { keep: [], culprits, result, preexisting: true };
    }

    culprits.push({ ...culprit, failed: result.failed });
    keep = keep.filter(u => u !== culprit);
    log(`  held back \`${culprit.name}\` — breaks \`${result.failed}\``);

    if (keep.length === 0) {
      install([]);
      return { keep, culprits, result };
    }
  }
  return { keep, culprits };
}

/* -------------------------------------------------------------------- AI -- */

/**
 * Headers that authenticate to the Claude API, or null when none is configured.
 *
 * Either an API key, or no key at all: workload identity federation. GitHub
 * issues this job a short-lived identity token, which Anthropic exchanges for
 * an access token under a federation rule that names this repository and
 * workflow. That needs the job permission `id-token: write`, which is why the
 * workflow summarises in a job of its own, where no dependency code runs.
 */
async function claudeAuth() {
  if (process.env.ANTHROPIC_API_KEY) {
    return { 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' };
  }
  const rule = process.env.ANTHROPIC_FEDERATION_RULE_ID;
  const organization = process.env.ANTHROPIC_ORGANIZATION_ID;
  if (!rule || !organization) return null;

  const { ACTIONS_ID_TOKEN_REQUEST_URL: url, ACTIONS_ID_TOKEN_REQUEST_TOKEN: bearer } = process.env;
  if (!url || !bearer) throw new Error('federation needs the job permission `id-token: write`');
  const audience = process.env.ANTHROPIC_AUDIENCE || 'https://api.anthropic.com';
  const github = await fetch(`${url}&audience=${encodeURIComponent(audience)}`, {
    headers: { authorization: `Bearer ${bearer}` },
    signal: AbortSignal.timeout(30_000)
  });
  if (!github.ok) throw new Error(`GitHub identity token: HTTP ${github.status}`);
  const { value: assertion } = await github.json();

  const exchange = await fetch('https://api.anthropic.com/v1/oauth/token', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
      federation_rule_id: rule,
      organization_id: organization,
      ...(process.env.ANTHROPIC_SERVICE_ACCOUNT_ID ? { service_account_id: process.env.ANTHROPIC_SERVICE_ACCOUNT_ID } : {}),
      ...(process.env.ANTHROPIC_WORKSPACE_ID ? { workspace_id: process.env.ANTHROPIC_WORKSPACE_ID } : {})
    }),
    signal: AbortSignal.timeout(30_000)
  });
  if (!exchange.ok) throw new Error(`token exchange: HTTP ${exchange.status} ${await exchange.text()}`);
  const { access_token: token } = await exchange.json();
  return { authorization: `Bearer ${token}`, 'anthropic-version': '2026-10-21' };
}

/**
 * Optional. Without credentials the report is still complete — the narrative is
 * an addition, never the substance. A tool that goes silent when an API is down
 * is not a tool you can rely on, so a failure is logged and the report stands.
 */
async function narrate(applied, held, vulnerable) {
  if (applied.length + held.length === 0) return null;

  const body = {
    model: 'claude-sonnet-5',
    max_tokens: 700,
    messages: [
      {
        role: 'user',
        content:
          'You are reviewing a dependency update for a reviewer who has 30 seconds.\n\n' +
          `Applied and verified green:\n${applied.map(u => `- ${u.name} ${u.current} to ${u.latest} (${u.level}${vulnerable.has(u.name) ? `, fixes a ${vulnerable.get(u.name)} advisory` : ''})`).join('\n') || '- none'}\n\n` +
          `Held back:\n${held.map(u => `- ${u.name} ${u.current} to ${u.latest} (${u.level}${u.failed ? `, breaks ${u.failed}` : ', major'})`).join('\n') || '- none'}\n\n` +
          'Write at most 120 words of plain prose. Say what actually changed in behaviour and what a reviewer should look at. ' +
          'No headings, no bullet lists, no preamble. If nothing here is risky, say that in one sentence rather than padding.'
      }
    ]
  };

  try {
    const auth = await claudeAuth();
    if (!auth) return null;
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...auth },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60_000)
    });
    if (!res.ok) throw new Error(`messages: HTTP ${res.status} ${await res.text()}`);
    const data = await res.json();
    return data?.content?.[0]?.text?.trim() ?? null;
  } catch (err) {
    console.error(`No written summary: ${err.message}`);
    return null;
  }
}

/* --------------------------------------------------------------- narrate -- */

// `--narrate <facts.json>`: only the written summary, from the facts a previous
// run wrote (see `facts` below), printed on stdout. The workflow runs this in a
// job of its own, where no dependency code runs.
const NARRATE = process.argv.indexOf('--narrate');

async function narrateFromFacts() {
  const facts = JSON.parse(readFileSync(process.argv[NARRATE + 1], 'utf8'));
  const summary = await narrate(facts.applied, facts.held, new Map(Object.entries(facts.vulnerable)));
  if (summary) process.stdout.write(`${summary}\n`);
}

/* ------------------------------------------------------------------ main -- */

const notes = [];
const log = m => {
  notes.push(m);
  console.log(m);
};

async function update() {
  if (!existsSync(`${CWD}/package.json`)) {
    writeFileSync(`${CWD}/flowky-bot-report.md`, 'No `package.json` here, so there is nothing to update.\n');
    emit('has_changes', 'false');
    console.log('No package.json — nothing to do.');
    return;
  }

  const all = outdated();
  const vulnerable = advisories();

  if (all.length === 0) {
    writeFileSync(`${CWD}/flowky-bot-report.md`, 'Everything is on its latest version. Nothing to do.\n');
    emit('has_changes', 'false');
    console.log('Nothing outdated.');
    return;
  }

  // Security fixes are taken whatever the version jump: a held-back major with a
  // live advisory is a worse outcome than a breaking change you were told about.
  const candidates = all.filter(u => u.level !== 'major' || ALLOW_MAJOR || vulnerable.has(u.name));
  const deferred = all.filter(u => !candidates.includes(u));

  console.log(`${all.length} outdated, ${candidates.length} candidate(s), ${vulnerable.size} with advisories.`);

  if (DRY_RUN) {
    writeFileSync(`${CWD}/flowky-bot-report.md`, render(candidates, deferred, [], vulnerable, null, true));
    emit('has_changes', 'false');
    return;
  }

  const { keep, culprits, preexisting } = isolate(candidates, log);
  const held = [...culprits, ...deferred];

  if (preexisting) {
    log('Verification fails on the unmodified tree too. Not opening a pull request — fix the build first.');
  }

  // With an API key in this process (a run by hand), the summary is written here.
  // The workflow gives this job no credential: it runs the updated dependencies'
  // code, so it summarises afterwards with `--narrate`, from these facts.
  const summary = process.env.ANTHROPIC_API_KEY ? await narrate(keep, held, vulnerable) : null;
  // What `deps:refresh` rewrote for the updates kept, for the workflow to commit
  // with the manifest and the lockfile.
  writeFileSync(`${CWD}/flowky-bot-files.txt`, refreshed.map(f => `${f}\n`).join(''));
  writeFileSync(`${CWD}/flowky-bot-report.md`, render(keep, deferred, culprits, vulnerable, summary, false, preexisting));

  const pick = ({ name, current, latest, level, failed }) => ({ name, current, latest, level, failed });
  emit(
    'facts',
    summary || keep.length + held.length === 0
      ? ''
      : JSON.stringify({ applied: keep.map(pick), held: held.map(pick), vulnerable: Object.fromEntries(vulnerable) })
  );
  emit('has_changes', String(keep.length > 0 && !preexisting));
  emit('applied_count', String(keep.length));
  emit('held_count', String(held.length));
  emit(
    'title',
    keep.length === 0
      ? 'FlowKy Bot: no dependency updates could be verified'
      : `FlowKy Bot: ${keep.length} verified dependency update${keep.length === 1 ? '' : 's'}` +
          (held.length ? `, ${held.length} held back` : '')
  );
}

await (NARRATE === -1 ? update() : narrateFromFacts());

function emit(name, value) {
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
}

/* ---------------------------------------------------------------- report -- */

function render(applied, deferredMajors, culprits, vuln, summary, dryRun, preexistingFailure) {
  const L = [];

  if (preexistingFailure) {
    L.push('> **The build was already failing before any update was applied.**');
    L.push('> No dependency is responsible and nothing has been changed here.');
    L.push('');
  }

  if (summary) {
    L.push(summary, '');
  }

  if (applied.length) {
    L.push(dryRun ? '## Would update' : '## Updated and verified', '');
    L.push('| Package | From | To | Change | Advisory |');
    L.push('|---|---|---|---|---|');
    for (const u of applied) {
      const sev = vuln.get(u.name);
      L.push(
        `| \`${u.name}\` | ${u.current} | **${u.latest}** | ${u.level} | ${sev ? `**${sev}** — fixed` : '—'} |`
      );
    }
    L.push('');
    if (!dryRun) {
      const steps = gate();
      L.push(
        steps.length === 0
          ? 'Every row above was applied together. This project has no `verify`, `build`, `test`, `lint` or `typecheck` script, so nothing was run against them.'
          : `Every row above was applied together and the project’s own ${steps.map(s => `\`npm run ${s}\``).join(', ')} passed with all of them in place.`
      );
      if (!scripts().verify) {
        L.push('', 'The gate was guessed from conventional script names. A `verify` script that runs what CI runs makes it exact.');
      }
      L.push('');
    }
  } else if (!preexistingFailure) {
    L.push('## Nothing applied', '', 'No update passed verification.', '');
  }

  if (culprits.length) {
    L.push('## Held back — breaks the build', '');
    L.push('| Package | From | To | Fails |');
    L.push('|---|---|---|---|');
    for (const u of culprits) L.push(`| \`${u.name}\` | ${u.current} | ${u.latest} | \`${u.failed}\` |`);
    L.push('');
    L.push('Each was isolated by binary search: removing it makes the suite pass, keeping');
    L.push('it makes the suite fail. These need a human, so they are not in this branch.');
    L.push('');
  }

  if (deferredMajors.length) {
    L.push('## Held back — major versions', '');
    L.push('| Package | From | To |');
    L.push('|---|---|---|');
    for (const u of deferredMajors) L.push(`| \`${u.name}\` | ${u.current} | ${u.latest} |`);
    L.push('');
    L.push('Majors are not applied automatically. A major with a live advisory is the one');
    L.push('exception — that gets taken and flagged, because an unpatched vulnerability is');
    L.push('worse than a breaking change you were warned about.');
    L.push('');
  }

  if (notes.length) {
    L.push('<details><summary>Run log</summary>', '', ...notes.map(n => `- ${n.trim()}`), '', '</details>', '');
  }

  L.push('---');
  L.push('<sub>Opened by <a href="https://github.com/flowKy-ai/flowky/blob/main/.github/scripts/flowky-bot.mjs">FlowKy Bot</a>. Zero dependencies, MIT, no telemetry.</sub>');
  return L.join('\n') + '\n';
}
