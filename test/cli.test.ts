import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync, mkdtempSync, rmSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const root = dirname(here); // build dir
const cliPath = join(root, "src", "cli.ts");
const failedFixture = join(here, "fixtures/failed-session.jsonl");
const goodFixture = join(here, "fixtures/good-session.jsonl");

/** Run the CLI as a subprocess (via tsx) and capture stdout/stderr/status.
 *  `env` defaults to this process's env; tests override HOME to point the
 *  CLI's ~/.claude lookup at a seeded temp home. */
function runCli(
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
): { stdout: string; stderr: string; status: number | null } {
  const res = spawnSync(process.execPath, ["--import", "tsx", cliPath, ...args], {
    encoding: "utf8",
    cwd: root,
    env,
  });
  return { stdout: res.stdout ?? "", stderr: res.stderr ?? "", status: res.status };
}

// feat-json-ci-output — the --json flag emits a machine-readable
// AlignmentResult (the exact shape the UI server already serves at
// /result.json) to stdout, paired with an OPT-IN exit-code contract that
// applies ONLY in --json mode (the default headless path keeps its
// human-readable output and exit 0/1 semantics unchanged):
//   0 = a divergence span was found (the actionable case a CI gates on),
//   2 = the runs align completely / no divergence (nothing to bisect),
//   1 = error.
test("--json emits a valid JSON AlignmentResult and exits 0 when divergence is found", () => {
  const res = runCli([failedFixture, goodFixture, "--json"]);
  assert.equal(res.status, 0, `expected exit 0, got ${res.status}; stderr=${res.stderr}`);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.signaturesMatch, true);
  assert.equal(parsed.matchedDepth, 1);
  assert.equal(parsed.firstDivergence.name, "Edit");
  assert.equal(parsed.firstDivergence.id, "toolu_f2");
  assert.equal(parsed.goodDivergence.id, "toolu_g2");
});

test("--json exits 2 when the runs align completely (no divergence)", () => {
  const res = runCli([goodFixture, goodFixture, "--json"]);
  assert.equal(res.status, 2, `expected exit 2, got ${res.status}; stderr=${res.stderr}`);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.firstDivergence, null);
  assert.equal(parsed.goodDivergence, null);
  assert.match(parsed.reason, /no divergence/i);
});

// The default headless path is fully non-breaking: no --json ⇒ the existing
// human-readable summary and exit 0 semantics are unchanged.
test("default headless path (no --json) still prints human-readable output and exits 0", () => {
  const res = runCli([failedFixture, goodFixture]);
  assert.equal(res.status, 0);
  assert.match(res.stdout, /BisectRun — first divergence/);
  // The default path is human-readable, NOT valid JSON.
  assert.throws(() => JSON.parse(res.stdout));
});

// --ui and --json are two different output modes and cannot both hold.
test("--json and --ui are mutually exclusive (clear message, exit 1)", () => {
  const res = runCli([failedFixture, goodFixture, "--ui", "--json"]);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /mutually exclusive/);
});

// fix-json-ci-quadratic-bloat — --json used to emit the full AlignmentResult
// including commonPrefix: Span[], whose members are the same Span objects also
// linked via their nested children subtree, so JSON.stringify(result) grew
// QUADRATICALLY with run length (measured N=10→~30KB, N=30→~470KB,
// N=60→~3.1MB), bloating CI logs on this feature's primary surface. It also
// contradicted the stated /result.json parity contract (the server OMITS
// commonPrefix). --json now serializes the same payload /result.json serves.
// RED on revert (full result → output contains commonPrefix and is O(n^2)),
// GREEN after (no commonPrefix, O(1) for aligned runs).

/** Build a transcript whose n Bash spans form a single deep chain (each span
 * is the child of the previous one), so a serialized commonPrefix carries the
 * whole nested tree and grows O(n^2). Used to verify --json output is O(n),
 * not O(n^2). */
function nestedTranscript(n: number): string {
  const base = { cwd: "/repo/nested", gitBranch: "main" };
  const ts = (i: number) =>
    `2026-08-20T09:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`;
  const lines: string[] = [
    JSON.stringify({
      parentUuid: null,
      uuid: "u0",
      type: "user",
      message: { role: "user", content: [{ type: "text", text: "run nested bash steps" }] },
      timestamp: ts(0),
      ...base,
    }),
  ];
  let prev = "u0";
  let t = 1;
  for (let i = 0; i < n; i++) {
    const aUuid = `a${i}`;
    const uUuid = `ur${i}`;
    const tuId = `tu${i}`;
    lines.push(
      JSON.stringify({
        parentUuid: prev,
        uuid: aUuid,
        type: "assistant",
        message: { role: "assistant", content: [{ type: "tool_use", id: tuId, name: "Bash", input: { command: `echo step ${i}` } }] },
        timestamp: ts(t),
        ...base,
      }),
    );
    t++;
    lines.push(
      JSON.stringify({
        parentUuid: aUuid,
        uuid: uUuid,
        type: "user",
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: tuId, content: "ok", is_error: false }] },
        timestamp: ts(t),
        ...base,
      }),
    );
    t++;
    prev = uUuid;
  }
  return lines.join("\n");
}

