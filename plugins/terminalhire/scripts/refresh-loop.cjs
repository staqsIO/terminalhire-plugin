#!/usr/bin/env node
/**
 * refresh-loop.cjs — terminalhire monitor: keeps the job match cache fresh.
 *
 * Cross-platform port of refresh-loop.sh. The .sh launched via `bash …`, which
 * stock Windows PowerShell has no `bash` for, so the SessionStart monitor spawn
 * silently failed on Windows → the spinner cache was never backfilled → an empty
 * spinner forever. This is plain Node (invoked as `node refresh-loop.cjs <root>`),
 * so it runs identically on macOS, Linux, and Windows.
 *
 * Behavior:
 *   • Runs the plugin-bundled engine's `refresh` once immediately, then sleeps
 *     120s (TERMINALHIRE_REFRESH_INTERVAL override, in seconds) and repeats.
 *   • Fail-closed: any error in a refresh tick is silently ignored; the loop
 *     continues.
 *   • Invokes the engine by ABSOLUTE path (never the bare `terminalhire` on
 *     PATH) so the monitor always runs the engine shipped with THIS plugin
 *     version — immune to a stale npm-global install shadowing it. Plugin root
 *     comes from argv[2] (passed by the monitor command) and falls back to this
 *     script's own location so it works even if CLAUDE_PLUGIN_ROOT is unset.
 *
 * Singleton guard (the pgrep reaper, ported without pgrep — not on Windows):
 *   Claude Code spawns a monitor per session but they never exited on session
 *   end, so old-version monitors piled up (one per plugin version ever installed)
 *   and RACED on the single shared ~/.terminalhire/index-cache.json — an ancient
 *   bundled engine clobbering fields (e.g. unreadChat) the current one wrote, so
 *   the statusline badge went stale at random (13 zombie monitors were once live).
 *   Cross-platform fix: a PID lockfile under the terminalhire dir. On startup we
 *   read it and check the recorded PID's liveness with `process.kill(pid, 0)`:
 *     • a LIVE owner → another monitor is already running → we exit(0) (skip), so
 *       only ONE monitor is ever looping;
 *     • a STALE owner (dead PID) or no lockfile → we take over (reap the zombie's
 *       claim) by writing our own PID and running the loop.
 *   On clean exit (SIGTERM/SIGINT) we release the lock (unlink if it's ours), so
 *   the next session's monitor can acquire it — newest wins across restarts.
 */

'use strict';

const { spawnSync } = require('node:child_process');
const { readFileSync, writeFileSync, unlinkSync, existsSync } = require('node:fs');
const { join, dirname, basename, normalize } = require('node:path');
const { homedir } = require('node:os');
// The state dir holds key material, so it must be created at 0700 — a bare
// mkdirSync here would create it at the 0755 umask default. This monitor is a
// plausible FIRST creator on a fresh machine (it runs on a loop, before any CLI
// command), and whichever module creates the dir first wins its mode for the
// directory's lifetime (TERM-39).
const { ensureStateDir } = require('./state-dir.cjs');

const PLUGIN_ROOT = process.argv[2] || join(dirname(__filename), '..');
const REFRESH_BIN = join(PLUGIN_ROOT, 'dist', 'bin', 'jpi-refresh.js');
const DISPATCH = join(PLUGIN_ROOT, 'dist', 'bin', 'jpi-dispatch.js');

// Seconds between ticks.
//
// 600 → 120 (TERM-281) -> 60 (TERM-279). The old value was set when every tick downloaded the whole
// ~378KB index, so polling five times as often would have cost five times the
// bandwidth to learn nothing had changed. The engine now sends `If-None-Match`, and an
// unchanged tick is a 304 with no body — so the interval is no longer paying for the
// payload, and the founder→developer handoff stops waiting up to ten minutes on this
// sleep alone.
//
// The floor is not here. `/api/index` is edge-cached for 300s, so that window bounds
// pickup no matter how often this loop runs; going below ~120 buys little until the
// beacon work in TERM-279 lands.
const SLEEP_SECONDS = Number(process.env.TERMINALHIRE_REFRESH_INTERVAL) || 60;

// The dev store's directory NAME, a second copy of `DEV_STATE_DIR_NAME` in
// apps/cli/src/api-base.ts. It has to be a copy: this is CommonJS and cannot
// require the bundled ESM engine it spawns. `refresh-loop.test.js` reads that
// file and asserts the two agree, the same way it does for API_BASE_ENV_KEYS.
const DEV_STATE_DIR_NAME = '.terminalhire-dev';

