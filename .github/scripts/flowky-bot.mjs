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
import { readFileSync, writeFileSync, existsSync, appendFileSync } from 'node:fs';
import { relative, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const CWD = process.cwd();
const DRY_RUN = process.argv.includes('--dry-run');

/** Majors are held back by default: they are the ones that need a human. */
const ALLOW_MAJOR = process.env.FLOWKY_ALLOW_MAJOR === 'true';

/* ------------------------------------------------------------------ shell -- */

/**
 * On Windows `npm` and `pnpm` are `.cmd` shims, and since the fix for
 * CVE-2024-27980 Node refuses to spawn one without a shell. So Windows gets
 * `shell: true` — which concatenates rather than passes arguments. No
 * registry-supplied value is ever an argument: versions go into the manifests,
 * never onto a command line.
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
    // A non-zero exit is expected from `outdated` and `audit`, which exit
    // non-zero when they have something to report, and is handled by the caller. A failure to *start* the process is not: it would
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
 * A registry version is written into the manifests as is. Anything but a plain
 * version — a range, a URL, a `file:` or `npm:` spec — is not one, and would
 * install something other than the release the report names.
 */
const SAFE_VERSION = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]*)?$/;

function assertSafeVersion(name, version) {
  if (!SAFE_VERSION.test(version)) throw new Error(`refusing to install suspicious version: ${name}@${version}`);
  return version;
}

/* -------------------------------------------------------- package manager -- */

/**
 * The project's package manager, read from its lockfile: 'npm', 'pnpm', or null
 * for one this does not drive (Yarn, Bun). Running npm in a pnpm workspace
 * installs a different tree from the one the project ships, and sees only the
 * root manifest: every verdict drawn from that is about some other project.
 */
const PM = existsSync(`${CWD}/pnpm-lock.yaml`)
  ? 'pnpm'
  : ['yarn.lock', 'bun.lock', 'bun.lockb'].some(f => existsSync(`${CWD}/${f}`))
    ? null
    : 'npm';
const LOCKFILE = PM === 'pnpm' ? 'pnpm-lock.yaml' : 'package-lock.json';

/** Installs exactly what the lockfile says, or fails. */
function installLocked() {
  if (PM === 'pnpm') return run('pnpm', ['install', '--frozen-lockfile']);
  return run('npm', existsSync(`${CWD}/${LOCKFILE}`) ? ['ci', '--no-audit', '--no-fund'] : ['install', '--no-audit', '--no-fund']);
}

/**
 * Every manifest the update rewrites, relative to the project with `/`: the root
 * one, and with pnpm each workspace project's.
 */
let manifestList;
function manifests() {
  if (!manifestList) {
    manifestList =
      PM === 'pnpm'
        ? json(run('pnpm', ['ls', '--recursive', '--depth', '-1', '--json']), []).map(p =>
            relative(CWD, join(p.path, 'package.json')).replaceAll('\\', '/')
          )
        : ['package.json'];
    if (!manifestList.includes('package.json')) manifestList.unshift('package.json');
  }
  return manifestList;
}

