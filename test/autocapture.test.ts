import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import fs, {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  symlinkSync,
  chmodSync,
  existsSync,
  readFileSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseJsonlFile, parseJsonlText, sanitizeCwd } from "../src/parse-jsonl.js";
import { align } from "../src/align.js";
import {
  resolveReference,
  isSuccessfulRun,
  refPath,
  refsDir,
  signatureHash,
} from "../src/autocapture.js";

const here = dirname(fileURLToPath(import.meta.url));
const failedText = readFileSync(join(here, "fixtures/failed-session.jsonl"), "utf8");
const goodText = readFileSync(join(here, "fixtures/good-session.jsonl"), "utf8");
const failedRun = parseJsonlText(failedText);
const goodRun = parseJsonlText(goodText);

/** Create an isolated fake $HOME for an autocapture run. */
function makeHome(): string {
  return mkdtempSync(join(tmpdir(), "bisect-run-ac-"));
}

/** Seed ~/.claude/projects/<sanitized-cwd>/ with session transcripts. */
function seedProject(home: string, cwd: string, sessions: { uuid: string; text: string }[]): void {
  const dir = join(home, ".claude", "projects", sanitizeCwd(cwd));
  mkdirSync(dir, { recursive: true });
  for (const s of sessions) writeFileSync(join(dir, `${s.uuid}.jsonl`), s.text);
}

function sha256Hex(text: string | Buffer): string {
  return createHash("sha256").update(text).digest("hex");
}

/** Non-empty JSONL lines of a transcript (without trailing newline). */
function jsonlLines(text: string): string[] {
  return text.endsWith("\n") ? text.slice(0, -1).split("\n") : text.split("\n");
}

/**
 * Seed a reference cache (and by default a matching integrity sidecar) at the
 * failed run's ref path. Pass `meta: false` for a legacy sidecar-less cache,
 * or byte/sha256 overrides to simulate a mismatched certificate.
 */
function seedCache(
  home: string,
  text: string,
  options: {
    sig?: typeof failedRun.signature;
    meta?: boolean;
    bytes?: number;
    sha256?: string;
    sourcePath?: string;
  } = {},
): string {
  const sig = options.sig ?? failedRun.signature;
  const ref = refPath(sig, home);
  mkdirSync(refsDir(home), { recursive: true });
  const bytes = Buffer.from(text, "utf8");
  writeFileSync(ref, bytes);
  if (options.meta !== false) {
    const meta = {
      sourcePath:
        options.sourcePath ??
        join(home, ".claude", "projects", sanitizeCwd(sig.cwd), "sess-good.jsonl"),
      bytes: options.bytes ?? bytes.length,
      sha256: options.sha256 ?? sha256Hex(bytes),
    };
    writeFileSync(`${ref}.meta.json`, `${JSON.stringify(meta)}\n`);
  }
  return ref;
}

test("isSuccessfulRun: good fixture is a usable reference, failed fixture is not", () => {
  assert.equal(isSuccessfulRun(goodRun), true);
  assert.equal(isSuccessfulRun(failedRun), false);
});

test("signatureHash is stable and matches same-task runs", () => {
  const h1 = signatureHash(failedRun.signature);
  const h2 = signatureHash(goodRun.signature); // same cwd/branch/prompt
  assert.equal(h1, h2);
  assert.match(h1, /^[0-9a-f]{16}$/);
});

test("resolveReference copies the most recent successful matching transcript into ~/.bisect-run/refs", () => {
  const home = makeHome();
  seedProject(home, failedRun.signature.cwd, [{ uuid: "sess-good", text: goodText }]);

  const result = resolveReference(failedRun, home);

  assert.equal(result.ok, true);
  assert.equal(result.referencePath, refPath(failedRun.signature, home));
  assert.equal(existsSync(result.referencePath), true);
  // Captured reference must be byte-for-byte the source transcript.
  assert.equal(readFileSync(result.referencePath, "utf8"), goodText);
  assert.match(result.reason, /captured/);
});