/**
 * True when `dir` names the dev store. Mirrors `isDevStateDir` in api-base.ts,
 * including WHY it is basename-and-normalize rather than `endsWith`: a trailing
 * separator names the same directory, and a production store called
 * `prod.terminalhire-dev` is not the dev store.
 */
function isDevStateDir(dir) {
  if (!dir) return false;
  return basename(normalize(dir)) === DEV_STATE_DIR_NAME;
}

/**
 * Drop an inherited DEV store from this process's own environment, once, before
 * anything derives a path from it.
 *
 * This loop is a machine-global daemon driving a machine-global surface, and it
 * inherits the environment of whichever session spawned it.
 *
 * Dropping the API-base keys from the tick env does NOT undo an inherited store, and
 * that is the whole reason this function exists (TERM-1187). `pinStateDirToApiBase`
 * (apps/cli/src/state-dir-pin.ts) sets `TERMINALHIRE_DIR` only when it is UNSET, so an
 * inherited value survives it by design: the child keeps the dev store and
 * `spinner-io.js` then refuses every settings write, freezing the shimmer at a stale
 * price rather than correcting it.
 *
 * SAY WHAT IS MEASURED AND WHAT IS NOT, because an earlier draft of this comment
 * overstated it and a reviewer was right to refuse the claim. Measured on the machine
 * that reported the bug: `ps eww` showed this loop carrying `TERMINALHIRE_API_URL` for
 * fifteen hours and NO `TERMINALHIRE_DIR` — so the API-key strip alone would have been
 * enough there, and it is false to say the first fix was inert on that machine.
 * Nobody has traced a path by which the monitor, which Claude Code spawns from
 * `monitors.json` as a sibling process rather than as a dispatch child, comes to have
 * the variable set at all. What makes this strip worth keeping is narrower and does not
 * need that trace: an exported `TERMINALHIRE_DIR` is a state a developer can reach on
 * purpose, and under it the guard downstream turns a stale shimmer into a permanently
 * frozen one. Cheap to strip, and the failure it prevents is silent.
 *
 * Done here rather than in `tickEnv` because THREE things derive from this variable
 * and all three must be production's: the tick env, the store the loop reads, and
 * `LOCK_FILE` below — a dev-scoped lock does not even contend with the production
 * monitor, so two would run at once.
 *
 * A non-dev override is left alone. That is an operator who moved their store on
 * purpose, and re-deciding it here would relocate a store somebody placed
 * deliberately. Only the one directory we can positively identify as dev is dropped.
 */
function shedInheritedDevStateDir(env = process.env) {
  if (!isDevStateDir(env.TERMINALHIRE_DIR)) return false;
  delete env.TERMINALHIRE_DIR;
  return true;
}

shedInheritedDevStateDir();

// TERMINALHIRE_DIR override mirrors the CLI (spinner.js / jpi-refresh.js) so the
// lock lives alongside the shared cache — and so tests can isolate it.
const TH_DIR = process.env.TERMINALHIRE_DIR || join(homedir(), '.terminalhire');

// The API-base overrides this loop refuses to pass to its children (see tickEnv).
// Kept in step with `ENV_KEYS` in apps/cli/src/api-base.ts by refresh-loop.test.js.
const API_BASE_ENV_KEYS = ['TERMINALHIRE_API_URL', 'JPI_API_URL'];
const LOCK_FILE = join(TH_DIR, 'refresh-loop.pid');

// One-shot hook for tests / manual single ticks. Unset in production ⇒ the loop
// runs forever exactly like the .sh; when set we run ONE tick and exit(0).
const RUN_ONCE = !!process.env.TERMINALHIRE_REFRESH_ONCE;

// The lock is an OWNER-IDENTITY marker, not a bare PID. A bare PID alone can't
// tell a still-running monitor from an unrelated process that recycled the dead
// monitor's PID → the "zero monitors" hole (every new monitor sees the reused PID
// as live and skips forever). The tag makes a lock we DIDN'T write (legacy bare-int,
// corrupt, or foreign) unrecognizable ⇒ reclaimable, so only OUR own live marker
// blocks a new monitor.
const OWNER_TAG = 'terminalhire-refresh';