/** The manifests and the lockfile: what every update changes. */
function managed() {
  return [...manifests(), LOCKFILE];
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

/**
 * 'major' | 'minor' | 'patch' | null — null when unparseable or not an upgrade.
 * 'major' means breaking: under 1.0.0 the leftmost non-zero part is the breaking
 * one (semver item 4, and how a `^` range reads it), so 0.30 → 0.31 is one.
 */
function bump(from, to) {
  const a = parts(from);
  const b = parts(to);
  if (!a || !b) return null;
  if (b[0] !== a[0]) return b[0] > a[0] ? 'major' : null;
  if (b[1] !== a[1]) return b[1] > a[1] ? (a[0] === 0 ? 'major' : 'minor') : null;
  if (b[2] !== a[2]) return b[2] > a[2] ? (a[0] === 0 && a[1] === 0 ? 'major' : 'patch') : null;
  return null;
}

/* --------------------------------------------------------------- discover -- */

/**
 * The direct dependencies with a newer release. With pnpm, across every
 * workspace project: one entry per package, whichever projects declare it.
 */
function outdated() {
  const raw = json(
    run(PM, PM === 'pnpm' ? ['outdated', '--recursive', '--format', 'json'] : ['outdated', '--json', '--long'], {
      allowFail: true
    }),
    {}
  );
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
      type: entry.type ?? entry.dependencyType ?? 'dependencies'
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The oldest Node release line the project supports: the lowest major its root
 * manifest's `engines.node` admits, else the line the bot runs on (the
 * project's .nvmrc or .node-version). An extension whose host runs Node 18
 * declares `>=18`, though it is developed on a later Node.
 */
export function nodeLine(engines, running = process.versions.node) {
  return nodeFloor(engines) ?? Number(String(running).split('.')[0]);
}

/** The lowest Node major an `engines.node` range admits, or null when it names none. */
export function nodeFloor(engines) {
  const floors = String(engines ?? '')
    .split('||')
    .map(range => /^\s*(?:>=|\^|~|=)?\s*v?(\d+)(?:\.(?:\d+|x|\*))*\s*(?:$|<|\s)/.exec(range)?.[1])
    .filter(Boolean)
    .map(Number);
  return floors.length ? Math.min(...floors) : null;
}
const NODE_LINE = nodeLine(
  json(existsSync(`${CWD}/package.json`) ? readFileSync(`${CWD}/package.json`, 'utf8') : '', {})?.engines?.node
);

/** The newest published `@types/node` of a release line, or null. */
function nodeTypesOf(line) {
  const raw = json(run('npm', ['view', `@types/node@${line}`, 'version', '--json'], { allowFail: true }), null);
  const versions = (Array.isArray(raw) ? raw : [raw]).filter(v => SAFE_VERSION.test(String(v)) && !String(v).includes('-'));
  return versions.reduce((top, v) => (top && !lower(top, v) ? top : v), null);
}

/**
 * `@types/node` follows Node's release lines: its major is the runtime's. A later
 * major types APIs the oldest Node the project supports does not have, so the
 * update stays on that line — and is dropped when that line has nothing newer.
 */
export function alignNodeTypes(list, line = NODE_LINE, newestOf = nodeTypesOf) {
  return list.flatMap(u => {
    if (u.name !== '@types/node' || parts(u.latest)?.[0] <= line) return [u];
    const target = newestOf(line);
    const level = target && bump(u.current, target);
    return level ? [{ ...u, latest: target, wanted: target, level }] : [];
  });
}

/**
 * Every stable release of a package with the `engines.node` it declares, oldest
 * first. `@x` matches every release but prereleases, with no character a
 * shell reads (Windows runs npm through one). `@*` answers the latest alone.
 */
function releasesOf(name) {
  if (!SAFE_NAME.test(name)) return [];
  const raw = json(run('npm', ['view', `${name}@x`, 'version', 'engines', '--json'], { allowFail: true }), []);
  // One match comes back as an object, or as the bare version when it declares no engines.
  return (Array.isArray(raw) ? raw : [raw])
    .map(r => (typeof r === 'string' ? { version: r } : r))
    .filter(r => SAFE_VERSION.test(String(r?.version)) && !String(r.version).includes('-'))
    .map(r => ({ version: r.version, node: r.engines?.node }))
    .sort((a, b) => (lower(a.version, b.version) ? -1 : lower(b.version, a.version) ? 1 : 0));
}

/**
 * An update whose release no longer runs on the oldest Node the project supports
 * (its `engines.node` starts above that line) goes only as far as the newest
 * release that still does, and is dropped when none above the current one does:
 * marked 16 asks for Node 20, and a VS Code extension whose host runs Node 18
 * cannot load it, whatever Node its tests run on.
 */
export function capToEngines(list, line = NODE_LINE, releases = releasesOf, note = log) {
  return list.flatMap(u => {
    if (u.indirect) return [u];
    const runs = r => (nodeFloor(r.node) ?? line) <= line;
    const all = releases(u.name);
    const latest = all.find(r => r.version === u.latest);
    if (!latest || runs(latest)) return [u];
    const target = all.filter(r => runs(r) && lower(u.current, r.version) && lower(r.version, u.latest)).at(-1);
    const level = target && bump(u.current, target.version);
    if (!level) {
      note(`  held back \`${u.name}\` — ${u.latest} needs Node ${nodeFloor(latest.node)}, the project supports ${line}`);
      return [];
    }
    return [{ ...u, latest: target.version, wanted: target.version, level }];
  });
}

const SEVERITY = ['low', 'moderate', 'high', 'critical'];

/**
 * Packages with a known advisory: name → { severity (the highest), current
 * (the vulnerable versions installed, or npm's vulnerable range), patched }.
 * npm reports `vulnerabilities` keyed by package; pnpm reports `advisories`,
 * several of which can name the same package.
 */
function audit() {
  const raw = json(run(PM, ['audit', '--json'], { allowFail: true }), {});
  const found = new Map();
  const add = (name, severity, current, patched) => {
    if (!name) return;
    const a = found.get(name) ?? { severity: '', current: new Set(), patched: new Set() };
    if (SEVERITY.indexOf(severity) > SEVERITY.indexOf(a.severity)) a.severity = severity;
    for (const v of current) if (v) a.current.add(v);
    if (patched) a.patched.add(patched);
    found.set(name, a);
  };

  for (const [name, v] of Object.entries(raw.vulnerabilities ?? {})) add(name, v?.severity, [v?.range], null);
  for (const v of Object.values(raw.advisories ?? {})) {
    add(v?.module_name, v?.severity, (v?.findings ?? []).map(f => f?.version), v?.patched_versions);
  }
  return new Map(
    [...found].map(([name, a]) => [
      name,
      { severity: a.severity, current: [...a.current].join(', ') || '?', patched: [...a.patched].join(' and ') || 'a patched release' }
    ])
  );
}

/** A package name as the registry allows it: nothing a shell would read. */
const SAFE_NAME = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;

/** Every package a manifest of the project declares, in any dependency section. */
function declared() {
  const names = new Set();
  for (const file of manifests()) {
    const m = json(readFileSync(`${CWD}/${file}`, 'utf8'), {});
    for (const s of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
      for (const name of Object.keys(m[s] ?? {})) names.add(name);
    }
  }
  return names;
}

/**
 * The vulnerable packages no manifest declares — reached through another
 * dependency, so no manifest rewrite updates them. Each becomes a candidate of
 * its own: re-resolved to the newest release its dependents' ranges allow, and
 * verified like any update.
 */
export function indirectCandidates(audited, direct = declared()) {
  return [...audited]
    .filter(([name]) => !direct.has(name))
    .filter(([name]) => SAFE_NAME.test(name) || (log(`  skipped advisory on \`${JSON.stringify(name)}\`: not a package name`), false))
    .map(([name, a]) => ({ name, current: a.current, latest: a.patched, level: 'indirect', indirect: true }));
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
      run(PM, ['run', step]);
      if (before) {
        // Only what the refresh itself rewrote: the install may have touched
        // other tracked files, which are not the refresh's to commit.
        const after = changedFiles();
        refreshed = [...after.keys()].filter(f => !managed().includes(f) && before.get(f) !== after.get(f));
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

/** Restores the manifests, the lockfile and whatever the last refresh rewrote. */
function reset() {
  // Tracked paths only: one missing path would make git restore none of them.
  const tracked = run('git', ['ls-files', '--', ...managed(), ...refreshed]).split('\n').filter(Boolean);
  if (tracked.length) run('git', ['checkout', '--', ...tracked]);
  refreshed = [];
}

/**
 * The direct members of the JSON object whose `{` is at `text[open]`, with the
 * offsets of each value: `{ key, kind, start, end }`, `kind` being 'string' or
 * 'object' (anything else is 'other'), `start`/`end` spanning the value as
 * written, quotes and braces included. A scanner rather than a regular
 * expression, so a nested object or a `}` inside a string cannot cut a section
 * short.
 */
function members(text, open) {
  const out = [];
  let depth = 0;
  let key = null;
  let afterColon = false;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      if (depth === 1) {
        if (afterColon) {
          out.push({ key, kind: 'string', start: i, end: j + 1 });
          afterColon = false;
        } else key = JSON.parse(text.slice(i, j + 1));
      }
      i = j;
    } else if (c === '{' || c === '[') {
      if (depth === 1 && afterColon) {
        out.push({ key, kind: c === '{' ? 'object' : 'other', start: i, end: -1 });
        afterColon = false;
      }
      depth++;
    } else if (c === '}' || c === ']') {
      depth--;
      if (depth === 1) {
        const last = out.at(-1);
        if (last && last.end === -1) last.end = i + 1;
      }
      if (depth === 0) return out;
    } else if (c === ':' && depth === 1) afterColon = true;
    else if (depth === 1 && afterColon && /[^\s,]/.test(c)) {
      // A number, a boolean or null: skip its token.
      let j = i;
      while (j < text.length && /[^\s,}\]]/.test(text[j])) j++;
      out.push({ key, kind: 'other', start: i, end: j });
      afterColon = false;
      i = j - 1;
    }
  }
  throw new Error('Unterminated JSON object');
}

