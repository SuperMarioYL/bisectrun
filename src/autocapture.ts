/**
 * autocapture — auto-resolve a reference (last successful) Claude Code
 * transcript for a given task signature, dropping the manual
 * `good-session.jsonl` locate step named in the base plan §3.
 *
 * Claude Code writes one transcript per session to
 *   ~/.claude/projects/<sanitized-cwd>/<session-uuid>.jsonl
 *
 * When the CLI is invoked with only the failing transcript, this module:
 *   1. Derives the failed run's task signature ({@link RunSignature}).
 *   2. Looks for a previously captured reference at
 *      ~/.bisect-run/refs/<sig>.jsonl and reuses it if present.
 *   3. Otherwise scans ~/.claude/projects/<sanitized-cwd>/ for the most
 *      recent *successful* transcript whose signature matches the failed
 *      run's, copies it to ~/.bisect-run/refs/<sig>.jsonl, and returns it.
 *   4. If no reference is resolvable, returns a clear hint so the CLI can
 *      exit non-zero with an actionable message.
 *
 * "Successful" is a heuristic (consistent with the project's explicit
 * "heuristic, not proven causation" stance): a run with at least one span
 * and no `tool_result` flagged `is_error`. The run being debugged is
 * excluded by span-id overlap so a failed run is never used as its own
 * reference.
 */

import { homedir } from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { parseJsonlFile, parseJsonlText, sanitizeCwd, type ParsedRun } from "./parse-jsonl.js";
import { signaturesMatch } from "./align.js";
import type { RunSignature } from "./types.js";

/** Resolve a writable reference-store directory under the user's home. */
export function refsDir(home: string = homedir()): string {
  return join(home, ".bisect-run", "refs");
}

/** Normalize a prompt fragment the way {@link signaturesMatch} compares it. */
function normalizePrompt(p: string): string {
  return p.trim().replace(/\s+/g, " ").toLowerCase();
}

/**
 * Compute a stable signature hash for a run. Encodes the same triple
 * {@link signaturesMatch} checks (cwd + gitBranch + normalized prompt) so a
 * reference is only reused for runs that are genuinely the same task.
 */
export function signatureHash(sig: RunSignature): string {
  const material = [sig.cwd, sig.gitBranch ?? "", normalizePrompt(sig.prompt)].join("\n");
  return createHash("sha256").update(material).digest("hex").slice(0, 16);
}

/** Resolve the on-disk reference path for a run's signature. */
export function refPath(sig: RunSignature, home: string = homedir()): string {
  return join(refsDir(home), `${signatureHash(sig)}.jsonl`);
}

/** Sidecar metadata path for a captured reference. */
function metaPath(ref: string): string {
  return `${ref}.meta.json`;
}

/**
 * Identity + completeness certificate persisted alongside a captured reference.
 * `sourcePath` records where the cache came from, while `bytes` and `sha256`
 * let a cache hit prove it still holds exactly the bytes that were captured.
 */
interface CacheMetadata {
  sourcePath: string;
  bytes: number;
  sha256: string;
}