/** True if `pid` is a live process. EPERM ⇒ it exists but is owned by another user. */
function isAlive(pid) {
  if (!pid || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

/** Parse the lock file into a valid owner marker, or null (missing/corrupt/legacy/foreign). */
function readOwner() {
  try {
    const marker = JSON.parse(readFileSync(LOCK_FILE, 'utf8'));
    if (marker && marker.tag === OWNER_TAG && Number.isInteger(marker.pid)) return marker;
  } catch {
    /* missing, corrupt JSON, or a legacy bare-int lock → not a recognizable owner */
  }
  return null;
}

/**
 * HEARTBEAT (closes the 2026-07-01 accepted PID-reuse residual): the owner
 * rewrites its marker with a fresh `lastBeat` every tick, so a marker whose
 * beat is older than 3 loop intervals is stale EVEN IF its PID reads alive —
 * that's exactly the kill -9 + PID-wraparound case (an unrelated live process
 * recycled the dead monitor's pid) that used to hold "zero monitors" forever.
 * 3× the interval tolerates one slow tick (beat cadence = interval + tick
 * duration under the non-overlapping recursive setTimeout) without expiring a
 * legitimately long-lived monitor the way a plain startedAt TTL would.
 *
 * THE FLOOR IS LOAD-BEARING, and it is why this is not a bare multiple. A pure
 * 3× ties the staleness threshold to a number chosen for something else — how
 * often to poll. When the interval dropped 600s → 120s (TERM-281) that silently
 * moved "a tick is taking too long" from 1200s to 240s, and a tick is an
 * unbounded spawnSync: index fetch, directory fetch, a credentialled approved-
 * claims sync, and a background claim push that talks git over the network. A
 * tick that merely runs long would then read as a dead owner, and the takeover
 * SIGTERMs the live monitor mid-tick — leaving its orphaned refresh child racing
 * a fresh one through the same read-merge-write. Lost update, not corruption,
 * and nothing in a green suite would show it. The demo override
 * (TERMINALHIRE_REFRESH_INTERVAL=45) would have made it routine at 90s.
 *
 * 900s is the floor because it is the same order as the statusline's own 15-minute
 * cache-age gate: past that, a monitor that has not written is not doing its job by
 * any measure the product uses.
 *
 * COMPAT: markers written by pre-heartbeat versions carry no `lastBeat` and
 * are never rewritten — for those, keep pure PID-liveness semantics rather
 * than declaring every old-version live monitor stale (which would double-run
 * it). Old markers age out as monitors restart on plugin update.
 */
const STALE_BEAT_MS = Math.max(3 * SLEEP_SECONDS, 900) * 1000;

function markerIsStale(marker) {
  return typeof marker.lastBeat === 'number' && Date.now() - marker.lastBeat > STALE_BEAT_MS;
}

/**
 * True ONLY if the lock holds a valid terminalhire-refresh marker whose PID is
 * live AND whose heartbeat (when present) is fresh. A dead PID, a stale beat,
 * or any lock that isn't our marker (legacy bare-int, corrupt, foreign file
 * whose tag ≠ OWNER_TAG) → not a live owner ⇒ reclaimable. This closes the
 * recurrence vectors: concurrent double-acquire, version-accumulated zombies,
 * bare-int locks, and (via the heartbeat) PID reuse after an unclean death.
 */
function ownerIsLive() {
  const marker = readOwner();
  return !!(marker && isAlive(marker.pid) && !markerIsStale(marker));
}

/**
 * This monitor's plugin version — from the bundled dist package.json (the
 * lockstep-synced site that ships inside the plugin). Fail-soft '0.0.0': a
 * version we can't read must never block the loop, and as the lowest version
 * it can never steal a lock from a readable one.
 */
function readOwnVersion() {
  try {
    return (
      JSON.parse(readFileSync(join(PLUGIN_ROOT, 'dist', 'package.json'), 'utf8')).version || '0.0.0'
    );
  } catch {
    return '0.0.0';
  }
}
const OWN_VERSION = readOwnVersion();

/** Numeric dot-segment version compare → -1|0|1. Missing/garbage reads as 0.0.0. */
function versionCmp(a, b) {
  const pa = String(a || '0')
    .split('.')
    .map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '0')
    .split('.')
    .map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

/** Synchronous sleep without a busy spin. */
function sleepMs(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      /* fallback spin */
    }
  }
}