/** The string members of the object at `path` in `text` (a whole JSON document), or []. */
function section(text, path) {
  let open = text.indexOf('{');
  for (const key of path) {
    const member = members(text, open).find(m => m.key === key && m.kind === 'object');
    if (!member) return [];
    open = member.start;
  }
  return members(text, open).filter(m => m.kind === 'string');
}

/** a < b, comparing x.y.z with missing parts as 0. */
function lower(a, b) {
  const x = String(a).split('.').map(Number);
  const y = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) < (y[i] || 0);
  }
  return false;
}

/** A dependency declared with a plain version: an exact pin, or a `~`/`^` range. */
const PLAIN = /^([~^]?)\d+\.\d+\.\d+$/;

/**
 * An override value the update can raise: a plain version, or a floor (`>=x.y.z`,
 * optionally capped by `<bound`). A floor stays a floor; it is raised so the
 * lockfile resolves the new release instead of keeping the old one, which still
 * satisfies it. A cap the new release does not satisfy is not crossed.
 */
const OVERRIDE = /^([~^]|>=)?\d+\.\d+\.\d+(\s+<\s*(\d+(?:\.\d+){0,2}))?$/;

/** Where the package manager reads the project's overrides, in the root manifest. */
const OVERRIDES = PM === 'pnpm' ? ['pnpm', 'overrides'] : ['overrides'];

