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
import { attachScript, busyNote, DOCKER, innerScript, installStep, nameAndPort, parseBusy, PLATFORM_FIX, resolveImage, traefikLabels, WRAP } from "../src/run.js";
import { loadProject, projectName } from "../src/config.js";
import { answered } from "../src/commands.js";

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
	assert.doesNotMatch(script, /install -d -m 7[57]5 \/opt\/lab|chmod 7[57]5 \/opt\/lab(\s|$)/m, "/opt/lab stays private (700): check runs without sudo");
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
		// in the workspace: another member's Electron is in the same node_modules (tests here may start it)
		const sibling = detect(join(root, "packages/lib"));
		assert.deepEqual([sibling.cwd, sibling.playwright, sibling.electron], ["packages/lib", false, true]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a repo that is a workspace of its own inside a bigger one: the one installed here, its files once", async () => {
	const { detect } = await import("../src/detect.js");
	const root = mkdtempSync(join(tmpdir(), "oven-nested-"));
	try {
		const write = (path, text = "{}") => { mkdirSync(join(root, path, ".."), { recursive: true }); writeFileSync(join(root, path), text); };
		write("package.json", JSON.stringify({ private: true, workspaces: ["packages/*", "packages/repo/core"] }));
		write("packages/lib/package.json");
		write("packages/repo/package.json", JSON.stringify({ private: true, workspaces: ["core", "ui"] }));
		write("packages/repo/core/package.json");
		write("packages/repo/core/index.js", "");
		write("packages/repo/ui/package.json");
		execFileSync("git", ["init", "-q"], { cwd: join(root, "packages/repo") });
		assert.equal(detect(join(root, "packages/repo/core")).workspace, join(root, "packages/repo"), "none installed: the nearest");
		mkdirSync(join(root, "node_modules"));
		const outer = detect(join(root, "packages/repo/core"));
		assert.equal(outer.workspace, root, "installed at the outer root: that one");
		assert.equal(outer.cwd, "packages/repo/core");
		assert.equal(outer.files.filter((f) => f === "packages/repo/core/index.js").length, 1);
		assert.ok(outer.files.includes("packages/lib/package.json"));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a workspace root's command (npm test -w test): its members' Playwright and Electron count", async () => {
	const { detect } = await import("../src/detect.js");
	const root = mkdtempSync(join(tmpdir(), "oven-members-"));
	try {
		const write = (path, pkg = {}) => { mkdirSync(join(root, path, ".."), { recursive: true }); writeFileSync(join(root, path), JSON.stringify(pkg)); };
		write("package.json", { private: true, workspaces: ["core", "test", "desktop"] });
		write("core/package.json");
		write("test/package.json", { devDependencies: { "@playwright/test": "1.64.1" } });
		write("desktop/package.json", { devDependencies: { electron: "41.0.0", "@ui5/cli": "4.0.0" } });
		const at = detect(root, { folderOnly: true });
		assert.equal(at.playwright, true);
		assert.equal(at.electron, true);
		assert.equal(at.ui5, true);
		assert.equal(detect(join(root, "core"), { folderOnly: true }).ui5, false);
		assert.equal(detect(join(root, "core"), { folderOnly: true }).playwright, false, "a member: its own only");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("Electron: no binary at install; a display only where there is none", () => {
	assert.match(installStep("auto", { electron: true }), /ELECTRON_SKIP_BINARY_DOWNLOAD=1/);
	assert.match(installStep("auto"), /npm ci .*\|\| \{ .*npm install/);
	assert.match(installStep("auto"), /npm ci --prefer-offline --no-audit/);
	assert.doesNotThrow(() => new Function(PLATFORM_FIX)); // the lockfile fix is valid JavaScript
	const s = innerScript({ command: "npm test", xvfb: "auto" });
	assert.match(s, /if \[ -z "\$DISPLAY" \] && command -v xvfb-run/);
	assert.equal(spawnSync("bash", ["-n", "-c", s]).status, 0);
	const electron = innerScript({ command: "npm test", electron: true });
	assert.match(electron, /command -v python3 .*else\n\s*command -v unzip/, "an image without Python");
	assert.match(electron, /-name "electron-v\$v-linux-x64\.zip"/, "the cache keeps the versions before");
	assert.equal(spawnSync("bash", ["-n", "-c", electron]).status, 0);
});

test("oven agent: one block between markers, replaced on the next run, the rest kept", async () => {
	const { agentBlock, writeAgentFiles, START, END } = await import("../src/agent.js");
	const root = mkdtempSync(join(tmpdir(), "oven-agent-"));
	try {
		const block = agentBlock({ domain: "dev.example.com", scripts: { test: "x", "test:smoke": "y", build: "z" }, deploy: true });
		assert.match(block, /oven run --brief npm run test:smoke/);
		assert.doesNotMatch(block, /npm run build/);
		assert.match(block, /do not redirect its output or echo \$\?/); // the exit code is oven's, on the last line
		assert.match(block, /\.oven\/runs\/<id>\/output\.log/); // where the full output is
		assert.match(block, /test-results\/results\.json/); // a framework's own report comes back here
		assert.match(block, /Add `--docker` only when the run starts containers itself/);
		assert.match(block, /in the background/);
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
		assert.match(block, /oven run --brief npm test/);
		const [written] = writeGlobalAgentFiles(block, home);
		assert.deepEqual(written.map((p) => p.slice(home.length + 1)), [".claude/CLAUDE.md", ".codex/AGENTS.md"]);
		assert.ok(!existsSync(join(home, ".gemini")));
		assert.deepEqual(writeGlobalAgentFiles(block, home)[0], []);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

// A fake docker for the run's scripts: `start -a` runs for $RUN seconds, every call is written to $LOG.
function fakeDocker() {
	const dir = mkdtempSync(join(tmpdir(), "oven-docker-"));
	writeFileSync(join(dir, "docker"), '#!/bin/sh\necho "$*" >>"$LOG"\n[ "$1" = start ] && { sleep "$RUN"; exit 7; }\nexit 0\n', { mode: 0o755 });
	return dir;
}

test("a run ends with its oven run here: the watcher removes it when the session's input ends first", async () => {
	const bin = fakeDocker();
	const log = join(bin, "log");
	const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, LOG: log };
	const name = `oven-run-t${process.pid}`;
	const { spawn } = await import("node:child_process");
	const closed = (child) => new Promise((done) => child.on("close", (code) => done(code)));
	try {
		// over: the exit code is the run's, the input closes afterwards, nothing removed by the watcher
		const over = spawn("bash", ["-c", attachScript(name, { remove: "", keep: false })], { env: { ...env, RUN: "0.2" }, stdio: ["pipe", "ignore", "inherit"] });
		assert.equal(await closed(over), 7);
		over.stdin.end();
		await new Promise((r) => setTimeout(r, 300));
		assert.doesNotMatch(readFileSync(log, "utf8"), /rm -fv/);
		// gone: the input ends while it runs (the oven run here killed): removed
		const gone = spawn("bash", ["-c", attachScript(name, { remove: "", keep: false })], { env: { ...env, RUN: "2" }, stdio: ["pipe", "ignore", "inherit"] });
		await new Promise((r) => setTimeout(r, 300));
		gone.stdin.end();
		await new Promise((r) => setTimeout(r, 300));
		assert.match(readFileSync(log, "utf8"), new RegExp(`rm -fv ${name}`));
		await closed(gone);
		assert.match(attachScript(name, { remove: "", keep: true }), /docker stop -t 5/);
	} finally {
		rmSync(bin, { recursive: true, force: true });
	}
});

test("how busy the oven is; --expose's name and port", () => {
	assert.deepEqual(parseBusy("x\n##busy 2 3.40 4\n"), { runs: 2, load: 3.4, cpus: 4 });
	assert.equal(busyNote({ runs: 0, load: 0.4, cpus: 4 }), "");
	assert.match(busyNote({ runs: 2, load: 3.4, cpus: 4 }), /busy \(2 other runs, load 3\.4 on 4 CPUs\)/);
	assert.match(busyNote({ runs: 0, load: 3, cpus: 4 }), /busy \(load 3\.0 on 4 CPUs\)/);
	assert.deepEqual(nameAndPort("site:8080"), { name: "site", port: "8080" });
	assert.deepEqual(nameAndPort("site"), { name: "site", port: "3000" });
	assert.equal(nameAndPort("Site!"), null);
	assert.equal(traefikLabels("site", "dev.example.com", "8080")["traefik.http.routers.site.rule"], "Host(`site.dev.example.com`)");
});

test("the install tries once more on a network error, and npm install when the lockfile is out of step", () => {
	const dir = mkdtempSync(join(tmpdir(), "oven-install-"));
	try {
		writeFileSync(join(dir, "package-lock.json"), "{}");
		const n = join(dir, "n");
		// a fake npm: ci fails with a network error the first time
		writeFileSync(join(dir, "npm"), `#!/bin/sh\nc=$(cat ${n} 2>/dev/null || echo 0); echo $((c+1)) > ${n}\nif [ "$1" = ci ] && [ "$c" = 0 ]; then echo "npm error code ECONNRESET" >&2; exit 1; fi\necho "npm $1"\n`, { mode: 0o755 });
		writeFileSync(join(dir, "node"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
		const r = spawnSync("sh", ["-c", installStep("auto")], { cwd: dir, encoding: "utf8", env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
		assert.equal(r.status, 0, r.stderr);
		assert.match(r.stderr, /a network error, once more/);
		assert.equal(readFileSync(n, "utf8").trim(), "2");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a failed install stops the run; a version npm's cache does not know yet is asked of the registry", () => {
	const dir = mkdtempSync(join(tmpdir(), "oven-install-"));
	try {
		writeFileSync(join(dir, "package.json"), "{}");
		const calls = join(dir, "calls");
		const run = (npm, lock) => {
			writeFileSync(join(dir, "npm"), `#!/bin/sh\necho "$*" >> ${calls}\n${npm}\n`, { mode: 0o755 });
			rmSync(calls, { force: true });
			if (lock) writeFileSync(join(dir, "package-lock.json"), "{}"); else rmSync(join(dir, "package-lock.json"), { force: true });
			const r = spawnSync("sh", ["-c", `set -e\n${installStep("auto")}\necho AFTER`], { cwd: dir, encoding: "utf8", env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
			return { ...r, calls: readFileSync(calls, "utf8").trim().split("\n") };
		};
		for (const lock of [false, true]) {
			const failed = run(`echo "npm error code E404" >&2; exit 1`, lock);
			assert.notEqual(failed.status, 0, `lockfile ${lock}: a failed install must stop the run`);
			assert.match(failed.stderr, /the install failed/);
			assert.doesNotMatch(failed.stdout, /AFTER/);
		}
		// fails with ETARGET as long as it prefers its cache
		const online = run(`case "$*" in *--prefer-online*) exit 0;; esac; echo "npm error code ETARGET" >&2; exit 1`, false);
		assert.equal(online.status, 0, online.stderr);
		assert.match(online.stderr, /newer than the npm cache knows, asking the registry/);
		assert.match(online.calls.at(-1), /^install --prefer-online/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("the network watchdog: reconnect first, then reboot, at most twice a day, never right after a boot", () => {
	const dir = mkdtempSync(join(tmpdir(), "oven-watchdog-"));
	try {
		const script = spawnSync("bash", ["server/lab-setup.sh"], { env: { ...process.env, LAB_ONLY: "watchdog-script" }, encoding: "utf8" }).stdout;
		writeFileSync(join(dir, "watchdog.sh"), script);
		const bin = join(dir, "bin");
		mkdirSync(bin);
		const fake = (name, body) => writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
		fake("ip", `case "$*" in "route show default") echo "default via 10.0.0.1 dev wlan0 proto dhcp";; *) echo "$*" >> ${dir}/ip.log;; esac`);
		fake("ping", `[ -f ${dir}/up ]`);
		fake("timeout", "exit 1");
		fake("logger", "exit 0");
		fake("sleep", "exit 0");
		fake("nmcli", "exit 1"); // NetworkManager does not know the device: ip link down/up
		writeFileSync(join(dir, "uptime"), "5000.0 1.0");
		const env = {
			...process.env, PATH: `${bin}:${process.env.PATH}`, LAB_WATCHDOG_STATE: join(dir, "state"), LAB_WATCHDOG_RUN: join(dir, "run"),
			LAB_WATCHDOG_UPTIME: join(dir, "uptime"), LAB_WATCHDOG_WAIT: "0", LAB_WATCHDOG_REBOOT: `touch ${dir}/rebooted`
		};
		const check = () => {
			rmSync(join(dir, "rebooted"), { force: true });
			const r = spawnSync("bash", [join(dir, "watchdog.sh")], { env, encoding: "utf8" });
			assert.equal(r.status, 0, r.stderr);
			return { out: r.stdout, rebooted: existsSync(join(dir, "rebooted")) };
		};
		writeFileSync(join(dir, "up"), "");
		assert.deepEqual(check(), { out: "", rebooted: false });
		rmSync(join(dir, "up"));
		let c = check();
		assert.match(c.out, /check 1 in a row/);
		assert.match(c.out, /reconnecting wlan0/);
		assert.match(readFileSync(join(dir, "ip.log"), "utf8"), /link set wlan0 down\nlink set wlan0 up/);
		assert.equal(c.rebooted, false);
		c = check();
		assert.match(c.out, /rebooting \(reboot 1 of at most 2/);
		assert.ok(c.rebooted);
		rmSync(join(dir, "run"), { recursive: true }); // a boot empties /run
		writeFileSync(join(dir, "uptime"), "300.0 1.0");
		check();
		c = check();
		assert.match(c.out, /no reboot: up only 300s/);
		assert.equal(c.rebooted, false);
		writeFileSync(join(dir, "uptime"), "5000.0 1.0");
		assert.ok(check().rebooted, "reboot 2");
		c = check();
		assert.match(c.out, /no reboot: 2 in the last 24 hours already/);
		assert.equal(c.rebooted, false);
		writeFileSync(join(dir, "up"), "");
		assert.match(check().out, /network fine again \(after \d+ failed checks\)/);
		assert.ok(!existsSync(join(dir, "run", "fails")));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

const has = (cmd) => spawnSync("sh", ["-c", `command -v ${cmd}`]).status === 0;

test("Playwright's image from package-lock.json when it is not installed here; --add and --quiet as options", () => {
	const dir = mkdtempSync(join(tmpdir(), "oven-image-"));
	try {
		writeFileSync(join(dir, "package-lock.json"), JSON.stringify({ packages: { "": {}, "node_modules/@playwright/test": { version: "1.64.1" } } }));
		mkdirSync(join(dir, "webapp"));
		assert.equal(resolveImage("playwright", join(dir, "webapp"), "node:26"), "mcr.microsoft.com/playwright:v1.64.1-noble");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
	assert.deepEqual(parse(["--add", "../x", "--add=app/y", "-q", "npm", "test"], REST.run), { opts: { add: ["../x", "app/y"], quiet: true }, args: ["npm", "test"] });
	assert.ok(installStep("auto").startsWith("echo 'oven › install'"));
	assert.ok(!installStep("auto", { quiet: true }).startsWith("echo"));
	assert.match(installStep("auto", { quiet: true }), /3>\/dev\/null/);
});

test("--add: gitignored output as it is, a sibling repo as git would commit it, /app then the folder both are in", async () => {
	const { addFolders, detect } = await import("../src/detect.js");
	const base = mkdtempSync(join(tmpdir(), "oven-add-"));
	try {
		const write = (path, text = "") => { mkdirSync(join(base, path, ".."), { recursive: true }); writeFileSync(join(base, path), text); };
		write("system/package.json", "{}");
		write("system/.gitignore", "app/built/\n");
		write("system/app/built/index.js");
		write("system/app/built/node_modules/x.js");
		write("apps/one/webapp/a.js");
		write("apps/one/.gitignore", "dist/\n");
		write("apps/one/dist/b.js");
		for (const repo of ["system", "apps/one"]) execFileSync("git", ["init", "-q"], { cwd: join(base, repo) });
		const found = addFolders(detect(join(base, "system")), [join(base, "system/app/built"), join(base, "apps/one")]);
		assert.equal(found.root, base);
		assert.deepEqual([found.cwd, found.installAt], ["system", "system"]);
		assert.deepEqual(found.files.sort(), ["apps/one/.gitignore", "apps/one/webapp/a.js", "system/.gitignore", "system/app/built/index.js", "system/package.json"]);
		assert.deepEqual(found.added.map((a) => a.files), [1, 2]);
		const inside = addFolders(detect(join(base, "system")), [join(base, "system/app/built")]);
		assert.deepEqual([inside.root, inside.cwd], [join(base, "system"), "."]);
		assert.throws(() => addFolders(detect(join(base, "system")), [join(base, "nothing")]), /no such folder/);
	} finally {
		rmSync(base, { recursive: true, force: true });
	}
});

test("node_modules are kept per lockfile and unpacked next time; then the project's own install scripts run", () => {
	const dir = mkdtempSync(join(tmpdir(), "oven-keep-"));
	try {
		const modules = join(dir, "kept");
		const project = join(dir, "project");
		mkdirSync(modules);
		mkdirSync(project);
		const calls = join(dir, "calls");
		writeFileSync(join(dir, "npm"), `#!/bin/sh\necho "$1 $2" >> ${calls}\n[ "$1" = run ] && exit 0\nmkdir -p node_modules/dep && echo 1 > node_modules/dep/index.js\n`, { mode: 0o755 });
		writeFileSync(join(project, "package.json"), "{}");
		writeFileSync(join(project, "package-lock.json"), JSON.stringify({ packages: { "": {} } }));
		const install = () => {
			rmSync(join(project, "node_modules"), { recursive: true, force: true });
			const r = spawnSync("sh", ["-c", installStep("auto", { cache: "node:26", modules })], { cwd: project, encoding: "utf8", env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
			assert.equal(r.status, 0, r.stderr);
			assert.ok(existsSync(join(project, "node_modules/dep/index.js")));
			const lines = readFileSync(calls, "utf8").trim().split("\n");
			return { npm: lines.filter((l) => !l.startsWith("run")).length, runs: lines.filter((l) => l.startsWith("run")), said: r.stderr };
		};
		assert.equal(install().npm, 1);
		const again = install();
		assert.equal(again.npm, 1, "unpacked, not installed");
		assert.match(again.said, /as installed before/);
		writeFileSync(join(project, "package-lock.json"), JSON.stringify({ packages: { "": {} }, changed: true }));
		assert.equal(install().npm, 2, "another lockfile: installed");
		writeFileSync(join(project, "package.json"), JSON.stringify({ scripts: { prepare: "node build.js" } }));
		const own = install();
		assert.equal(own.npm, 2, "unpacked");
		assert.deepEqual(own.runs, ["run prepare"], "and its prepare script run, as npm ci would");
		writeFileSync(join(project, "package.json"), JSON.stringify({ dependencies: { dep: "^2" } }));
		assert.equal(install().npm, 3, "other dependencies asked for: npm ci (which finds the lockfile out of step)");
		assert.doesNotMatch(installStep("auto", { cache: "" }), /\.tar/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a command that does not end: shortly before its timeout, what still runs", { skip: !(existsSync("/proc/self/cmdline") && has("timeout")) && "needs /proc and timeout (the oven has them)" }, () => {
	const r = spawnSync("sh", ["-c", WRAP, "oven", "5", "sleep 101 & sleep 102"], { encoding: "utf8" });
	assert.equal(r.status, 124);
	assert.match(r.stderr, /the timeout \(5 s\) is up and the command has not ended; still running:/);
	assert.match(r.stderr, /\d+ sleep 101/);
	assert.doesNotMatch(r.stderr, /docker-init|timeout -k|cut -c1-160/);
});

test("--docker: the oven's Docker and the host's network for the run", () => {
	assert.ok(DOCKER.includes("--network host"), "containers it starts are at localhost");
	assert.ok(DOCKER.includes("-v /var/run/docker.sock:/var/run/docker.sock"));
	assert.ok(DOCKER.some((v) => /\/usr\/bin\/docker:\/usr\/bin\/docker:ro/.test(v)), "the oven's docker CLI, read-only");
	assert.ok(DOCKER.some((v) => /cli-plugins/.test(v)), "buildx and compose");
	assert.deepEqual(parse(["--docker", "npm", "test"], REST.run), { opts: { docker: true }, args: ["npm", "test"] });
});

test("deploy: the config's URLs must answer 2xx/3xx, the stack's own may answer 4xx", () => {
	for (const c of ["200", "302"]) assert.ok(answered(c, true));
	for (const c of ["404", "502", "timeout", "ECONNREFUSED"]) assert.ok(!answered(c, true), c);
	assert.ok(answered("404", false));
	for (const c of ["502", "timeout"]) assert.ok(!answered(c, false), c);
});

test("ci-tools: GitHub's own runner-image scripts, at a pinned release, in the order GitHub runs them", () => {
	const script = spawnSync("bash", ["server/lab-setup.sh"], { env: { ...process.env, LAB_ONLY: "ci-tools-script", RUNNER_IMAGES_REF: "ubuntu26/20990101.1" }, encoding: "utf8" }).stdout;
	assert.match(script, /ref='ubuntu26\/20990101\.1'/);
	assert.match(script, /actions\/runner-images\/archive\/refs\/tags\/\$ref\.tar\.gz/);
	const order = [...script.matchAll(/for s in (.*); do/g)][0][1].split(" ");
	assert.deepEqual(order.slice(0, 3), ["configure-apt", "install-apt-vital", "install-apt-common"]);
	assert.ok(order.includes("install-github-cli") && order.includes("install-yq"));
	assert.ok(order.includes("install-google-chrome"), "Chrome, and with it GTK and the other libraries Electron needs");
	assert.match(script, /done_file=.*-\d+"/, "the marker names the list too, so a longer list runs again");
	assert.match(script, /Authorization: Bearer \$GITHUB_TOKEN/, "GitHub's API calls carry a token when there is one (60 an hour per IP without)");
	const tokenFile = join(mkdtempSync(join(tmpdir(), "oven-")), "gh.token");
	writeFileSync(tokenFile, "tok'en");
	const withToken = spawnSync("bash", ["server/lab-setup.sh"], { env: { ...process.env, LAB_ONLY: "ci-tools-script", GITHUB_TOKEN_FILE: tokenFile }, encoding: "utf8" }).stdout;
	assert.match(withToken, /^export GITHUB_TOKEN=tok\\'en$/m, "the token file's token, quoted, goes in on stdin");
	assert.equal(spawnSync("bash", ["-n"], { input: script }).status, 0, "the script parses");
});