/**
 * VERSION HANDOVER (closes the "plugin update never activates" bug, found live
 * 2026-07-02: a 0.13.0 monitor survived Claude Code restarts, held this lock,
 * and the freshly-installed 0.14.0 monitor dutifully exited — the new engine
 * never ran until a manual kill). A newer-version monitor SIGTERMs a live
 * OLDER-version owner: every monitor since v0.12.1 has a SIGTERM handler that
 * releases the lock and exits cleanly. Markers WITHOUT a version field predate
 * the field entirely (≤0.14.0) and therefore read as older by construction.
 * We wait for the old owner to die (bounded) before reclaiming.
 *
 * ACCEPTED RESIDUAL (same class as beat()/releaseLock, documented not silent):
 * SIGTERM to a PID that was recycled onto an unrelated process. Bounded by the
 * marker tag (the pid provably belonged to a terminalhire monitor when the
 * marker was written) and, for ≥0.15 markers, by heartbeat staleness having
 * already reclaimed dead owners without any signal.
 */
function supersedeOwner(pid) {
  try {
    process.kill(pid); // SIGTERM — the old monitor shuts down + releases
  } catch {
    return; // ESRCH etc. — already gone
  }
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && isAlive(pid)) sleepMs(50);
}

/** This process's owner marker payload. */
function ownerPayload() {
  return JSON.stringify({
    pid: process.pid,
    startedAt: Date.now(),
    lastBeat: Date.now(),
    version: OWN_VERSION,
    tag: OWNER_TAG,
  });
}

/**
 * Refresh our marker's heartbeat. Best-effort and ownership-checked: if a racer
 * reclaimed the lock (we lost ownership), do NOT clobber their marker — the
 * same stance as releaseLock. A failed beat never breaks the loop; the worst
 * case is our marker going stale and a new monitor taking over (fail-open).
 *
 * ACCEPTED RESIDUAL (Linus 2026-07-01, same convention as the PID-reuse
 * residual this heartbeat replaced): the ownership check-then-write below is
 * not atomic. If another monitor's acquireLock() reclaim (unlink + wx-create)
 * lands in the microseconds between our readOwner() and our writeFileSync,
 * this beat stomps the new owner's marker with our identity — a transient
 * split-brain that self-heals (worst case a temporary double-run, i.e. the
 * pre-heartbeat status quo; never corruption, and the next stale-beat cycle
 * reconverges to one owner). releaseLock() carries the identical pre-existing
 * window. A true fix needs a real file lock, which is disproportionate here.
 */
function beat() {
  try {
    const marker = readOwner();
    if (marker && marker.pid === process.pid) {
      writeFileSync(LOCK_FILE, JSON.stringify({ ...marker, lastBeat: Date.now() }));
    }
  } catch {
    /* best-effort */
  }
}

/**
 * Atomically acquire the singleton lock. Returns true iff WE now hold it, false if
 * a live monitor already does (caller should exit). The atomic gate is an EXCLUSIVE
 * create (`flag: 'wx'`) — only one racer can win it, so two instances can never both
 * believe they hold the lock (the old existsSync→read→write TOCTOU is gone). On
 * EEXIST we reclaim a stale/foreign lock and retry, bounded so racers can't livelock.
 */
function acquireLock() {
  try {
    // ensureStateDir throws on a CREATE failure exactly as the bare mkdirSync it
    // replaced did (its permissions heal is best-effort and never throws), so the
    // fail-OPEN behaviour below is unchanged.
    ensureStateDir(TH_DIR);
  } catch {
    // Lock dir unusable → fail OPEN (run) rather than block the monitor entirely —
    // a rare double-run is less harmful than no refresh at all.
    return true;
  }

  const MAX_TRIES = 5;
  for (let attempt = 0; attempt < MAX_TRIES; attempt++) {
    try {
      writeFileSync(LOCK_FILE, ownerPayload(), { flag: 'wx' }); // atomic exclusive create
      return true;
    } catch (err) {
      if (!err || err.code !== 'EEXIST') {
        // Unexpected FS error → fail OPEN rather than block the monitor entirely.
        return true;
      }
      // Someone holds the path. A live owner of OUR version or newer wins → we
      // skip. A live OLDER-version owner is superseded (SIGTERM + bounded wait
      // — see supersedeOwner: this is how a plugin update actually activates).
      // A stale/foreign lock is reclaimed (unlink) and we retry the create.
      const owner = readOwner();
      if (owner && isAlive(owner.pid) && !markerIsStale(owner)) {
        if (versionCmp(owner.version, OWN_VERSION) >= 0) return false;
        supersedeOwner(owner.pid);
      }
      try {
        unlinkSync(LOCK_FILE);
      } catch {
        /* the old owner's clean shutdown (or a racer) may have unlinked first */
      }
    }
  }
  // Heavy contention exhausted the bounded retries → skip; another instance is active.
  return false;
}