/**
 * Rewrites, in one manifest's text, each package of `set` to its latest
 * release:
 * - in every dependency section that declares it with a plain version: an exact
 *   pin stays exact, a `~` or `^` range keeps its prefix;
 * - with `overrides` (the path of the root manifest's overrides object), where
 *   the key is the bare package name and the value matches OVERRIDE — otherwise
 *   the override keeps resolving the old release whatever the dependency asks for.
 * Anything else (`workspace:`, `latest`, a compound range, an override scoped to
 * a parent or a version selector) is left as written. Edits the text rather than
 * re-serialising the JSON, so nothing else in the file moves.
 */
export function rewrite(text, set, { overrides } = {}) {
  const edits = [];
  const sections = [['dependencies'], ['devDependencies'], ['optionalDependencies']];
  for (const path of [...sections, ...(overrides ? [overrides] : [])]) {
    const pattern = path === overrides ? OVERRIDE : PLAIN;
    for (const m of section(text, path)) {
      const u = set.find(c => c.name === m.key);
      if (!u) continue;
      const value = JSON.parse(text.slice(m.start, m.end));
      const match = pattern.exec(value);
      if (!match) continue;
      const latest = assertSafeVersion(u.name, u.latest);
      if (match[3] && !lower(latest, match[3])) continue;
      edits.push({ ...m, value: `"${match[1] ?? ''}${latest}${match[2] ?? ''}"` });
    }
  }
  // Right to left, so each edit leaves the offsets of the ones before it valid.
  let out = text;
  for (const e of edits.sort((a, b) => b.start - a.start)) {
    out = out.slice(0, e.start) + e.value + out.slice(e.end);
  }
  return out;
}

/**
 * Puts the tree in the state "these updates applied, nothing else": the
 * manifests are rewritten (keeping each range's style; `npm install pkg@x`
 * would turn an exact pin into a `^` range), then the lockfile is resolved
 * against them.
 *
 * Returns `{ ok: false, failed, output }` when the package manager refuses the
 * set — a peer range a major release leaves, say. That is the set failing, the
 * same as a gate step failing, so the search can isolate the update behind it.
 * Restoring the locked tree (an empty set) has no such answer: it throws.
 */