test("--json omits commonPrefix (mirrors /result.json, no quadratic bloat)", () => {
  const n = 40; // a single deep chain of nested Bash spans
  const text = nestedTranscript(n);
  const dir = mkdtempSync(join(tmpdir(), "bisectrun-json-"));
  const failedPath = join(dir, "failed.jsonl");
  const goodPath = join(dir, "good.jsonl");
  try {
    writeFileSync(failedPath, text);
    writeFileSync(goodPath, text);
    const res = runCli([failedPath, goodPath, "--json"]);
    // Identical runs align completely → --json exits 2 (no divergence).
    assert.equal(res.status, 2, `expected exit 2, got ${res.status}; stderr=${res.stderr}`);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.firstDivergence, null);
    assert.equal(parsed.goodDivergence, null);
    // The /result.json-shape payload conveys the matched count via matchedDepth
    // instead of the nested commonPrefix tree.
    assert.equal(parsed.matchedDepth, n);
    assert.ok(!/"commonPrefix"/.test(res.stdout), "--json output must NOT carry the commonPrefix field");
    // With commonPrefix omitted, output is O(1) in the run length, not O(n^2).
    // (On the reverted build, N=40 nested spans serialize to ~1MB+.)
    assert.ok(res.stdout.length < 50_000, `--json output should be small, got ${res.stdout.length} bytes`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// fix-cli-session-id-argument — the CLI argument help used to promise "path
// (or ~/.claude-project id)" while no code resolved an id, so the documented
// input form died with a raw ENOENT naming a file the user never typed.
// resolveSessionId (src/parse-jsonl.ts) now resolves a bare session id
// against ~/.claude/projects/*/, so `bisect-run <session-id> <good>` works.
test("a bare Claude Code session id resolves to ~/.claude/projects/<dir>/<id>.jsonl", () => {
  // Seed a temp HOME with one project dir holding the failed fixture under
  // a session-id filename; os.homedir() honors $HOME on POSIX.
  const home = mkdtempSync(join(tmpdir(), "bisect-run-clihome-"));
  const projectDir = join(home, ".claude", "projects", "-home-alice-myapp");
  mkdirSync(projectDir, { recursive: true });
  const sessionId = "0ea1a2b3-c4d5-4e6f-8a9b-0c1d2e3f4a5b";
  writeFileSync(join(projectDir, `${sessionId}.jsonl`), readFileSync(failedFixture, "utf8"));
  try {
    const res = runCli([sessionId, goodFixture], { ...process.env, HOME: home });
    // The failed fixture diverges from the good fixture: normal headless
    // run, exit 0, first-divergence output — resolved via the session id.
    assert.equal(res.status, 0, `expected exit 0, got ${res.status}; stderr=${res.stderr}`);
    assert.match(res.stdout, /BisectRun — first divergence/);
    assert.match(res.stdout, /matched depth: 1/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("an unresolvable session id keeps the existing ENOENT behavior (no silent guessing)", () => {
  const home = mkdtempSync(join(tmpdir(), "bisect-run-clihome-"));
  try {
    const res = runCli(["no-such-session-id", goodFixture], { ...process.env, HOME: home });
    assert.equal(res.status, 1);
    // The error names the ORIGINAL input, exactly as before the fix.
    assert.match(res.stderr, /no such file or directory/);
    assert.match(res.stderr, /no-such-session-id/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("--help describes the session-id form the CLI actually supports", () => {
  const res = runCli(["--help"]);
  assert.equal(res.status, 0);
  assert.match(res.stdout, /path or Claude Code session id/);
  // The old text promised a "~/.claude-project id" form that never worked.
  assert.doesNotMatch(res.stdout, /~\/\.claude-project id/);
});

// fix-zero-span-run-fabricated-verdict — a transcript that parsed but carries
// no tool_use block used to be compared like any other run: against a real
// reference it produced "First divergence: good run continued past the failed
// run with an extra \"Bash\" step." and exit 0 (with --ui, an empty failed
// pane and that step highlighted), and two such runs aligned cleanly. There is
// no tool call to locate, so the CLI now refuses to compare and exits 1 in
// every mode; the parse layer still accepts chat-only transcripts (v0.5.0).
function chatOnlyTranscript(): string {
  const base = { cwd: "/home/alice/myapp", gitBranch: "main" };
  return [
    JSON.stringify({
      parentUuid: null,
      uuid: "u1-c",
      type: "user",
      message: { role: "user", content: [{ type: "text", text: "Fix the failing test in src/math.ts" }] },
      timestamp: "2026-07-22T09:00:00.000Z",
      ...base,
    }),
    JSON.stringify({
      parentUuid: "u1-c",
      uuid: "a1-c",
      type: "assistant",
      message: { role: "assistant", content: [{ type: "text", text: "Let me think about this approach." }] },
      timestamp: "2026-07-22T09:00:05.000Z",
      ...base,
    }),
  ].join("\n");
}

test("a parsed run with zero tool calls is refused, not reported as a divergence", () => {
  const dir = mkdtempSync(join(tmpdir(), "bisectrun-chatonly-"));
  const failedPath = join(dir, "chat-only.jsonl");
  try {
    writeFileSync(failedPath, chatOnlyTranscript());
    const res = runCli([failedPath, goodFixture]);
    // RED on v0.10.0: exit 0 with a fabricated "good run continued past ...".
    assert.equal(res.status, 1, `expected exit 1, got ${res.status}; stdout=${res.stdout}`);
    assert.match(res.stderr, /no tool calls to compare/);
    assert.match(res.stderr, /the failed run/);
    assert.match(res.stderr, /2 record\(s\) parsed, 0 tool_use spans/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("--json also refuses a zero-span run (no verdict JSON, exit 1)", () => {
  const dir = mkdtempSync(join(tmpdir(), "bisectrun-chatonly-"));
  const failedPath = join(dir, "chat-only.jsonl");
  try {
    writeFileSync(failedPath, chatOnlyTranscript());
    const res = runCli([failedPath, goodFixture, "--json"]);
    assert.equal(res.status, 1, `expected exit 1, got ${res.status}; stdout=${res.stdout}`);
    assert.match(res.stderr, /no tool calls to compare/);
    // No machine-readable verdict is emitted for an input that cannot be compared.
    assert.equal(res.stdout.trim(), "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// fix-zero-record-transcript-clean-verdict — two 0-byte files used to align to
// "Runs align completely — no divergence detected." with exit 0 (--json exit 2),
// a clean verdict from zero data. The empty file now fails the same whole-file
// guard as garbage input.
test("two empty transcripts fail loudly instead of reporting no divergence", () => {
  const dir = mkdtempSync(join(tmpdir(), "bisectrun-empty-"));
  const emptyA = join(dir, "a.jsonl");
  const emptyB = join(dir, "b.jsonl");
  try {
    writeFileSync(emptyA, "");
    writeFileSync(emptyB, "");
    const res = runCli([emptyA, emptyB]);
    // RED on v0.10.0: exit 0, "Runs align completely — no divergence detected."
    assert.equal(res.status, 1, `expected exit 1, got ${res.status}; stdout=${res.stdout}`);
    assert.match(res.stderr, /no parseable transcript records/);
    assert.doesNotMatch(res.stdout, /no divergence detected/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// fix-signature-prompt-normalization — buildRun used to store only the first
// line of the first user prompt sliced to 200 chars before normalizePrompt
// ever saw it, so whitespace-equivalent multi-line prompts compared as
// different tasks while distinct prompts sharing a first line collided. The
// stored prompt is now the full raw first user text; the headless
// signature-mismatch warning still renders one first line truncated to 200
// chars, while --json carries the full prompt values.
function transcriptWithPrompt(prompt: string): string {
  const base = { cwd: "/home/alice/myapp", gitBranch: "main" };
  return [
    JSON.stringify({
      parentUuid: null,
      uuid: "u-prompt",
      type: "user",
      message: { role: "user", content: [{ type: "text", text: prompt }] },
      timestamp: "2026-07-22T09:00:00.000Z",
      ...base,
    }),
    JSON.stringify({
      parentUuid: "u-prompt",
      uuid: "a-prompt",
      type: "assistant",
      message: {
        role: "assistant",
        content: [{ type: "tool_use", id: "toolu_t1", name: "Bash", input: { command: "echo hi" } }],
      },
      timestamp: "2026-07-22T09:00:05.000Z",
      ...base,
    }),
    JSON.stringify({
      parentUuid: "a-prompt",
      uuid: "u-result",
      type: "user",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "toolu_t1", content: "hi", is_error: false }],
      },
      timestamp: "2026-07-22T09:00:06.000Z",
      ...base,
    }),
  ].join("\n");
}

test("signature-mismatch display truncates prompts to one 200-char line, --json keeps the full raw prompt", () => {
  const dir = mkdtempSync(join(tmpdir(), "bisectrun-prompt-"));
  const failedPath = join(dir, "failed-prompt.jsonl");
  const goodPath = join(dir, "good-prompt.jsonl");
  const failedPrompt = `${"F".repeat(230)}\nfailed second line`;
  const goodPrompt = `${"G".repeat(230)}\ngood second line`;
  try {
    writeFileSync(failedPath, transcriptWithPrompt(failedPrompt));
    writeFileSync(goodPath, transcriptWithPrompt(goodPrompt));

    const text = runCli([failedPath, goodPath]);
    assert.equal(text.status, 0, `expected exit 0, got ${text.status}; stderr=${text.stderr}`);
    assert.match(text.stdout, new RegExp(`failed: cwd=/home/alice/myapp branch=main prompt="${"F".repeat(200)}"\\n`));
    assert.match(text.stdout, new RegExp(`good:   cwd=/home/alice/myapp branch=main prompt="${"G".repeat(200)}"\\n`));
    assert.ok(!text.stdout.includes("failed second line"), "headless display must not print the second prompt line");
    assert.ok(!text.stdout.includes("good second line"), "headless display must not print the second prompt line");

    const json = runCli([failedPath, goodPath, "--json"]);
    assert.equal(json.status, 2, `expected exit 2, got ${json.status}; stderr=${json.stderr}`);
    const parsed = JSON.parse(json.stdout);
    assert.equal(parsed.signaturesMatch, false);
    assert.equal(parsed.failed.prompt, failedPrompt);
    assert.equal(parsed.good.prompt, goodPrompt);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("whitespace-equivalent multi-line prompts match while the stored prompts stay raw and full", () => {
  const dir = mkdtempSync(join(tmpdir(), "bisectrun-prompt-"));
  const failedPath = join(dir, "failed-prompt.jsonl");
  const goodPath = join(dir, "good-prompt.jsonl");
  const failedPrompt = "Fix the failing test\nin src/math.ts";
  const goodPrompt = "Fix the failing test in src/math.ts";
  try {
    writeFileSync(failedPath, transcriptWithPrompt(failedPrompt));
    writeFileSync(goodPath, transcriptWithPrompt(goodPrompt));

    const json = runCli([failedPath, goodPath, "--json"]);
    assert.equal(json.status, 2, `expected exit 2, got ${json.status}; stderr=${json.stderr}`);
    const parsed = JSON.parse(json.stdout);
    assert.equal(parsed.signaturesMatch, true);
    assert.equal(parsed.failed.prompt, failedPrompt);
    assert.equal(parsed.good.prompt, goodPrompt);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// fix-jsonl-null-line-tolerant — a line that parses to JSON null used to be
// pushed into the record list unchecked, so buildRun threw a raw TypeError
// before the whole-file guard could emit its diagnostic. Non-object JSON lines
// are now skipped like any other malformed line.
test("a stray JSON null line is skipped while a valid transcript still bisects", () => {
  const dir = mkdtempSync(join(tmpdir(), "bisectrun-null-"));
  const failedPath = join(dir, "failed-with-null.jsonl");
  try {
    writeFileSync(failedPath, `${readFileSync(failedFixture, "utf8").trimEnd()}\nnull\n`);
    const res = runCli([failedPath, goodFixture]);
    assert.equal(res.status, 0, `expected exit 0, got ${res.status}; stderr=${res.stderr}`);
    assert.match(res.stdout, /BisectRun — first divergence/);
    assert.match(res.stdout, /matched depth: 1/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a transcript containing only a JSON null line exits 1 with the clean diagnostic", () => {
  const dir = mkdtempSync(join(tmpdir(), "bisectrun-null-"));
  const onlyNull = join(dir, "only-null.jsonl");
  try {
    writeFileSync(onlyNull, "\nnull\n");
    const res = runCli([onlyNull, goodFixture]);
    assert.equal(res.status, 1, `expected exit 1, got ${res.status}; stdout=${res.stdout}`);
    assert.match(res.stderr, /no parseable transcript records/);
    assert.doesNotMatch(res.stderr, /Cannot read properties of null|TypeError/);
    assert.equal(res.stdout.trim(), "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