/** Release the lock iff the marker is still ours. Best-effort. */
function releaseLock() {
  try {
    const marker = readOwner();
    if (marker && marker.pid === process.pid) unlinkSync(LOCK_FILE);
  } catch {
    /* best-effort */
  }
}

/**
 * The env for a tick: this machine's env with the API-base overrides REMOVED.
 *
 * This loop is a machine-global daemon. It inherits the environment of whichever
 * Claude Code session happened to spawn it, and the surface it drives —
 * `~/.claude/settings.json` — is machine-global too, with links that point at
 * production. So one session exporting `TERMINALHIRE_API_URL=<dev>` silently made
 * every other session's shimmer dev's business. Measured 2026-09-20: this loop had
 * carried exactly that for fifteen hours, and the shimmer was showing a price the
 * production posting no longer had.
 *
 * Dropping the two API keys is what this function does, and on its own it is NOT
 * enough — see `shedInheritedDevStateDir`, which runs once at module load and is the
 * other half. With no dev API base AND no inherited dev store in the child's env,
 * `pinStateDirToApiBase` (apps/cli/src/state-dir-pin.ts) resolves the production
 * store on its own, because it sets `TERMINALHIRE_DIR` only when it is UNSET. That
 * same "only when unset" is why an inherited pin survives this function untouched,
 * so do not read the two as interchangeable.
 *
 * An operator who deliberately moved their store to some OTHER path keeps it: that
 * override is inviolable here, and re-deciding it would relocate a store somebody
 * placed on purpose.
 *
 * The key list below is a SECOND copy of the CLI's `ENV_KEYS`
 * (apps/cli/src/api-base.ts), and it has to be: that constant is not exported, and
 * this is CommonJS, which cannot require the bundled ESM engine it spawns. So the
 * copy is held honest by `refresh-loop.test.js`, which reads the CLI's source and
 * asserts the two lists match. Without that test a third key would be added there,
 * this loop would keep inheriting it, and nothing would look wrong.
 */
function tickEnv(base = process.env) {
  const env = { ...base };
  for (const key of API_BASE_ENV_KEYS) delete env[key];
  return env;
}

/** One refresh tick — fail-closed (never throws, never blocks the loop). */
function runTick() {
  try {
    const args = existsSync(REFRESH_BIN) ? [REFRESH_BIN] : [DISPATCH, 'refresh'];
    spawnSync(process.execPath, args, {
      stdio: 'ignore',
      env: tickEnv(),
    });
  } catch {
    /* fail-closed — ignore and keep looping */
  }
}

let timer = null;
function shutdown() {
  if (timer) clearTimeout(timer);
  releaseLock();
  process.exit(0);
}

/** The monitor loop — extracted so tests can require the lock API without running it. */
function main() {
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);

  if (!acquireLock()) {
    // Another live monitor already owns the loop — skip so only one ever runs.
    process.exit(0);
  }

  runTick(); // run once immediately, like the .sh

  if (RUN_ONCE) {
    releaseLock();
    process.exit(0);
  }

  function loop() {
    // A ref'd timer keeps the monitor process alive between ticks (the loop is the
    // whole point). Recursive setTimeout (not setInterval) so a slow tick never
    // overlaps the next one. beat() BEFORE the tick: the heartbeat proves the
    // loop is alive even when a tick runs long, and a wedged tick eventually
    // reads as a stale beat (takeover) instead of a live-forever lock.
    timer = setTimeout(() => {
      beat();
      runTick();
      loop();
    }, SLEEP_SECONDS * 1000);
  }
  loop();
}

// Run the loop ONLY when executed directly (`node refresh-loop.cjs …`). When another
// module `require()`s this file (the tests), the lock API is importable without the
// loop firing — so a concurrent-acquire test can drive acquireLock() in isolation.
if (require.main === module) {
  main();
}

module.exports = {
  // Exported so a test can assert the SHIPPED cadence and the env override against the
  // value the module actually computes, rather than against its source text.
  SLEEP_SECONDS,
  // TERM-1187: exported so a test can assert the child env drops the API-base
  // overrides, and that this list still matches the CLI's own.
  API_BASE_ENV_KEYS,
  tickEnv,
  // TERM-1187 round 2: the inherited-dev-store half. Exported so a test can drive
  // it on an env object of its own — it runs at module load against the real
  // process.env, which a test cannot observe after the fact.
  DEV_STATE_DIR_NAME,
  isDevStateDir,
  shedInheritedDevStateDir,
  acquireLock,
  releaseLock,
  ownerIsLive,
  readOwner,
  isAlive,
  beat,
  OWNER_TAG,
  STALE_BEAT_MS,
};
