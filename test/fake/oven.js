// Runs oven as a person does, in a home and a project of its own, against test/fake/ssh.
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";

const HERE = import.meta.dirname;
const OVEN = { host: "me@10.0.0.5", domain: "dev.invalid", server: "me@server" };

export function write(dir, files) {
	for (const [path, content] of Object.entries(files)) {
		mkdirSync(dirname(join(dir, path)), { recursive: true });
		writeFileSync(join(dir, path), typeof content === "string" ? content : JSON.stringify(content));
	}
	return dir;
}

/** A folder for one test, removed after it */
export function folder(t, files = {}) {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "oven-test-")));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return write(dir, files);
}

/** docker inspect's entry of a container */
export const container = (name, labels = {}, more = {}) => ({
	Name: `/${name}`, Created: new Date(Date.now() - 3600_000).toISOString(), RestartCount: 0,
	State: { Status: "running", Running: true }, ...more, Config: { Labels: labels, Image: "node:26", ...more.Config }
});
/** The answer to "which containers are there" */
export const listed = (...containers) => ({ match: "docker ps -aq\\); \\[", out: JSON.stringify(containers) });

/**
 * @param {import("node:test").TestContext} t
 * @param {{ files?: object, config?: object | null, rules?: object[], bin?: Record<string, string> }} [setup]
 *   bin: more programs in the PATH, as shell scripts
 */
export function lab(t, { files = { "package.json": { name: "shop" } }, config = OVEN, rules = [], bin = {} } = {}) {
	const root = folder(t), project = write(join(root, "project"), files), home = write(join(root, "home"), { ".keep": "" });
	if (config) write(home, { ".config/lab-oven/config.json": config });
	write(join(root, "bin"), Object.fromEntries(Object.entries(bin).map(([name, script]) => [name, `#!/bin/sh\n${script}\n`])));
	for (const name of Object.keys(bin)) chmodSync(join(root, "bin", name), 0o755);
	const log = join(root, "log"), rulesFile = join(root, "rules.json");
	writeFileSync(rulesFile, JSON.stringify(rules));

	/** @param {string} line  the words after oven, split at spaces; or an array  @returns the exit code, the output and what went over ssh */
	const oven = async (line, { env = {}, cwd = project, answers = [], signal } = {}) => {
		rmSync(log, { force: true });
		const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(OVEN_|DEV_IMAGE|XDG_|GH_TOKEN|GITHUB_TOKEN|NODE_TEST)/.test(key)));
		const child = spawn(process.execPath, [join(HERE, "../../bin/oven.js"), ...(Array.isArray(line) ? line : line.split(" ").filter(Boolean))], {
			cwd, env: { ...clean, HOME: home, FAKE_LOG: log, FAKE_RULES: rulesFile, PATH: [join(root, "bin"), HERE, process.env.PATH].join(delimiter), ...env }
		});
		let out = "";
		const left = [...answers];
		child.stdout.on("data", (text) => {
			out += text;
			if (/: $/.test(String(text)) && left.length) child.stdin.write(`${left.shift()}\n`);
		});
		child.stderr.on("data", (text) => { out += text; if (signal && /while it runs/.test(out)) child.kill(signal); });
		if (!answers.length) child.stdin.end();
		const code = await new Promise((done) => child.on("close", done));
		const sent = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((entry) => JSON.parse(entry)) : [];
		return { code, out, sent, scripts: sent.map(({ script }) => script).join("\n---\n") };
	};
	return { oven, project, home, root };
}
