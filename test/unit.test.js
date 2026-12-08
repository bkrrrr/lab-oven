import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse, REST } from "../src/args.js";
import { q, shellLine, duration, age, stripAnsi } from "../src/util.js";
import { describe as describeContainer, leftover, find } from "../src/docker.js";
import { gitFiles } from "../src/pack.js";
import { innerScript, installStep, PLATFORM_FIX, resolveImage } from "../src/run.js";
import { loadProject, projectName } from "../src/config.js";

test("options before the command; the command keeps its own", () => {
	assert.deepEqual(parse(["--image", "playwright", "npm", "test", "--watch"], REST.run), { opts: { image: "playwright" }, args: ["npm", "test", "--watch"] });
	assert.deepEqual(parse(["--get", "/a", "--get=/b", "-e", "A=1", "--", "ls", "-l"], REST.run).opts, { get: ["/a", "/b"], env: ["A=1"] });
	assert.deepEqual(parse(["shop:8080", "npm", "run", "dev"], REST.up).args, ["shop:8080", "npm", "run", "dev"]);
	assert.deepEqual(parse(["shop", "-f", "--tail", "5"]), { opts: { follow: true, tail: "5" }, args: ["shop"] });
	assert.throws(() => parse(["--image"]), /needs a value/);
});

test("quoting survives the oven's shell", () => {
	const nasty = `it's "quoted" $HOME \`x\``;
	assert.equal(execFileSync("sh", ["-c", `printf %s ${q(nasty)}`], { encoding: "utf8" }), nasty);
	assert.equal(shellLine(["npm test && echo ok"]), "npm test && echo ok");
	assert.equal(shellLine(["echo", "a b"]), `'echo' 'a b'`);
});

test("durations and ages", () => {
	assert.equal(duration("10m"), 600);
	assert.equal(duration("90"), 90);
	assert.equal(duration("2h"), 7200);
	assert.throws(() => duration("soon"));
	assert.equal(age(30), "30s");
	assert.equal(age(3 * 3600), "3h");
	assert.equal(stripAnsi("\x1b[32m✓\x1b[39m ok"), "✓ ok");
});

const inspect = (name, labels, state = { Status: "running", Running: true }, image = "node:26-slim") =>
	({ Name: `/${name}`, Created: new Date(Date.now() - 3600_000).toISOString(), Config: { Labels: labels, Image: image }, State: state, RestartCount: 0 });

test("containers are known by their labels", () => {
	const run = describeContainer(inspect("oven-run-abc", { "oven.kind": "run", "oven.started": String(Math.floor(Date.now() / 1000) - 7200), "oven.timeout": "600" }));
	assert.equal(run.kind, "run");
	assert.ok(leftover(run), "a run past its timeout is left over");
	const fresh = describeContainer(inspect("oven-run-new", { "oven.kind": "run", "oven.started": String(Math.floor(Date.now() / 1000)), "oven.timeout": "600" }));
	assert.ok(!leftover(fresh));
	const app = describeContainer(inspect("shop", { "oven.kind": "app", "traefik.http.routers.shop.rule": "Host(`shop.dev.example.com`)" }));
	assert.deepEqual(app.urls, ["https://shop.dev.example.com/"]);
	assert.equal(describeContainer(inspect("traefik-traefik-1", { "com.docker.compose.project": "traefik" }, undefined, "traefik:v3")).kind, "infra");
	const stack = describeContainer(inspect("testenv", { "com.docker.compose.project": "abnamo-dev", "com.docker.compose.service": "testenv" }));
	assert.equal(stack.kind, "stack");
	assert.equal(describeContainer(inspect("fervent_gauss", {}, { Status: "exited", Running: false })).kind, "other");
	assert.equal(find([app, stack, run], "sho").name, "shop");
	assert.throws(() => find([app, run], "nothing"), /no container/);
});