function sha256Hex(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

type ReadOutcome =
  | { status: "ok"; bytes: Buffer }
  | { status: "missing" }
  | { status: "error"; detail: string };

/**
 * Read a cache file without interpreting it. Reading is kept separate from
 * validation so a transient filesystem error (EACCES/EMFILE/EIO) is never
 * mistaken for corrupt content: only a cache whose bytes were read and then
 * failed validation is deleted. A missing file is reported distinctly so a
 * race with deletion falls through to the scan instead of becoming an error.
 * (fix-cache-preserve-on-read-error)
 */
function readBytesSeparately(path: string): ReadOutcome {
  try {
    return { status: "ok", bytes: readFileSync(path) };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { status: "missing" };
    const detail = err instanceof Error ? err.message : String(err);
    return { status: "error", detail };
  }
}

function parseCacheMetadata(text: string | null): CacheMetadata | null {
  if (text === null) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const m = raw as Record<string, unknown>;
  if (typeof m.sourcePath !== "string" || m.sourcePath.length === 0) return null;
  if (typeof m.bytes !== "number" || !Number.isInteger(m.bytes) || m.bytes < 0) return null;
  if (typeof m.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(m.sha256)) return null;
  return { sourcePath: m.sourcePath, bytes: m.bytes, sha256: m.sha256 };
}

/**
 * A cache is complete only if it ends with a newline and its final non-empty
 * line parses as JSON. parseJsonlText tolerates a torn tail line (correct for
 * live transcripts), which would otherwise let a cache truncated mid-line
 * parse as a shorter run and be trusted forever. (fix-cache-hit-reference-integrity)
 */
function hasTerminatedFinalLine(text: string): boolean {
  if (!text.endsWith("\n")) return false;
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      JSON.parse(line);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * The candidate predicate shared by the project-dir scan and the cache-hit
 * path: a usable reference has at least one span, is a completed successful
 * run, matches the failed run's task signature, and is not the failed run
 * itself. Returns a rejection reason, or null when the run is a candidate.
 * (fix-cache-hit-reference-integrity)
 */
function candidateRejection(
  run: ParsedRun,
  sig: RunSignature,
  failedIds: ReadonlySet<string>,
): string | null {
  if (run.spans.length === 0) return "no tool_use spans";
  if (run.spans.some((s) => failedIds.has(s.id))) return "shares a span id with the failed run";
  if (!isSuccessfulRun(run)) return "not a completed successful run";
  if (!signaturesMatch(sig, run.signature)) return "task signature differs";
  return null;
}

/**
 * Validate already-read cache bytes against the stored integrity certificate
 * and the candidate predicate. Any failure means the cache cannot be trusted:
 * the cache and its sidecar are deleted and the scan re-runs.
 * (fix-cache-hit-reference-integrity)
 */
function validateCachedReference(
  cacheBytes: Buffer,
  metadataText: string | null,
  sig: RunSignature,
  failedIds: ReadonlySet<string>,
): boolean {
  const meta = parseCacheMetadata(metadataText);
  if (!meta) return false;
  if (cacheBytes.length !== meta.bytes) return false;
  if (sha256Hex(cacheBytes) !== meta.sha256) return false;
  const text = cacheBytes.toString("utf8");
  if (!hasTerminatedFinalLine(text)) return false;
  let cached: ParsedRun;
  try {
    cached = parseJsonlText(text);
  } catch {
    return false;
  }
  return candidateRejection(cached, sig, failedIds) === null;
}

/** Delete a cache and its sidecar best-effort (a cleanup failure must not throw). */
function removeCacheFiles(ref: string): void {
  for (const path of [ref, metaPath(ref)]) {
    try {
      rmSync(path, { force: true });
    } catch {
      // Best-effort cleanup; fall through to the scan regardless.
    }
  }
}

/**
 * Publish a captured reference atomically: copy the source to a temp file in
 * refsDir, hash/measure that file, rename it onto refPath, then write the
 * metadata sidecar via its own temp file + rename. On any copy/write failure
 * remove the temp files and any file already published, leaving no partial
 * cache behind. (fix-cache-hit-reference-integrity)
 */
function publishReference(sourcePath: string, ref: string, home: string): void {
  const dir = refsDir(home);
  mkdirSync(dir, { recursive: true });
  const token = `${process.pid}-${randomUUID()}`;
  const tempRef = join(dir, `.tmp-${token}.jsonl`);
  const tempMeta = join(dir, `.tmp-${token}.meta.json`);
  try {
    copyFileSync(sourcePath, tempRef);
    const bytes = readFileSync(tempRef);
    const meta: CacheMetadata = {
      sourcePath: resolve(sourcePath),
      bytes: bytes.length,
      sha256: sha256Hex(bytes),
    };
    renameSync(tempRef, ref);
    writeFileSync(tempMeta, `${JSON.stringify(meta)}\n`);
    renameSync(tempMeta, metaPath(ref));
  } catch (err) {
    for (const path of [tempRef, tempMeta, ref, metaPath(ref)]) {
      try {
        rmSync(path, { force: true });
      } catch {
        // ignore cleanup failure
      }
    }
    throw err;
  }
}

/**
 * Heuristic: is this parsed run a usable *successful* reference?
 * True when the run produced at least one span, every span actually has a
 * tool_result attached (a completed run has results for all of its tool_use
 * blocks — a span with no tool_result means the session was interrupted before
 * that result came back), and no tool_result was an error. This is
 * intentionally a heuristic, not proven success.
 */
export function isSuccessfulRun(run: ParsedRun): boolean {
  if (run.spans.length === 0) return false;
  for (const span of run.spans) {
    // A span with no tool_result attached means the session ended before that
    // tool's result came back — the run is incomplete and must not be cached
    // as a successful reference baseline. The parse path attaches tool_result
    // by tool_use_id across ALL records, so tool_result === undefined after
    // parsing reliably means no result record exists. (fix-isSuccessfulRun-incomplete-run)
    if (span.tool_result === undefined) return false;
    if (span.tool_result.is_error) return false;
  }
  return true;
}

/** The outcome of an auto-resolve attempt. */
export interface AutocaptureResult {
  /** Whether a usable reference transcript was located. */
  ok: boolean;
  /** Absolute path to the reference transcript, or null when unresolved. */
  referencePath: string | null;
  /** One-line, human-readable explanation (always set). */
  reason: string;
}

/**
 * Resolve a reference transcript for the failed run, capturing from the
 * Claude Code project directory if no cached reference exists yet.
 *
 * @param failedRun the failing run (signature + spans used for matching/exclusion)
 * @param home optional home override (defaults to `os.homedir()`; injectable for tests)
 */
export function resolveReference(failedRun: ParsedRun, home: string = homedir()): AutocaptureResult {
  const sig = failedRun.signature;
  const ref = refPath(sig, home);
  const failedIds = new Set(failedRun.spans.map((s) => s.id));

  if (existsSync(ref)) {
    // Validate the cache before trusting it. A cache is only accepted when its
    // bytes match the persisted integrity certificate (sourcePath, byte length,
    // sha256), it ends with a newline-terminated JSON line, and the parsed run
    // satisfies the same candidate predicate the project-dir scan applies.
    // A partial prefix, torn tail, missing/mismatched metadata, or an invalid
    // or differently-signed run must not become the permanent reference: on
    // any validation failure delete the cache + sidecar and fall through to
    // the scan. Reading is kept separate from validating so a transient
    // filesystem error (EACCES/EMFILE/EIO) preserves the file and reports the
    // read error instead of deleting a still-valid reference.
    // (fix-cache-hit-reference-integrity, fix-cache-preserve-on-read-error)
    const cacheRead = readBytesSeparately(ref);
    if (cacheRead.status === "error") {
      return unresolved(sig, home, `could not read cached reference ${ref}: ${cacheRead.detail}`);
    }
    if (cacheRead.status === "ok") {
      const metaRead = readBytesSeparately(metaPath(ref));
      if (metaRead.status === "error") {
        return unresolved(
          sig,
          home,
          `could not read cached reference metadata ${metaPath(ref)}: ${metaRead.detail}`,
        );
      }
      const cached = validateCachedReference(
        cacheRead.bytes,
        metaRead.status === "ok" ? metaRead.bytes.toString("utf8") : null,
        sig,
        failedIds,
      );
      if (cached) {
        return {
          ok: true,
          referencePath: ref,
          reason: `reference resolved from cache at ${ref}`,
        };
      }
      removeCacheFiles(ref);
    }
  }

  const projectDir = join(home, ".claude", "projects", sanitizeCwd(sig.cwd));
  if (!existsSync(projectDir)) {
    return unresolved(sig, home, `no Claude Code project directory at ${projectDir}`);
  }

  // Most recent first — the "last successful" run is the freshest match.
  // readdirSync is wrapped (not just the per-entry statSync below) so an
  // unreadable project dir (EACCES on a shared/restricted $HOME / a CI
  // runner / a dir with perms 0o000, or ENOTDIR when replaced by a file)
  // returns the friendly unresolved(...) hint instead of throwing uncaught
  // out of resolveReference — completing the v0.3.0 fix's end-to-end
  // tolerance goal at the readdir level. (fix-autocapture-readdirsync-uncaught)
  let entries: string[];
  try {
    entries = readdirSync(projectDir);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return unresolved(sig, home, `could not read Claude Code project directory ${projectDir}: ${detail}`);
  }

  const candidates = entries
    .filter((f) => f.endsWith(".jsonl"))
    .map((f) => {
      const path = join(projectDir, f);
      try {
        return { path, mtime: statSync(path).mtimeMs };
      } catch {
        // Tolerate unreadable entries (broken symlinks, EACCES, files deleted
        // between readdir and stat) instead of letting one bad entry abort
        // the entire scan — consistent with the parse-level skip in the loop
        // below. (fix-autocapture-scan-skip-bad-entries)
        return null;
      }
    })
    .filter((c): c is { path: string; mtime: number } => c !== null)
    .sort((a, b) => b.mtime - a.mtime);

  for (const c of candidates) {
    let run: ParsedRun;
    try {
      run = parseJsonlFile(c.path);
    } catch {
      // Skip unreadable / malformed transcripts — mirrors parseJsonlText's
      // tolerance for partial tails.
      continue;
    }
    if (candidateRejection(run, sig, failedIds) !== null) continue;

    // Cache the matched reference transcript into ~/.bisect-run/refs/. The
    // cache is an optimization (it avoids re-scanning on the next invocation),
    // NOT a requirement — so a write failure (ENOSPC disk full, EACCES on the
    // refs store, EROFS read-only home) must NOT be swallowed as a "malformed
    // transcript" skip and must NOT fall through to the misleading "no
    // successful matching transcript found" message. Instead, surface the
    // write failure clearly and fall back to the uncached source candidate
    // path so the good run is still resolved. (fix-autocapture-swallow-refs-write)
    try {
      publishReference(c.path, ref, home);
      return {
        ok: true,
        referencePath: ref,
        reason: `reference captured from ${c.path}`,
      };
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      return {
        ok: true,
        referencePath: c.path,
        reason:
          `matched reference at ${c.path} but could not cache to ${refsDir(home)}: ` +
          `${detail} (using uncached source)`,
      };
    }
  }

  return unresolved(sig, home, "no successful matching transcript found under " + projectDir);
}

/** Build the standard "could not resolve" result with an actionable hint. */
function unresolved(sig: RunSignature, home: string, detail: string): AutocaptureResult {
  const store = refsDir(home);
  return {
    ok: false,
    referencePath: null,
    reason:
      `could not auto-resolve a reference run (${detail}). ` +
      `Pass a good-session.jsonl explicitly, or run a successful Claude Code ` +
      `session for this task first. Reference store: ${store}`,
  };
}