test("resolveReference reuses a previously captured reference (cache hit)", () => {
  const home = makeHome();
  seedProject(home, failedRun.signature.cwd, [{ uuid: "sess-good", text: goodText }]);

  const first = resolveReference(failedRun, home);
  assert.equal(first.ok, true);

  // Remove the Claude project dir so a fresh scan could not succeed — the
  // cached ref must short-circuit the lookup.
  rmSync(
    join(home, ".claude", "projects", sanitizeCwd(failedRun.signature.cwd)),
    { recursive: true, force: true },
  );

  const second = resolveReference(failedRun, home);
  assert.equal(second.ok, true);
  assert.equal(second.referencePath, first.referencePath);
  assert.match(second.reason, /cache/);
});

test("resolveReference never uses the failed run as its own reference", () => {
  const home = makeHome();
  // Seed ONLY the failing transcript — it must not be picked as its own ref.
  seedProject(home, failedRun.signature.cwd, [{ uuid: "sess-failed", text: failedText }]);

  const result = resolveReference(failedRun, home);
  assert.equal(result.ok, false);
  assert.equal(result.referencePath, null);
});

test("resolveReference ignores successful transcripts with a different task signature", () => {
  const home = makeHome();
  // A successful run of a DIFFERENT task (different prompt) — must be skipped.
  const otherText = goodText.replace(
    "Fix the failing test in src/math.ts",
    "Refactor the auth module completely",
  );
  seedProject(home, failedRun.signature.cwd, [{ uuid: "sess-other", text: otherText }]);

  const result = resolveReference(failedRun, home);
  assert.equal(result.ok, false);
  assert.equal(result.referencePath, null);
});

test("resolveReference returns a clear hint naming the refs store when nothing resolves", () => {
  const home = makeHome(); // no ~/.claude/projects/... at all
  const result = resolveReference(failedRun, home);

  assert.equal(result.ok, false);
  assert.equal(result.referencePath, null);
  assert.match(result.reason, /could not auto-resolve/i);
  assert.match(result.reason, /\.bisect-run/);
});

// fix-autocapture-scan-skip-bad-entries — a single unreadable entry (broken
// symlink) in the project dir must be skipped, not abort the whole scan.
test("resolveReference tolerates an unreadable (broken-symlink) entry in the project dir", () => {
  const home = makeHome();
  const cwd = failedRun.signature.cwd;
  const dir = join(home, ".claude", "projects", sanitizeCwd(cwd));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "sess-good.jsonl"), goodText);
  // A broken symlink — statSync throws ENOENT, must not abort the scan.
  symlinkSync(join(dir, "does-not-exist.jsonl"), join(dir, "broken-link.jsonl"));

  const result = resolveReference(failedRun, home);

  assert.equal(result.ok, true);
  assert.equal(result.referencePath, refPath(failedRun.signature, home));
  assert.equal(existsSync(result.referencePath), true);
  // The good transcript is still resolved byte-for-byte despite the bad entry.
  assert.equal(readFileSync(result.referencePath, "utf8"), goodText);
  assert.match(result.reason, /captured/);
});

// fix-isSuccessfulRun-incomplete-run — an interrupted/incomplete run (a span
// with NO tool_result attached because the session ended before the result came
// back) must NOT be classified as a successful reference. Before the fix,
// optional chaining (tool_result?.is_error) yielded undefined (falsy) for the
// missing result, so the interrupted run passed the success check and was
// auto-picked as the "good" baseline — producing a wrong core bisection
// result (a length-mismatch masquerading the interruption as an extra failed
// step).
//
// Same task signature as the failed fixture, no errored spans, but the final
// tool_use has NO matching tool_result record.
const interruptedText = [
  '{"parentUuid":null,"uuid":"u1-i","type":"user","message":{"role":"user","content":[{"type":"text","text":"Fix the failing test in src/math.ts"}]},"timestamp":"2026-07-22T08:00:00.000Z","cwd":"/home/alice/myapp","gitBranch":"main"}',
  '{"parentUuid":"u1-i","uuid":"a1-i","type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Let me run the tests first."},{"type":"tool_use","id":"toolu_i1","name":"Bash","input":{"command":"npm test"}}]},"timestamp":"2026-07-22T08:00:05.000Z","cwd":"/home/alice/myapp","gitBranch":"main"}',
  '{"parentUuid":"a1-i","uuid":"u2-i","type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu_i1","content":"PASS src/math.test.ts","is_error":false}]},"timestamp":"2026-07-22T08:00:09.000Z","cwd":"/home/alice/myapp","gitBranch":"main"}',
  '{"parentUuid":"u2-i","uuid":"a3-i","type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Locking it in."},{"type":"tool_use","id":"toolu_i2","name":"Edit","input":{"file_path":"src/math.ts","old_string":"  return a - b;","new_string":"  return a - b;"}}]},"timestamp":"2026-07-22T08:00:12.000Z","cwd":"/home/alice/myapp","gitBranch":"main"}',
].join("\n");

