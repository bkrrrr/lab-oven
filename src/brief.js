// oven run --brief: what a coding agent reads of a run. The whole output is in the run's log file; on stdout come
// the test summary (Playwright, node --test), each failure (title, where, its first error lines) without the
// ::error annotations and the repeated stack frames, the errors outside the tests, and a last line with the exit
// code and the log file. Bounded: the failures are cut at BUDGET bytes however many there are, and say how many.
// A run that is no test run (npm, a build, a server that did not start) shows its last lines instead.

/** Bytes of failures at most: with the last lines and the errors outside the tests, the report stays under ~25 KB. */
export const BUDGET = 12_000;
const TAIL = 40; // the last lines, for a run that is no test run, or failed with no failure to show
const LINE = 200; // characters per line
const ERRORS = 8; // error lines per failure

const bytes = (s) => Buffer.byteLength(s);
const clip = (s, n = LINE) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
// GitHub's escaping, as Playwright's github reporter writes it (%25 last: it is the escape character)
const unescape = (s) => s.replace(/%0A/g, "\n").replace(/%0D/g, "\r").replace(/%2C/g, ",").replace(/%3A/g, ":").replace(/%25/g, "%");
const isFrame = (line) => /^\s*at\s/.test(line);
// the container's /app is the project's folder here; a file:// URL is a path
const inProject = (path) => path.replace(/^file:\/\//, "").replace(/^\/app\//, "");

const ANNOTATION = /^::error(?: ([^:]*))?::(.*)$/;
const HEADER = /^ {2}(\d+)\) (.+?)(?:\s+─+)?\s*$/; // Playwright's list reporter: "  1) [chromium] › a.spec.ts:5:1 › title ───"
const PW_SUMMARY = /^\s*(\d+) (passed|failed|flaky|skipped|did not run|interrupted|errors?)(?: \(.*\))?\s*$/;
const TAP_SUMMARY = /^(?:# |ℹ )(tests|pass|fail|skipped|todo|cancelled|suites) (\d+)\s*$/; // node --test: TAP, or the spec reporter's "ℹ"
const NOT_OK = /^(\s*)not ok \d+ - (.*)$/;
const TOP_ERROR = /^(\w*Error|Timed out)\b/; // at the start of a line: outside the tests (Playwright's indents its own)

/**
 * The report of a run.
 * @param {string} text  the run's whole output (no colours)
 * @param {{ exitCode: number, logFile: string }} run
 * @returns {string}
 */
export function brief(text, { exitCode, logFile }) {
	const lines = text.split("\n");
	while (lines.length && !lines.at(-1).trim()) lines.pop();
	// the framework's own failure list first: annotations (CI), node --test's TAP or spec report, Playwright's list
	const failures = [fromAnnotations(lines), fromTap(lines), fromSpec(lines), fromListing(lines)].find((f) => f.length) ?? [];
	const summary = summaryOf(lines);
	const testRun = Boolean(summary || failures.length);
	const out = [];
	if (summary) out.push(summary);

	const blocks = failures.map((f, i) => failureBlock(f, i + 1));
	const shown = [];
	let used = 0;
	for (const b of blocks) {
		if (used + bytes(b) > BUDGET) break;
		shown.push(b);
		used += bytes(b);
	}
	if (blocks.length) {
		out.push(`${blocks.length} failure${blocks.length > 1 ? "s" : ""}:`, ...shown);
		if (shown.length < blocks.length) {
			const cut = blocks.length - shown.length;
			out.push(`… ${cut} more failure${cut > 1 ? "s" : ""} cut (${BUDGET / 1000} KB of failures shown): the full output is in ${logFile}`);
		}
	}

	// the last lines, when the run is no test run (or failed with no failure to show); an error among them is not
	// repeated above them
	const showTail = !testRun || (!failures.length && exitCode !== 0);
	const above = showTail ? lines.slice(0, Math.max(0, lines.length - TAIL)) : lines;
	const errors = topLevelErrors(above);
	if (errors.length) out.push("errors outside the tests:", ...errors);
	if (showTail) {
		const rest = lines.filter((l) => !l.startsWith("::")).slice(-TAIL);
		if (rest.length) out.push(`the last ${rest.length} lines:`, ...rest.map((l) => clip(l)));
	}
	out.push(`oven › exit ${exitCode} · full log: ${logFile}`);
	return out.join("\n");
}

/** Playwright's summary ("9 passed (1.5m) · 3 failed") or node --test's ("tests 12 · pass 9 · fail 3"), or "". */
export function summaryOf(lines) {
	const pw = new Map();
	const tap = new Map();
	for (const line of lines) {
		const p = PW_SUMMARY.exec(line);
		if (p) pw.set(p[2], line.trim());
		const t = TAP_SUMMARY.exec(line);
		if (t) tap.set(t[1], t[2]);
	}
	if (pw.size) return `tests: ${[...pw.values()].join(" · ")}`;
	if (tap.size) return `tests: ${tap.get("tests") ?? "?"} · ${[...tap].filter(([k]) => k !== "tests" && k !== "suites").map(([k, v]) => `${k} ${v}`).join(" · ")}`;
	return "";
}

/** Playwright's ::error annotations (the github reporter, on CI): one failure each, with its file and line. */
export function fromAnnotations(lines) {
	const out = [];
	for (const line of lines) {
		const m = ANNOTATION.exec(line);
		if (!m) continue;
		const props = Object.fromEntries((m[1] ?? "").split(",").filter((p) => p.includes("=")).map((p) => {
			const i = p.indexOf("=");
			return [p.slice(0, i), unescape(p.slice(i + 1))];
		}));
		const { location, rest } = split(unescape(m[2]).split("\n"));
		// the test's own place (its file, line and column), else where it failed
		// without a title, the first line of the message is the title
		const first = rest.findIndex((l) => l.trim());
		const title = props.title ?? rest[first] ?? "";
		const at = props.file ? [props.file, props.line, props.col].filter(Boolean).join(":") : location;
		out.push({ title, location: inProject(at), lines: props.title ? rest : rest.filter((_, k) => k !== first) });
	}
	return out;
}

/** node --test's TAP: each "not ok" with its YAML block (error, location). Suites are not failures of their own. */
export function fromTap(lines) {
	const out = [];
	for (let i = 0; i < lines.length; i++) {
		const m = NOT_OK.exec(lines[i]);
		if (!m) continue;
		const yaml = {};
		let j = i + 1;
		for (; j < lines.length && !/^\s*\.\.\.\s*$/.test(lines[j]) && !NOT_OK.test(lines[j]); j++) {
			const kv = /^(\s+)(error|location|type): (.*)$/.exec(lines[j]);
			if (!kv) continue;
			const indent = kv[1].length;
			let value = kv[3];
			if (/^\|-?$/.test(value)) { // a block scalar: the more indented lines below
				const block = [];
				for (let k = j + 1; k < lines.length && lines[k].search(/\S/) > indent; k++) block.push(lines[k].trim());
				value = block.join("\n");
			} else value = value.replace(/^'(.*)'$/, "$1").replace(/''/g, "'");
			yaml[kv[2]] = value;
		}
		if (yaml.type === "suite") continue;
		out.push({ title: m[2], location: inProject(yaml.location ?? ""), lines: (yaml.error ?? "").split("\n") });
	}
	return out;
}

/** node --test's spec reporter: the "✖ failing tests:" section, each "test at file:line:col" with its "✖ title" below. */
export function fromSpec(lines) {
	const start = lines.indexOf("✖ failing tests:");
	if (start < 0) return [];
	const out = [];
	let where = "";
	let current = null;
	const close = () => {
		if (current) out.push({ ...current, lines: split(current.lines).rest.filter((l) => l.trim()) });
		current = null;
	};
	for (const line of lines.slice(start + 1)) {
		if (/^ℹ /.test(line)) break;
		const at = /^(test|suite) at (.*)$/.exec(line);
		if (at) { close(); where = at[1] === "test" ? inProject(at[2]) : null; continue; }
		const title = /^✖ (.*?)(?: \([\d.]+ms\))?$/.exec(line);
		if (title) { close(); current = where ? { title: title[1], location: where, lines: [] } : null; continue; }
		if (current) current.lines.push(line.replace(/^  /, ""));
	}
	close();
	return out;
}

/** Playwright's list reporter (no annotations): each "  1) title" with the lines below it, up to the next one. */
export function fromListing(lines) {
	const out = [];
	for (let i = 0; i < lines.length; i++) {
		const m = HEADER.exec(lines[i]);
		if (!m) continue;
		let j = i + 1;
		while (j < lines.length && !HEADER.test(lines[j]) && !PW_SUMMARY.test(lines[j])) j++;
		const { location, rest } = split(lines.slice(i + 1, j));
		const place = /(\S+?:\d+:\d+)/.exec(m[2]); // the test's own file:line:col is in its title
		out.push({ title: m[2], location: place ? place[1] : location, lines: rest });
		i = j - 1;
	}
	return out;
}

/** The stack frames out of some lines: the first frame that is not a dependency (where it failed), the rest dropped. */
function split(lines) {
	let location = "";
	const rest = [];
	for (const line of lines) {
		if (!isFrame(line)) { rest.push(line); continue; }
		const frame = inProject(line.trim().replace(/^at\s+/, "").replace(/^.*\((.*)\)$/, "$1"));
		if (!location && !/node_modules|node:internal/.test(frame)) location = frame;
	}
	return { location, rest };
}

/**
 * Errors outside the tests (a webServer that did not start, a crash before the tests): up to three, each with the
 * indented lines under it (at most three); what is not indented is another line of the run.
 */
function topLevelErrors(lines) {
	const out = [];
	let blocks = 0;
	for (let i = 0; i < lines.length && blocks < 3; i++) {
		if (!TOP_ERROR.test(lines[i])) continue;
		blocks++;
		out.push(`   ${clip(lines[i])}`);
		for (let k = i + 1; k < lines.length && k <= i + 3 && /^\s+\S/.test(lines[k]); k++) if (!isFrame(lines[k])) out.push(`   ${clip(lines[k])}`);
	}
	return out;
}

function failureBlock(f, n) {
	const rest = f.lines.map((l) => l.replace(/\s+$/, "")).filter((l) => l.trim() && !/^\s*\d* ?\|/.test(l)); // no code frames
	const errors = rest.slice(0, ERRORS).map((l) => `   ${clip(l)}`);
	if (rest.length > ERRORS) errors.push(`   … ${rest.length - ERRORS} more lines`);
	return [`${n}) ${clip(f.title, 300)}`, ...(f.location ? [`   at ${clip(f.location)}`] : []), ...errors].join("\n");
}
