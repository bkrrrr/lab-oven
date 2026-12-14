// oven run --brief: the report an agent reads, from recorded output (test/fixtures/brief: Playwright's list and
// github reporters, node --test's TAP, a webServer that did not start, plain npm).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { brief } from "../src/brief.js";
import { attachScript } from "../src/run.js";

const fixture = (name) => readFileSync(new URL(`fixtures/brief/${name}`, import.meta.url), "utf8");
const LOG = "/work/app/.oven/runs/abc123/output.log";
const bytes = (s) => Buffer.byteLength(s);
const failuresShown = (report) => report.split("\n").filter((l) => /^\d+\) /.test(l)).length;

test("a passing run: its summary and the exit code with the log file, nothing else", () => {
	const report = brief(fixture("pw-pass.txt"), { exitCode: 0, logFile: LOG });
	assert.equal(report, `tests: 3 passed (42.1s)\noven › exit 0 · full log: ${LOG}`);
});

test("everything fails: summary, each failure once with its location, the stack and the annotations gone, bounded", () => {
	const report = brief(fixture("pw-all-fail.txt"), { exitCode: 1, logFile: LOG });
	assert.ok(bytes(report) <= 30_000, `report is ${bytes(report)} bytes`);
	assert.match(report, /^tests: 40 failed · 0 passed \(3\.1m\)$/m);
	assert.match(report, /^40 failures:$/m);
	assert.match(report, /^1\) \[launchpad\] › tests\/order-1\.spec\.mjs:11:5 › orders › row 1 shows the total$/m);
	assert.match(report, /^   at tests\/order-1\.spec\.mjs:11:5$/m);
	assert.match(report, /^   Error: expect\(locator\)\.toHaveText\(expected\) failed$/m);
	assert.doesNotMatch(report, /::error|%0A|%3A|node_modules/);
	// every shown failure has one location (the frames of the test's own file, not the runner's)
	assert.equal(report.split("\n").filter((l) => l.startsWith("   at ")).length, failuresShown(report));
	// the cut says how many, and where the rest is
	const shown = failuresShown(report);
	assert.ok(shown > 5 && shown < 40, `${shown} shown`);
	assert.match(report, new RegExp(`^… ${40 - shown} more failures cut \\(12 KB of failures shown\\): the full output is in ${LOG.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}$`, "m"));
	assert.equal(report.split("\n").at(-1), `oven › exit 1 · full log: ${LOG}`);
});

test("a run that did not start its server: the error outside the tests, and the last lines", () => {
	const report = brief(fixture("pw-webserver.txt"), { exitCode: 1, logFile: LOG });
	assert.match(report, /^errors outside the tests:$/m);
	assert.match(report, /^   Error: Process from config\.webServer was not able to start\. Exit code: 1$/m);
	assert.match(report, /^the last 40 lines:$/m);
	assert.ok(bytes(report) < 12_000, `report is ${bytes(report)} bytes`);
	assert.equal(report.split("\n").at(-1), `oven › exit 1 · full log: ${LOG}`);
});

test("the error among the last lines is not repeated above them", () => {
	// the error is among the last 40 lines: the last lines show it, and the errors section does not repeat it
	const lines = Array.from({ length: 45 }, (_, i) => `line ${i}`).concat("Error: crashed before any test", "flushed after it");
	const report = brief(lines.join("\n"), { exitCode: 1, logFile: LOG });
	assert.doesNotMatch(report, /^errors outside the tests:$/m);
	assert.match(report, /Error: crashed before any test/);
});

test("node --test: the summary and each failing test with its error and location; suites are not failures", () => {
	const report = brief(fixture("node-tap-fail.txt"), { exitCode: 1, logFile: LOG });
	assert.equal(report.split("\n")[0], "tests: 4 · pass 2 · fail 1 · cancelled 0 · skipped 0 · todo 0");
	assert.match(report, /^1 failure:$/m);
	assert.match(report, /^1\) the install retries once on a network error$/m);
	assert.match(report, /^   at test\/unit\.test\.js:300:1$/m);
	assert.match(report, /^   the install did not retry$/m);
	assert.doesNotMatch(report, /subtest failed|the last \d+ lines/);
});

test("node --test's real output, recorded on the oven: the summary of the spec report, nothing else", () => {
	const report = brief(fixture("node-spec-pass.txt"), { exitCode: 0, logFile: LOG });
	assert.equal(report, `tests: 35 · pass 35 · fail 0 · cancelled 0 · skipped 0 · todo 0\noven › exit 0 · full log: ${LOG}`);
});

test("node --test's spec report of failures: each failing test, a suite is not one, the stack frames gone", () => {
	const report = brief(fixture("node-spec-fail.txt"), { exitCode: 1, logFile: LOG });
	assert.match(report, /^tests: 4 · pass 2 · fail 2 · cancelled 0 · skipped 0 · todo 0$/m);
	assert.match(report, /^2 failures:$/m);
	assert.match(report, /^1\) reads a symlink$/m);
	assert.match(report, /^   at test\/pack\.test\.js:12:1$/m);
	assert.match(report, /^   AssertionError \[ERR_ASSERTION\]: Expected values to be strictly equal:$/m);
	assert.match(report, /^2\) retries once$/m);
	assert.match(report, /^   Error: connect ECONNREFUSED 127\.0\.0\.1:8080$/m);
	assert.doesNotMatch(report, /node:|TestContext|parse \(|suite/);
});

test("plain npm failing: no test summary, so the last lines and the exit code", () => {
	const report = brief(fixture("npm-fail.txt"), { exitCode: 1, logFile: LOG });
	assert.match(report, /^the last 40 lines:$/m);
	assert.match(report, /^npm error command sh -c node --test$/m);
	assert.doesNotMatch(report, /^tests:/m);
});

test("no output: only the exit code and the log file", () => {
	assert.equal(brief("", { exitCode: 0, logFile: LOG }), `oven › exit 0 · full log: ${LOG}`);
});

test("an annotation without a title: its first message line is the title", () => {
	const report = brief("::error file=a.mjs,line=3::Error: boom%0A    at /x/a.mjs:3:1", { exitCode: 1, logFile: LOG });
	assert.match(report, /^1\) Error: boom$/m);
	assert.match(report, /^   at a\.mjs:3$/m);
});

test("--brief runs: the captured output's merged stream (the run's stderr with its stdout)", () => {
	assert.match(attachScript("oven-run-x", { remove: "", keep: false, merge: true }), /docker start -a oven-run-x 2>&1; c=\$\?/);
	assert.doesNotMatch(attachScript("oven-run-x", { remove: "", keep: false }), /2>&1; c=/);
});