function install(set) {
  reset();
  if (set.length === 0) {
    installLocked();
    return { ok: true };
  }
  for (const file of manifests()) {
    const text = readFileSync(`${CWD}/${file}`, 'utf8');
    const next = rewrite(
      text,
      set.filter(u => !u.indirect),
      file === 'package.json' ? { overrides: OVERRIDES } : {}
    );
    if (next !== text) writeFileSync(`${CWD}/${file}`, next);
  }
  try {
    run(PM, PM === 'pnpm' ? ['install', '--no-frozen-lockfile'] : ['install', '--no-audit', '--no-fund']);

    // Indirect dependencies: re-resolved where they sit, within their dependents'
    // ranges. Registry metadata is fetched fresh: a project's `prefer-offline`
    // would otherwise answer from a cache older than the fix.
    const indirect = set.filter(u => u.indirect).map(u => u.name);
    if (indirect.length) {
      run(
        PM,
        PM === 'pnpm'
          ? ['update', '--recursive', '--depth', 'Infinity', '--prefer-offline=false', ...indirect]
          : ['update', '--prefer-online', '--no-audit', '--no-fund', ...indirect]
      );
    }
  } catch (err) {
    // `run` throws without an exit status when the process could not start:
    // that is the runner, not the set.
    if (err.status === undefined || err.status === null) throw err;
    return { ok: false, failed: `${PM} install`, output: `${err.stdout ?? ''}${err.stderr ?? ''}`.slice(-4000) };
  }
  return { ok: true };
}

/**
 * The updates of `set` the lockfile does not resolve once the manifests ask for
 * them: an override the rewrite cannot raise pins the package, or no manifest
 * declares it with a version the rewrite could change. Measured, not assumed — the report must not
 * call an update applied when the tree still holds the old release.
 */
function unresolved(set) {
  const now = new Map(outdated().map(u => [u.name, u.current]));
  // An indirect one is resolved when its advisory is gone.
  const still = set.some(u => u.indirect) ? audit() : new Map();
  return set.flatMap(u => {
    if (u.indirect) return still.has(u.name) ? [{ ...u, resolved: still.get(u.name).current }] : [];
    return now.has(u.name) && now.get(u.name) !== u.latest ? [{ ...u, resolved: now.get(u.name) }] : [];
  });
}

/** The working tree `isolate` installs into and verifies. */
const TREE = { install, verify, unresolved };

/**
 * Delta debugging. Isolates one culprit per pass with a binary search over
 * prefixes, drops it, and retries the remainder — so several independent
 * breakages still resolve.
 *
 * Cost is O(k log n) verifications for k culprits, rather than the O(n) of
 * testing every update on its own.
 *
 * A set is green when it installs and then verifies. `ops` is the tree it works
 * on, replaced in tests.
 */
