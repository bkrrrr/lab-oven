// oven agent: tells the project's coding agents about oven. The block goes into CLAUDE.md and AGENTS.md (the
// ones that exist; CLAUDE.md when neither does) between two markers, so running it again only replaces that
// block: a newer oven updates its text, the rest of the file stays as it is. -g: a general block for every
// project, in the global file of each agent installed here.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";

export const START = "<!-- oven: written by `oven agent`, run it again to update -->";
export const END = "<!-- /oven -->";

/**
 * The instructions for one project.
 * @param {{domain?: string, scripts?: Record<string, string>, deploy?: boolean}} project
 */
export function agentBlock({ domain, scripts = {}, deploy = false, global = false } = {}) {
	const tests = Object.keys(scripts).filter((s) => s !== "test" && /^(test|e2e)/.test(s));
	const at = domain ? `https://<name>.${domain}` : "https://<name>.<domain>";
	return [
		START,
		"## Oven",
		...(global
			? ["In projects with a package.json, run tests and servers with oven, not on this machine. oven sends the",
				"project (uncommitted changes too) to a fresh container on the oven and keeps the exit code: do not redirect its output or echo $?."]
			: ["Run tests and servers with oven, not here. oven sends this project (uncommitted changes too) to a fresh",
				"container on the oven and keeps the exit code: do not redirect its output or echo $?."]),
		"- `oven run --brief npm test`, `oven run --brief npm run <script>`: npm on the oven. --brief prints the summary and each failure; the full output goes to the file named on its last line (.oven/runs/<id>/output.log)",
		"- Add `--docker` only when the run starts containers itself. Leave `--timeout` out (60m is right). A run of minutes: in the background, and read its report when it ends.",
		"- A test framework's own report comes back here too (Playwright: test-results/results.json): read it for the details of a failure.",
		...tests.map((s) => `- \`oven run --brief npm run ${s}\``),
		`- \`oven up <name>[:port] -- <command>\`: an app at ${at}, returns once it listens; \`oven down <name>\` removes it`,
		`- \`oven run --expose <name>[:port] -- <command>\`: a server inside a run at ${at} while it runs`,
		...(deploy ? ["- `oven deploy`: this project's compose stack on the oven"] : []),
		"- `oven logs <name>`, `oven debug <name>` when something is wrong; `oven status`, `oven clean`",
		"Apps listen on 0.0.0.0 and $PORT. A test that needs a server starts it itself (Playwright's webServer).",
		END
	].join("\n");
}

/** The block in place of the old one, or appended. */
export function withBlock(text, block) {
	const start = text.indexOf(START.slice(0, 10)), end = text.indexOf(END);
	if (start >= 0 && end > start) return text.slice(0, start) + block + text.slice(end + END.length);
	return text.trimEnd() + (text.trim() ? "\n\n" : "") + block + "\n";
}

/** Writes the block into the project's agent files; returns the files written. */
export function writeAgentFiles(dir, block) {
	const files = ["CLAUDE.md", "AGENTS.md"].filter((f) => existsSync(join(dir, f)));
	if (!files.length) files.push("CLAUDE.md");
	const written = [];
	for (const f of files) {
		const path = join(dir, f);
		const before = existsSync(path) ? readFileSync(path, "utf8") : "";
		const after = withBlock(before, block);
		if (after !== before) { writeFileSync(path, after); written.push(f); }
	}
	return written;
}

/** The global instruction files of the agents on this machine: an agent's folder must exist. */
export const GLOBAL_FILES = [".claude/CLAUDE.md", ".codex/AGENTS.md", ".gemini/GEMINI.md"];

/** Writes the block into the global files of the agents installed here; returns [written, found]. */
export function writeGlobalAgentFiles(block, home = homedir()) {
	const found = GLOBAL_FILES.map((f) => join(home, f)).filter((p) => existsSync(dirname(p)));
	const written = [];
	for (const path of found) {
		const before = existsSync(path) ? readFileSync(path, "utf8") : "";
		const after = withBlock(before, block);
		if (after !== before) { writeFileSync(path, after); written.push(path); }
	}
	return [written, found];
}