test("isSuccessfulRun rejects an interrupted/incomplete run (a span with no tool_result)", () => {
  const interrupted = parseJsonlText(interruptedText);
  assert.equal(interrupted.spans.length, 2);
  // The first span completed (its tool_use has a matching tool_result record).
  assert.notEqual(interrupted.spans[0].tool_result, undefined);
  assert.equal(interrupted.spans[0].tool_result?.is_error, false);
  // The second span's tool_use has NO matching tool_result record — the run
  // was interrupted before the Edit result came back.
  assert.equal(interrupted.spans[1].tool_result, undefined);
  // Before the fix this returned true (optional chaining hid the missing
  // result); it must now return false so incomplete runs are never cached as
  // the reference baseline.
  assert.equal(isSuccessfulRun(interrupted), false);
});

test("resolveReference does not pick an interrupted run as the reference baseline", () => {
  const home = makeHome();
  // Seed ONLY the interrupted transcript — same task signature as the failed
  // run, no errored spans, but incomplete (a span with no tool_result). Before
  // the fix this was auto-picked as the "good" reference via the default
  // auto-resolve happy path; it must now be rejected as not successful.
  seedProject(home, failedRun.signature.cwd, [{ uuid: "sess-interrupted", text: interruptedText }]);

  const result = resolveReference(failedRun, home);

  assert.equal(result.ok, false);
  assert.equal(result.referencePath, null);
  assert.match(result.reason, /no successful matching transcript/i);
});

// fix-autocapture-swallow-refs-write — a refs-store write failure (EACCES on
// ~/.bisect-run/refs) must NOT be swallowed as a "malformed transcript" skip
// that falls through to the misleading "no successful matching transcript
// found" message. The matched good run is still resolved via the uncached
// source candidate path (the cache is an optimization, not a requirement),
// with a clear message naming the store and the write failure.
test("resolveReference surfaces a refs-store write failure instead of swallowing it (uncached fallback)", () => {
  const home = makeHome();
  const cwd = failedRun.signature.cwd;
  seedProject(home, cwd, [{ uuid: "sess-good", text: goodText }]);

  // Pre-create the refs store as a read-only directory so copyFileSync throws
  // EACCES. mkdirSync(recursive) is idempotent on an existing dir (no throw),
  // so the failure lands on copyFileSync — exactly the swallowed write path
  // the fix targets.
  const store = join(home, ".bisect-run", "refs");
  mkdirSync(store, { recursive: true });
  chmodSync(store, 0o500);

  let result;
  try {
    result = resolveReference(failedRun, home);
  } finally {
    chmodSync(store, 0o700); // restore so the temp home can be removed
  }

  // The good run WAS found — it must not be reported as missing.
  assert.equal(result.ok, true);
  // Falls back to the uncached source candidate path (cache is optional).
  assert.equal(
    result.referencePath,
    join(home, ".claude", "projects", sanitizeCwd(cwd), "sess-good.jsonl"),
  );
  assert.match(result.reason, /could not cache/i);
  assert.match(result.reason, /\.bisect-run/);
});