export function isolate(candidates, log, { install, verify, unresolved } = TREE) {
  const attempt = set => {
    const installed = install(set);
    return installed.ok ? verify() : installed;
  };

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

  // Updates the lockfile does not take are not updates: drop them before the
  // search, which would otherwise test and report them as applied.
  const installed = install(keep);
  // A set that does not install has no resolution to measure: the search finds
  // the update behind it.
  const pinned = installed.ok ? unresolved(keep) : [];
  for (const u of pinned) log(`  held back \`${u.name}\` — still resolves ${u.resolved} once ${u.latest} is asked for`);
  keep = keep.filter(u => !pinned.some(p => p.name === u.name));
  if (keep.length === 0) {
    install([]);
    return { keep, culprits, pinned };
  }

  for (let pass = 0; pass < candidates.length; pass++) {
    const result = pass > 0 || pinned.length ? attempt(keep) : installed.ok ? verify() : installed;
    if (result.ok) return { keep, culprits, pinned, result };

    log(`  verification failed on \`${result.failed}\` with ${keep.length} update(s) — isolating`);

    // The shortest failing prefix of `keep`: none of it is green (the
    // baseline), all of it is red. Its last update turns a green tree red, so it
    // breaks something whatever else fails — sound with several culprits, where
    // "drop half and see" blames an innocent update once both halves hold one.
    let green = 0;
    let red = keep.length;
    let failure = result;
    while (red - green > 1) {
      const mid = Math.floor((green + red) / 2);
      const tried = attempt(keep.slice(0, mid));
      if (tried.ok) green = mid;
      else [red, failure] = [mid, tried];
    }
    const culprit = keep[red - 1];

    culprits.push({ ...culprit, failed: failure.failed });
    keep = keep.filter(u => u !== culprit);
    log(`  held back \`${culprit.name}\` — breaks \`${failure.failed}\``);

    if (keep.length === 0) {
      install([]);
      return { keep, culprits, pinned, result };
    }
  }
  return { keep, culprits, pinned };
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
          `Held back:\n${held.map(u => `- ${u.name} ${u.current} to ${u.latest} (${u.level}${u.failed ? `, breaks ${u.failed}` : u.resolved ? `, the lockfile still resolves ${u.resolved}` : ', breaking'})`).join('\n') || '- none'}\n\n` +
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

/**
 * `--install`: installs the current tree as the lockfile has it, with the
 * project's package manager — the workflow's step before `update`. pnpm comes
 * from Corepack, at the version the project's `packageManager` field names.
 */
function installCurrent() {
  if (!existsSync(`${CWD}/package.json`)) return console.log('No package.json here — nothing to install.');
  if (!PM) return console.log('Yarn or Bun lockfile — not installed; the report says why.');
  if (PM === 'pnpm') run('corepack', ['enable']);
  console.log(installLocked());
}

async function update() {
  if (!existsSync(`${CWD}/package.json`)) {
    writeFileSync(`${CWD}/flowky-bot-report.md`, 'No `package.json` here, so there is nothing to update.\n');
    emit('has_changes', 'false');
    console.log('No package.json — nothing to do.');
    return;
  }
  if (!PM) {
    writeFileSync(
      `${CWD}/flowky-bot-report.md`,
      'This project is locked with Yarn or Bun. FlowKy Bot drives npm and pnpm only, so nothing was updated.\n'
    );
    emit('has_changes', 'false');
    console.log('Yarn or Bun lockfile — not supported.');
    return;
  }

  const all = capToEngines(alignNodeTypes(outdated()));
  const audited = audit();
  const vulnerable = new Map([...audited].map(([name, a]) => [name, a.severity]));
  const indirect = indirectCandidates(audited);

  if (all.length === 0 && indirect.length === 0) {
    writeFileSync(`${CWD}/flowky-bot-report.md`, 'Everything is on its latest version. Nothing to do.\n');
    emit('has_changes', 'false');
    console.log('Nothing outdated.');
    return;
  }

  // Security fixes are taken whatever the version jump: a held-back major with a
  // live advisory is a worse outcome than a breaking change you were told about.
  const direct = all.filter(u => u.level !== 'major' || ALLOW_MAJOR || vulnerable.has(u.name));
  const deferred = all.filter(u => !direct.includes(u));
  const candidates = [...direct, ...indirect];

  console.log(
    `${all.length} outdated, ${candidates.length} candidate(s) (${indirect.length} indirect), ${vulnerable.size} with advisories.`
  );

  if (DRY_RUN) {
    writeFileSync(`${CWD}/flowky-bot-report.md`, render(candidates, deferred, [], vulnerable, null, true));
    emit('has_changes', 'false');
    return;
  }

  const { keep, culprits, pinned = [], preexisting, result } = candidates.length
    ? isolate(candidates, log)
    : { keep: [], culprits: [] };
  const held = [...culprits, ...pinned, ...deferred];

  if (preexisting) {
    log('Verification fails on the unmodified tree too. Not opening a pull request — fix the build first.');
    console.log(`Output of \`${PM} run ${result.failed}\`:\n${result.output}`);
  }

  // With an API key in this process (a run by hand), the summary is written here.
  // The workflow gives this job no credential: it runs the updated dependencies'
  // code, so it summarises afterwards with `--narrate`, from these facts.
  const summary = process.env.ANTHROPIC_API_KEY ? await narrate(keep, held, vulnerable) : null;
  // What the workflow commits: the manifests, the lockfile and what
  // `deps:refresh` rewrote for the updates kept.
  const files = [...managed().filter(f => existsSync(`${CWD}/${f}`)), ...refreshed];
  writeFileSync(`${CWD}/flowky-bot-files.txt`, files.map(f => `${f}\n`).join(''));
  writeFileSync(
    `${CWD}/flowky-bot-report.md`,
    render(keep, deferred, culprits, vulnerable, summary, false, {
      preexisting,
      pinned,
      tried: candidates.length,
      failure: preexisting ? result : null
    })
  );

  const pick = ({ name, current, latest, level, failed, resolved }) => ({ name, current, latest, level, failed, resolved });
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

// Run as a script; imported (by its tests), only the exports.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await (process.argv.includes('--install') ? installCurrent() : NARRATE === -1 ? update() : narrateFromFacts());
}

function emit(name, value) {
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
}

/* ---------------------------------------------------------------- report -- */

function render(
  applied,
  deferredMajors,
  culprits,
  vuln,
  summary,
  dryRun,
  { preexisting = false, pinned = [], tried = 0, failure = null } = {}
) {
  const L = [];

  if (preexisting) {
    L.push('> **The build was already failing before any update was applied.**');
    L.push('> No dependency is responsible and nothing has been changed here.');
    L.push('');
    if (failure?.output) {
      // A fence longer than any run of tildes in the output, so the output cannot close it.
      const fence = '~'.repeat(Math.max(3, ...(failure.output.match(/~+/g) ?? []).map(s => s.length + 1)));
      L.push(
        `<details><summary>Output of <code>${PM} run ${failure.failed}</code>, last 4,000 characters</summary>`,
        '',
        fence,
        failure.output.trim(),
        fence,
        '',
        '</details>',
        ''
      );
    }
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
          : `Every row above was applied together and the project’s own ${steps.map(s => `\`${PM} run ${s}\``).join(', ')} passed with all of them in place.`
      );
      if (!scripts().verify) {
        L.push('', 'The gate was guessed from conventional script names. A `verify` script that runs what CI runs makes it exact.');
      }
      L.push('');
    }
  } else if (!preexisting) {
    L.push('## Nothing applied', '', tried ? 'No update passed verification.' : 'No update to try: every one is breaking.', '');
  }

  const stillVulnerable = pinned.filter(u => u.indirect);
  if (stillVulnerable.length) {
    L.push('## Still vulnerable — indirect dependencies', '');
    L.push('| Package | Installed | Patched in | Advisory |');
    L.push('|---|---|---|---|');
    for (const u of stillVulnerable) L.push(`| \`${u.name}\` | ${u.resolved} | ${u.latest} | **${vuln.get(u.name) ?? '?'}** |`);
    L.push('');
    L.push('Re-resolved within the ranges their dependents allow, these still install a vulnerable');
    L.push('release: no patched one is in range, or the package is installed as a peer. An override');
    L.push('to the patched release takes them.');
    L.push('');
  }

  const held = pinned.filter(u => !u.indirect);
  if (held.length) {
    L.push('## Held back — the lockfile keeps the old version', '');
    L.push('| Package | From | To | Still resolves |');
    L.push('|---|---|---|---|');
    for (const u of held) L.push(`| \`${u.name}\` | ${u.current} | ${u.latest} | ${u.resolved} |`);
    L.push('');
    L.push('Asked for in the manifests, these still resolve to the old version: a manifest declares');
    L.push('them with a range the bot does not rewrite (`latest`, a prerelease, a compound range),');
    L.push('or an override scoped to a parent or a version selector, or capped below the new release,');
    L.push('pins them. Change that to take them.');
    L.push('');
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
    L.push('## Held back — breaking versions', '');
    L.push('| Package | From | To |');
    L.push('|---|---|---|');
    for (const u of deferredMajors) L.push(`| \`${u.name}\` | ${u.current} | ${u.latest} |`);
    L.push('');
    L.push('Majors, and under 1.0 minors, are not applied automatically. One with a live advisory is the');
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