test("a folder goes as git would commit it: uncommitted files too, ignored output not", () => {
	const root = mkdtempSync(join(tmpdir(), "oven-test-"));
	try {
		mkdirSync(join(root, "dist"));
		execFileSync("git", ["init", "-q"], { cwd: root });
		writeFileSync(join(root, "package.json"), "{}");
		writeFileSync(join(root, ".gitignore"), "dist/\n");
		writeFileSync(join(root, "dist", "built.js"), "1");
		writeFileSync(join(root, "new.js"), "uncommitted");
		assert.deepEqual(gitFiles(root).sort(), [".gitignore", "new.js", "package.json"]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("the project config is found upwards; its name without scope", () => {
	const root = mkdtempSync(join(tmpdir(), "oven-test-"));
	try {
		writeFileSync(join(root, "package.json"), JSON.stringify({ name: "@me/shop", oven: { deploy: { stack: "shop" } } }));
		mkdirSync(join(root, "src"));
		const project = loadProject(join(root, "src"));
		assert.equal(project.dir, root);
		assert.equal(project.config.deploy.stack, "shop");
		assert.equal(projectName(root), "shop");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("the container's script: install at the workspace root, then the command in its folder", () => {
	const script = innerScript({ command: "node smoke.js", cwd: "packages/app", installAt: ".", xvfb: true });
	assert.match(script, /^set -e\ncd \/app\/\.\n/);
	assert.ok(script.indexOf("npm ci") < script.indexOf("cd /app/packages/app"));
	assert.match(script, /xvfb-run -a .* sh -c 'node smoke.js'$/);
	assert.equal(installStep("none"), "");
	const sh = spawnSync("sh", ["-n", "-c", script]);
	assert.equal(sh.status, 0, `valid sh: ${sh.stderr}`);
	assert.equal(resolveImage("node", ".", "node:26-slim"), "node:26-slim");
	assert.equal(resolveImage("python:3.13", ".", "node:26-slim"), "python:3.13");
});

test("the server scripts are valid bash; lab-setup knows every step oven setup offers", () => {
	for (const f of ["lab-setup.sh", "make-lab-installer.sh", "install-host.sh", "firstboot.sh"]) {
		const r = spawnSync("bash", ["-n", join("server", f)]);
		assert.equal(r.status, 0, `${f}: ${r.stderr}`);
	}
	const script = readFileSync("server/lab-setup.sh", "utf8");
	for (const step of ["check", "runner", "traefik", "key", "snapshot", "all"]) assert.match(script, new RegExp(`(^|\\s)${step}\\)|STEP" = ${step}`), step);
});

test("detected: the npm workspace (members may be repos of their own), Playwright, Electron", async () => {
	const { detect, findWorkspace, workspaceMembers } = await import("../src/detect.js");
	const root = mkdtempSync(join(tmpdir(), "oven-detect-"));
	try {
		const write = (path, text) => { mkdirSync(join(root, path, ".."), { recursive: true }); writeFileSync(join(root, path), text); };
		write("package.json", JSON.stringify({ private: true, workspaces: ["packages/*", "tools/cli"] }));
		write("package-lock.json", "{}");
		write(".npmrc", "//registry/:_authToken=secret");
		write("packages/app/package.json", JSON.stringify({ devDependencies: { "@playwright/test": "1.0.0", electron: "1.0.0" } }));
		write("packages/app/src/a.js", "");
		write("packages/app/.gitignore", "dist/\n");
		write("packages/app/dist/built.js", "");
		write("packages/lib/package.json", JSON.stringify({ dependencies: {} }));
		write("packages/notes/readme.md", ""); // no package.json: no member
		write("tools/cli/package.json", "{}");
		execFileSync("git", ["init", "-q"], { cwd: join(root, "packages/app") }); // a repo of its own, root outside git
		assert.deepEqual(workspaceMembers(root, ["packages/*", "tools/cli"]).map((m) => m.slice(root.length + 1)), ["packages/app", "packages/lib", "tools/cli"]);
		assert.equal(findWorkspace(join(root, "packages/notes")), null);
		const app = detect(join(root, "packages/app"));
		assert.equal(app.cwd, "packages/app");
		assert.equal(app.playwright && app.electron, true);
		assert.deepEqual(app.files.sort(), ["package-lock.json", "package.json", "packages/app/.gitignore", "packages/app/package.json", "packages/app/src/a.js", "packages/lib/package.json", "tools/cli/package.json"]);
		const lib = detect(join(root, "packages/lib"), { folderOnly: true });
		assert.deepEqual([lib.workspace, lib.cwd, lib.playwright, lib.electron], [null, ".", false, false]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("Electron: no binary at install; a display only where there is none", () => {
	assert.match(installStep("auto", { electron: true }), /ELECTRON_SKIP_BINARY_DOWNLOAD=1/);
	assert.match(installStep("auto"), /npm ci .*\|\| \{ .*npm install/);
	assert.doesNotThrow(() => new Function(PLATFORM_FIX)); // the lockfile fix is valid JavaScript
	const s = innerScript({ command: "npm test", xvfb: "auto" });
	assert.match(s, /if \[ -z "\$DISPLAY" \] && command -v xvfb-run/);
	assert.equal(spawnSync("bash", ["-n", "-c", s]).status, 0);
});

test("oven agent: one block between markers, replaced on the next run, the rest kept", async () => {
	const { agentBlock, writeAgentFiles, START, END } = await import("../src/agent.js");
	const root = mkdtempSync(join(tmpdir(), "oven-agent-"));
	try {
		const block = agentBlock({ domain: "dev.example.com", scripts: { test: "x", "test:smoke": "y", build: "z" }, deploy: true });
		assert.match(block, /oven run npm run test:smoke/);
		assert.doesNotMatch(block, /npm run build/);
		assert.match(block, /oven deploy/);
		assert.match(block, /https:\/\/<name>\.dev\.example\.com/);
		assert.deepEqual(writeAgentFiles(root, block), ["CLAUDE.md"]); // neither file: CLAUDE.md
		writeFileSync(join(root, "AGENTS.md"), "# Agents\n\nOwn text.\n");
		writeFileSync(join(root, "CLAUDE.md"), readFileSync(join(root, "CLAUDE.md"), "utf8") + "\nAfter.\n");
		const newer = agentBlock({ scripts: {} });
		assert.deepEqual(writeAgentFiles(root, newer).sort(), ["AGENTS.md", "CLAUDE.md"]);
		const claude = readFileSync(join(root, "CLAUDE.md"), "utf8");
		assert.equal(claude.split(START).length, 2);
		assert.equal(claude.split(END).length, 2);
		assert.doesNotMatch(claude, /oven deploy/);
		assert.match(claude, /After\./);
		assert.match(readFileSync(join(root, "AGENTS.md"), "utf8"), /^# Agents\n\nOwn text\.\n\n<!-- oven/);
		assert.deepEqual(writeAgentFiles(root, newer), []); // up to date: nothing written
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("oven agent -g: into the global file of each agent installed, none of the others", async () => {
	const { agentBlock, writeGlobalAgentFiles } = await import("../src/agent.js");
	const home = mkdtempSync(join(tmpdir(), "oven-home-"));
	try {
		mkdirSync(join(home, ".claude"));
		mkdirSync(join(home, ".codex"));
		const block = agentBlock({ global: true });
		assert.match(block, /In projects with a package.json/);
		const [written] = writeGlobalAgentFiles(block, home);
		assert.deepEqual(written.map((p) => p.slice(home.length + 1)), [".claude/CLAUDE.md", ".codex/AGENTS.md"]);
		assert.ok(!existsSync(join(home, ".gemini")));
		assert.deepEqual(writeGlobalAgentFiles(block, home)[0], []);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});