// fix-autocapture-readdirsync-uncaught — an unreadable project dir (EACCES —
// real on a shared/restricted $HOME, a CI runner, or a dir with perms 0o000;
// or ENOTDIR when replaced by a file) must NOT crash with a raw
// "EACCES: permission denied, scandir '...'" error. Before the fix
// readdirSync(projectDir) — the call that populates the candidate list —
// was OUTSIDE any try/catch (only the per-entry statSync was wrapped), so a
// permission failure threw uncaught out of resolveReference and cli.ts's
// outer try/catch printed a raw error and exited 1, bypassing the friendly
// unresolved(...) hint. The fix wraps readdirSync and returns the actionable
// "could not auto-resolve ... Pass a good-session.jsonl explicitly" hint
// instead, completing the v0.3.0 fix's end-to-end tolerance goal.
test("resolveReference returns a clear hint (not a raw throw) when the project dir is unreadable", () => {
  const home = makeHome();
  const cwd = failedRun.signature.cwd;
  const dir = join(home, ".claude", "projects", sanitizeCwd(cwd));
  mkdirSync(dir, { recursive: true });
  // Seed a good transcript under the dir so the ONLY failure mode is the
  // readdir EACCES — the scan would otherwise resolve the good run.
  writeFileSync(join(dir, "sess-good.jsonl"), goodText);
  chmodSync(dir, 0o000); // unreadable — readdirSync throws EACCES

  let result;
  try {
    // Before the fix this call threw EACCES uncaught (the test would error
    // out); after the fix it returns the friendly unresolved(...) hint.
    result = resolveReference(failedRun, home);
  } finally {
    chmodSync(dir, 0o700); // restore so the temp home can be removed
  }

  assert.equal(result.ok, false);
  assert.equal(result.referencePath, null);
  assert.match(result.reason, /could not auto-resolve/i);
  assert.match(result.reason, /could not read Claude Code project directory/i);
});

// fix-autocapture-corrupt-cache-no-selfheal — a corrupt refs cache (partial
// ENOSPC write, manual edit, disk corruption) must NOT stick the
// auto-resolve path. Before the fix the cache-hit path returned the corrupt
// cache path with NO validation, so cli.ts's parseJsonlFile(ref) threw "no
// parseable transcript records" on EVERY subsequent invocation — a
// misleading error pointing at a file the user never named, with no hint to
// delete ~/.bisect-run/refs/<sig>.jsonl. The fix parse-validates the cache
// on hit, deletes the corrupt file (rmSync force), and falls through to the
// normal scan so the headline m3 feature self-heals.
test("resolveReference self-heals a corrupt refs cache (re-scans and returns ok)", () => {
  const home = makeHome();
  seedProject(home, failedRun.signature.cwd, [{ uuid: "sess-good", text: goodText }]);

  // Pre-seed a corrupt cache at the ref path — a truncated/partial file
  // that parseJsonlFile throws on ("no parseable transcript records").
  const ref = refPath(failedRun.signature, home);
  mkdirSync(refsDir(home), { recursive: true });
  writeFileSync(ref, "this is not a valid jsonl transcript\n");

  const result = resolveReference(failedRun, home);

  assert.equal(result.ok, true);
  // The corrupt cache was deleted and re-captured from the good source.
  assert.equal(result.referencePath, ref);
  assert.equal(existsSync(ref), true);
  assert.equal(readFileSync(ref, "utf8"), goodText);
  assert.match(result.reason, /captured/);
});

// fix-cache-hit-reference-integrity — capture persists an integrity sidecar
// (sourcePath, byte length, sha256) next to the cached reference and publishes
// through temp files renamed into place, so a partial cache can never be
// mistaken for a complete capture.
test("resolveReference publishes an integrity sidecar matching the captured cache bytes", () => {
  const home = makeHome();
  seedProject(home, failedRun.signature.cwd, [{ uuid: "sess-good", text: goodText }]);

  const result = resolveReference(failedRun, home);
  assert.equal(result.ok, true);
  const ref = refPath(failedRun.signature, home);
  assert.equal(result.referencePath, ref);
  assert.equal(readFileSync(ref, "utf8"), goodText);

  const meta = JSON.parse(readFileSync(`${ref}.meta.json`, "utf8"));
  assert.equal(
    meta.sourcePath,
    join(home, ".claude", "projects", sanitizeCwd(failedRun.signature.cwd), "sess-good.jsonl"),
  );
  assert.equal(meta.bytes, Buffer.byteLength(goodText));
  assert.equal(meta.sha256, sha256Hex(goodText));
  // Only the cache + sidecar were published; no temp files remain in refsDir.
  const hash = signatureHash(failedRun.signature);
  assert.deepEqual(readdirSync(refsDir(home)).sort(), [
    `${hash}.jsonl`,
    `${hash}.jsonl.meta.json`,
  ]);
});

// A failure while publishing (here the sidecar write, after the temp cache was
// renamed onto refPath) must leave neither a partial cache nor temp files
// behind, and must still fall back to the uncached source candidate.
test("resolveReference cleans up refPath and temp files when cache publishing fails", () => {
  const home = makeHome();
  seedProject(home, failedRun.signature.cwd, [{ uuid: "sess-good", text: goodText }]);

  const originalWrite = fs.writeFileSync;
  (fs as unknown as { writeFileSync: unknown }).writeFileSync = () => {
    const err = new Error("ENOSPC: no space left on device (simulated)") as NodeJS.ErrnoException;
    err.code = "ENOSPC";
    throw err;
  };
  // tsx compiles this ESM project's named imports as builtin ESM bindings;
  // syncBuiltinESMExports propagates the patch into them.
  syncBuiltinESMExports();
  let result;
  try {
    result = resolveReference(failedRun, home);
  } finally {
    (fs as unknown as { writeFileSync: unknown }).writeFileSync = originalWrite;
    syncBuiltinESMExports();
  }

  assert.equal(result.ok, true);
  assert.equal(
    result.referencePath,
    join(home, ".claude", "projects", sanitizeCwd(failedRun.signature.cwd), "sess-good.jsonl"),
  );
  assert.match(result.reason, /could not cache/i);
  const ref = refPath(failedRun.signature, home);
  assert.equal(existsSync(ref), false);
  assert.equal(existsSync(`${ref}.meta.json`), false);
  assert.deepEqual(readdirSync(refsDir(home)), []);
});

// fix-cache-hit-reference-integrity — a cache holding only a complete-line
// prefix of a real transcript (3 of 5 lines: 1 completed Bash span, so it
// parses cleanly and passes isSuccessfulRun/signaturesMatch) has no sidecar
// and must be rejected, deleted and re-captured from the source. The resulting
// full reference yields the real Edit divergence, not the truncated prefix's
// fabricated extra-step verdict.
test("resolveReference rejects a 3-line prefix cache without metadata and recaptures the full run", () => {
  const home = makeHome();
  seedProject(home, failedRun.signature.cwd, [{ uuid: "sess-good", text: goodText }]);
  const prefix = `${jsonlLines(goodText).slice(0, 3).join("\n")}\n`;
  const ref = seedCache(home, prefix, { meta: false });

  const result = resolveReference(failedRun, home);
  assert.equal(result.ok, true);
  assert.equal(result.referencePath, ref);
  assert.equal(readFileSync(ref, "utf8"), goodText);
  const meta = JSON.parse(readFileSync(`${ref}.meta.json`, "utf8"));
  assert.equal(meta.bytes, Buffer.byteLength(goodText));
  assert.equal(meta.sha256, sha256Hex(goodText));
  assert.match(result.reason, /captured/);

  const aligned = align(failedRun, parseJsonlFile(ref));
  assert.equal(aligned.matchedDepth, 1);
  assert.equal(aligned.firstDivergence?.name, "Edit");
  assert.equal(aligned.goodDivergence?.name, "Edit");
  assert.ok(
    aligned.reason.startsWith('First divergence: same tool "Edit" but with different input —'),
    aligned.reason,
  );
});

// fix-cache-hit-reference-integrity — the sidecar's recorded bytes and sha256
// must equal the cache's actual byte length and digest; a missing or
// mismatched certificate invalidates the cache and forces a rescan.
test("resolveReference rejects a cache whose sidecar bytes or sha256 do not match", () => {
  const prefix = `${jsonlLines(goodText).slice(0, 3).join("\n")}\n`;
  const cases = [
    {
      label: "3-line prefix / sha256 mismatch",
      text: prefix,
      overrides: { sha256: "0".repeat(64) },
    },
    {
      label: "3-line prefix / bytes mismatch",
      text: prefix,
      overrides: { bytes: Buffer.byteLength(prefix) + 1 },
    },
    {
      label: "full cache / sha256 mismatch",
      text: goodText,
      overrides: { sha256: "0".repeat(64) },
    },
    {
      label: "full cache / bytes mismatch",
      text: goodText,
      overrides: { bytes: Buffer.byteLength(goodText) + 1 },
    },
  ];

  for (const c of cases) {
    const home = makeHome();
    seedProject(home, failedRun.signature.cwd, [{ uuid: "sess-good", text: goodText }]);
    const ref = seedCache(home, c.text, c.overrides);

    const result = resolveReference(failedRun, home);
    assert.equal(result.ok, true, c.label);
    assert.equal(result.referencePath, ref, c.label);
    assert.equal(readFileSync(ref, "utf8"), goodText, c.label);
    const meta = JSON.parse(readFileSync(`${ref}.meta.json`, "utf8"));
    assert.equal(meta.bytes, Buffer.byteLength(goodText), c.label);
    assert.equal(meta.sha256, sha256Hex(goodText), c.label);
    assert.match(result.reason, /captured/, c.label);
  }
});

// fix-cache-hit-reference-integrity — a cache truncated mid-line has a torn
// final line that parseJsonlText would silently skip, so it must be rejected
// by the terminated-final-line check even when the sidecar records the torn
// bytes exactly.
test("resolveReference rejects a mid-line torn cache even when metadata matches the torn bytes", () => {
  const home = makeHome();
  seedProject(home, failedRun.signature.cwd, [{ uuid: "sess-good", text: goodText }]);
  const ls = jsonlLines(goodText);
  const torn = `${ls.slice(0, 3).join("\n")}\n${ls[3].slice(0, 40)}`;
  assert.equal(torn.endsWith("\n"), false);
  const ref = seedCache(home, torn); // sidecar matches the torn cache bytes

  const result = resolveReference(failedRun, home);
  assert.equal(result.ok, true);
  assert.equal(result.referencePath, ref);
  assert.equal(readFileSync(ref, "utf8"), goodText);
  const meta = JSON.parse(readFileSync(`${ref}.meta.json`, "utf8"));
  assert.equal(meta.bytes, Buffer.byteLength(goodText));
  assert.equal(meta.sha256, sha256Hex(goodText));
  assert.match(result.reason, /captured/);
});

// fix-cache-hit-reference-integrity — the cache-hit path must apply the same
// candidate predicate as the project-dir scan (spans > 0, completed successful
// run, matching signature, not the failed run). Any parseable-but-invalid
// cache is rejected, deleted with its sidecar, and the scan runs; with no
// valid source the result is the existing unresolved hint, not a pointer to
// the invalid cache.
test("resolveReference rejects parseable-but-invalid caches and falls back to the scan", () => {
  const isErrored = goodText.replace('"is_error":false', '"is_error":true');
  const otherTask = goodText.replace(
    "Fix the failing test in src/math.ts",
    "Refactor the auth module completely",
  );
  const chatOnly =
    [
      '{"parentUuid":null,"uuid":"u1-c","type":"user","message":{"role":"user","content":[{"type":"text","text":"Fix the failing test in src/math.ts"}]},"timestamp":"2026-07-22T08:00:00.000Z","cwd":"/home/alice/myapp","gitBranch":"main"}',
      '{"parentUuid":"u1-c","uuid":"a1-c","type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Done."}]},"timestamp":"2026-07-22T08:00:05.000Z","cwd":"/home/alice/myapp","gitBranch":"main"}',
    ].join("\n") + "\n";
  const cases: { name: string; text: string }[] = [
    { name: "1-line zero-span prefix", text: `${jsonlLines(goodText)[0]}\n` },
    { name: "span without tool_result", text: interruptedText },
    { name: "is_error tool_result", text: isErrored },
    { name: "chat-only zero spans", text: chatOnly },
    { name: "different task signature", text: otherTask },
  ];

  for (const c of cases) {
    const home = makeHome();
    // Only the failed transcript exists in the project dir, so once the cache
    // is rejected the scan cannot resolve a valid reference.
    seedProject(home, failedRun.signature.cwd, [{ uuid: "sess-failed", text: failedText }]);
    const ref = seedCache(home, c.text);

    const result = resolveReference(failedRun, home);
    assert.equal(result.ok, false, `${c.name}: expected unresolved`);
    assert.equal(result.referencePath, null, `${c.name}: must not point at the cache`);
    assert.equal(existsSync(ref), false, `${c.name}: cache must be deleted`);
    assert.equal(existsSync(`${ref}.meta.json`), false, `${c.name}: sidecar must be deleted`);
    assert.match(result.reason, /could not auto-resolve/i, c.name);
    assert.match(result.reason, /\.bisect-run/, c.name);
  }
});

// fix-cache-hit-reference-integrity — a complete cache with a matching
// certificate still short-circuits the scan, including after the source
// project dir is gone, and its bytes/metadata stay untouched.
test("resolveReference resolves a complete valid cache with matching metadata without scanning", () => {
  const home = makeHome();
  seedProject(home, failedRun.signature.cwd, [{ uuid: "sess-good", text: goodText }]);
  const first = resolveReference(failedRun, home);
  assert.equal(first.ok, true);
  const ref = first.referencePath as string;
  const metaBefore = readFileSync(`${ref}.meta.json`, "utf8");

  rmSync(join(home, ".claude", "projects", sanitizeCwd(failedRun.signature.cwd)), {
    recursive: true,
    force: true,
  });

  const second = resolveReference(failedRun, home);
  assert.equal(second.ok, true);
  assert.equal(second.referencePath, ref);
  assert.match(second.reason, /cache/);
  assert.equal(readFileSync(ref, "utf8"), goodText);
  assert.equal(readFileSync(`${ref}.meta.json`, "utf8"), metaBefore);
});

// fix-cache-preserve-on-read-error — a transient read failure (EACCES from a
// still-valid cache) must preserve the file and name the error, not delete the
// only persisted reference as if it were corrupt. Restoring readability makes
// the same bytes resolve from cache again.
test("resolveReference preserves a cached reference on a transient read error (EACCES)", () => {
  const home = makeHome();
  seedProject(home, failedRun.signature.cwd, [{ uuid: "sess-good", text: goodText }]);
  const first = resolveReference(failedRun, home);
  assert.equal(first.ok, true);
  const ref = first.referencePath as string;
  rmSync(join(home, ".claude", "projects", sanitizeCwd(failedRun.signature.cwd)), {
    recursive: true,
    force: true,
  });

  chmodSync(ref, 0o000);
  let blocked;
  try {
    blocked = resolveReference(failedRun, home);
  } finally {
    chmodSync(ref, 0o644);
  }

  assert.equal(blocked.ok, false);
  assert.equal(blocked.referencePath, null);
  assert.equal(existsSync(ref), true);
  assert.match(blocked.reason, /could not read cached reference/i);
  assert.match(blocked.reason, /EACCES|permission denied/i);

  const restored = resolveReference(failedRun, home);
  assert.equal(restored.ok, true);
  assert.equal(restored.referencePath, ref);
  assert.match(restored.reason, /cache/);
});

// fix-cache-preserve-on-read-error — the same preserve path covers transient
// resource/IO errors (EMFILE, EIO) that are not content corruption.
test("resolveReference preserves a cached reference on simulated EMFILE and EIO read errors", () => {
  const home = makeHome();
  seedProject(home, failedRun.signature.cwd, [{ uuid: "sess-good", text: goodText }]);
  const first = resolveReference(failedRun, home);
  assert.equal(first.ok, true);
  const ref = first.referencePath as string;
  rmSync(join(home, ".claude", "projects", sanitizeCwd(failedRun.signature.cwd)), {
    recursive: true,
    force: true,
  });

  for (const code of ["EMFILE", "EIO"] as const) {
    const originalRead = fs.readFileSync;
    (fs as unknown as { readFileSync: unknown }).readFileSync = () => {
      const err = new Error(`${code}: simulated read error`) as NodeJS.ErrnoException;
      err.code = code;
      throw err;
    };
    syncBuiltinESMExports();
    let result;
    try {
      result = resolveReference(failedRun, home);
    } finally {
      (fs as unknown as { readFileSync: unknown }).readFileSync = originalRead;
      syncBuiltinESMExports();
    }
    assert.equal(result.ok, false, code);
    assert.equal(result.referencePath, null, code);
    assert.equal(existsSync(ref), true, `${code}: cache must be preserved`);
    assert.equal(existsSync(`${ref}.meta.json`), true, `${code}: sidecar must be preserved`);
    assert.match(result.reason, new RegExp(code), code);
  }

  const restored = resolveReference(failedRun, home);
  assert.equal(restored.ok, true);
  assert.equal(restored.referencePath, ref);
});
