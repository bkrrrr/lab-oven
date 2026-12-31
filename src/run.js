// oven run: a fresh container on the oven with your files, its output here as it comes, its exit
// code yours; removed afterwards (--keep: left for oven sh / oven debug). Files it should hand back (--get) are
// copied here before it goes.
//
// A run ends with its oven run here, however that ends (Ctrl-C, a killed process, a closed laptop): a watcher on
// the oven holds the ssh session's input, which only ends when the session does, and removes the run when it
// ends before the run.
import { spawn } from "node:child_process";
import { PassThrough } from "node:stream";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { brief } from "./brief.js";
import { labels } from "./docker.js";
import { folderFiles, tarStream } from "./pack.js";
import { ssh, sshSpawn, sshSync } from "./ssh.js";
import { fail, q, stripAnsi } from "./util.js";

// --prefer-offline: what the shared npm cache (the volume oven-npm) holds is not checked with the registry again
const QUIET = "--prefer-offline --no-audit --no-fund --loglevel=error";
const ONLINE = QUIET.replace("--prefer-offline", "--prefer-online");
/** npm's errors that a second try usually gets past (a dropped connection, a cut-off download). */
export const NET_ERRORS = "ECONNRESET|ETIMEDOUT|EAI_AGAIN|ECONNREFUSED|socket hang up|Invalid response body|network";
/** npm retries a failed download more often than its default (2), and waits longer between tries. */
export const NPM_ENV = { NPM_CONFIG_UPDATE_NOTIFIER: "false", NPM_CONFIG_FETCH_RETRIES: "5", NPM_CONFIG_FETCH_RETRY_MINTIMEOUT: "2000" };

const PLAYWRIGHT = ["playwright", "@playwright/test", "playwright-core"];
const playwrightImage = (version) => `mcr.microsoft.com/playwright:v${version}-noble`;

/**
 * "playwright" as the image the project's Playwright needs (its browsers match), any other name as it is. The
 * version comes from node_modules, or without them from package-lock.json (a repo not installed here).
 */
export function resolveImage(image, from, fallback) {
	if (!image || image === "node") return fallback;
	if (image !== "playwright") return image;
	for (let dir = resolve(from); ; dir = dirname(dir)) {
		for (const pkg of PLAYWRIGHT) {
			const file = join(dir, "node_modules", pkg, "package.json");
			if (existsSync(file)) return playwrightImage(JSON.parse(readFileSync(file, "utf8")).version);
		}
		const lock = join(dir, "package-lock.json");
		if (existsSync(lock)) {
			const packages = JSON.parse(readFileSync(lock, "utf8")).packages ?? {};
			for (const pkg of PLAYWRIGHT) if (packages[`node_modules/${pkg}`]?.version) return playwrightImage(packages[`node_modules/${pkg}`].version);
		}
		if (dirname(dir) === dir) fail("--image playwright: no playwright here, installed or in package-lock.json (name the image)");
	}
}

/** Where the installed node_modules are kept, per lockfile (the volume oven-modules); KEEP of them stay. */
export const MODULES = "/root/.oven-modules";
const KEEP = 4;
// npm ci also runs the install scripts of the project's own packages (the root and its workspaces: prepare,
// postinstall, …), which may write outside node_modules: after unpacking they run, as npm ci runs them
const OWN_SCRIPTS = `const fs = require("fs"), path = require("path"), cp = require("child_process");
const lock = JSON.parse(fs.readFileSync("package-lock.json", "utf8")).packages ?? {};
for (const dir of Object.keys(lock).filter((k) => !k.includes("node_modules/"))) {
	let scripts = {};
	try { scripts = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")).scripts ?? {}; } catch {}
	for (const s of ["preinstall", "install", "postinstall", "prepare"]) if (scripts[s]) {
		console.error("oven › " + (dir || ".") + ": npm run " + s);
		cp.execFileSync("npm", ["run", s], { cwd: dir || ".", stdio: "inherit" });
	}
}`;

// the key of kept node_modules: the image, the folder, the lockfile and the dependencies the project's own
// package.json files ask for (a lockfile out of step with them is npm ci's to find, so it gets no match)
const KEY = `const fs = require("fs"), path = require("path"), h = require("crypto").createHash("sha256");
const text = fs.readFileSync("package-lock.json", "utf8");
h.update(process.argv[1] + "\\n" + process.cwd() + "\\n" + text);
for (const dir of Object.keys(JSON.parse(text).packages ?? { "": {} }).filter((k) => !k.includes("node_modules/"))) {
	try {
		const p = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
		h.update(JSON.stringify([dir, p.dependencies, p.devDependencies, p.optionalDependencies, p.peerDependencies, p.overrides, p.workspaces]));
	} catch {}
}
console.log(h.digest("hex").slice(0, 16));`;

/**
 * The install step: auto (npm ci with a lockfile, npm install when there is none or it is out of step), none, or a
 * command of your own. With Electron its binary is not fetched here (its unzip crashes on old CPUs): see ELECTRON.
 * With `cache` (the image's name) auto keeps what npm ci installed, per lockfile, image and folder, and the next
 * run with the same lockfile unpacks that instead of installing, then runs the project's own install scripts.
 */
export function installStep(install = "auto", { electron = false, cache = "", quiet = false, modules = MODULES } = {}) {
	if (install === "none" || install === false) return "";
	// a failed install: a network error, the same once more; a version newer than the package lists in npm's
	// cache (--prefer-offline), once more asking the registry; npm ci failing otherwise: the lockfile is out of
	// step, npm install
	const again = (c) => `if grep -qE ${q(NET_ERRORS)} /tmp/oven-install.log; then echo 'oven › install: a network error, once more' >&3; ${c} ${QUIET}; elif grep -qE 'ETARGET|notarget' /tmp/oven-install.log; then echo 'oven › install: a version newer than the npm cache knows, asking the registry' >&3; ${c} ${ONLINE}; else`;
	const ci = `npm ci ${QUIET} || { touch /tmp/oven-no-keep; ${again("npm ci")} echo 'oven › npm ci failed (lockfile out of step?), npm install' >&3; npm install ${QUIET}; fi; }`;
	const plain = `npm install ${QUIET} || { ${again("npm install")} npm install ${QUIET}; fi; }`;
	const cmd = install === "auto"
		? `if [ -f package-lock.json ]; then ${ci}; elif [ -f package.json ]; then ${plain}; fi`
		: install;
	const env = electron ? "export ELECTRON_SKIP_BINARY_DOWNLOAD=1; " : "";
	// only after an install that worked: its exit code is the step's
	const fix = install === "auto" ? ` && { if [ -f package-lock.json ]; then node -e ${q(PLATFORM_FIX)}; fi; }` : "";
	let body = `${env}${cmd}${fix}`;
	if (install === "auto" && cache) {
		const key = `k=; if [ -f package-lock.json ] && [ -d ${modules} ]; then k=$(node -e ${q(KEY)} ${q(cache)}) || k=; fi`;
		const keep = `if [ -n "$k" ] && [ ! -e /tmp/oven-no-keep ]; then find . -name node_modules -type d -prune > /tmp/oven-nm; t=${modules}/$k.tar.$$; tar -cf "$t" -T /tmp/oven-nm && mv "$t" ${modules}/$k.tar || rm -f "$t"; ls -t ${modules}/*.tar | tail -n +${KEEP + 1} | xargs -r rm -f; fi`;
		body = `rm -f /tmp/oven-no-keep; ${key}; if [ -n "$k" ] && [ -f ${modules}/$k.tar ]; then echo 'oven › node_modules as installed before for this lockfile (--no-cache: install)' >&3; tar -xf ${modules}/$k.tar && touch ${modules}/$k.tar && node -e ${q(OWN_SCRIPTS)}; else ( ${body} ) && { ${keep}; }; fi`;
	}
	const start = quiet ? "" : "echo 'oven › install' >&2; ";
	return `${start}( ${body} ) ${quiet ? "3>/dev/null" : "3>&2"} >/tmp/oven-install.log 2>&1 || { echo 'oven: the install failed:' >&2; tail -40 /tmp/oven-install.log >&2; exit 1; }`;
}

// A lockfile written on a Mac may lack the Linux builds of native tools (rolldown, esbuild, lightningcss: npm
// bug 4828), so npm ci leaves them out. Those of this platform that the lockfile names but does not hold are
// put next to the package that wants them.
export const PLATFORM_FIX = `const fs = require("fs"), cp = require("child_process");
const lock = JSON.parse(fs.readFileSync("package-lock.json", "utf8")).packages ?? {};
const gnu = Boolean(process.report?.getReport?.().header?.glibcVersionRuntime);
const mine = (n) => n.includes("linux-" + process.arch) && (gnu ? !/musl/.test(n) : !/gnu/.test(n));
const have = new Set(Object.keys(lock).map((k) => k.slice(k.lastIndexOf("node_modules/") + 13)));
for (const [key, p] of Object.entries(lock)) {
	if (!key.includes("node_modules/") || !p.optionalDependencies || !fs.existsSync(key)) continue;
	for (const [name, version] of Object.entries(p.optionalDependencies)) {
		const dir = key.slice(0, key.lastIndexOf("node_modules/") + 13) + name;
		if (!mine(name) || have.has(name) || fs.existsSync(dir)) continue;
		console.error("oven › " + name + "@" + version + " (missing from the lockfile)");
		const tgz = cp.execSync("npm pack --silent --pack-destination /tmp " + JSON.stringify(name + "@" + version), { encoding: "utf8" }).trim().split("\\n").pop();
		fs.mkdirSync(dir, { recursive: true });
		cp.execFileSync("tar", ["-xzf", "/tmp/" + tgz, "-C", dir, "--strip-components=1"]);
	}
}`;

// Electron's own unzip (Node 26's) dies on a CPU without AVX2, as old servers have: its zip unpacked with Python,
// or with unzip where the image has no Python (Playwright's since 1.66)
const ELECTRON = `d=$(node -p "require('path').dirname(require.resolve('electron/package.json'))" 2>/dev/null) || d=
if [ -n "$d" ]; then
	echo 'oven › electron' >&2
	node "$d/install.js" >/dev/null 2>&1 || true
	v=$(node -p "require('$d/package.json').version")
	z=$(find /root/.cache/electron -name "electron-v$v-linux-x64.zip" 2>/dev/null | head -1)
	if [ -n "$z" ]; then
		rm -rf "$d/dist"
		if command -v python3 >/dev/null; then python3 -m zipfile -e "$z" "$d/dist"; else
			command -v unzip >/dev/null || { apt-get update -qq && apt-get install -qqy --no-install-recommends unzip; } >/dev/null 2>&1
			unzip -q "$z" -d "$d/dist"
		fi
		chmod +x "$d/dist/electron" "$d/dist/chrome_crashpad_handler" 2>/dev/null || true
		printf electron > "$d/path.txt"
	fi
fi`;

/**
 * The script the container runs.
 * @param {{ command: string, cwd?: string, installAt?: string, install?: string, electron?: boolean, xvfb?: boolean|"auto",
 *   cache?: string, quiet?: boolean }} spec
 */
export function innerScript(spec) {
	const cwd = `/app/${spec.cwd ?? "."}`;
	const xvfb = `xvfb-run -a -s '-screen 0 1920x1200x24' sh -c ${q(spec.command)}`;
	const command = spec.xvfb === "auto" // when there is no display and the image has xvfb-run
		? `if [ -z "$DISPLAY" ] && command -v xvfb-run >/dev/null; then ${xvfb}; else ${spec.command}\nfi`
		: spec.xvfb ? xvfb : spec.command;
	return [
		"set -e",
		`cd /app/${spec.installAt ?? spec.cwd ?? "."}`,
		installStep(spec.install, { electron: spec.electron, cache: spec.cache, quiet: spec.quiet }),
		`cd ${cwd}`,
		spec.electron ? (spec.quiet ? ELECTRON.replace("echo 'oven › electron' >&2", ":") : ELECTRON) : "",
		"set +e",
		command
	].filter(Boolean).join("\n");
}

/** Traefik's labels for https://<name>.<domain> to a container's port. */
export function traefikLabels(name, domain, port) {
	return {
		"traefik.enable": "true", [`traefik.http.routers.${name}.rule`]: `Host(\`${name}.${domain}\`)`,
		[`traefik.http.services.${name}.loadbalancer.server.port`]: String(port)
	};
}

/** "shop" or "shop:8080" as { name, port } (port default 3000), or null. */
export function nameAndPort(text) {
	const m = /^([a-z][a-z0-9-]{0,40})(?::(\d+))?$/.exec(text ?? "");
	return m ? { name: m[1], port: m[2] ?? "3000" } : null;
}

/** What the oven is busy with, as a line to warn with; "" when it is not busy. */
export function busyNote({ runs, load, cpus }) {
	const perCpu = cpus ? load / cpus : 0;
	if (!runs && perCpu < 0.5) return "";
	const what = [runs ? `${runs} other run${runs > 1 ? "s" : ""}` : "", `load ${load.toFixed(1)} on ${cpus} CPUs`].filter(Boolean).join(", ");
	return `the oven is busy (${what}): timings will be slower than on a free oven`;
}

/** Shell lines that print "##busy <running runs> <load> <cpus>" on the oven. */
export const BUSY = `echo "##busy $(docker ps -q --filter label=oven.kind=run --filter status=running | wc -l) $(cut -d' ' -f1 /proc/loadavg) $(nproc)"`;

/** Reads BUSY's line. */
export function parseBusy(text) {
	const m = /##busy (\d+) ([\d.]+) (\d+)/.exec(text ?? "");
	return m ? { runs: Number(m[1]), load: Number(m[2]), cpus: Number(m[3]) } : null;
}

/**
 * The script that starts the run and waits for it, with its watcher: when the ssh session's input ends before
 * the run is over (the oven run here is gone), the run is removed (--keep: stopped, for oven debug).
 * merge: the run's stderr on its stdout too, so that one stream holds all of its output (--brief).
 */
export function attachScript(name, { remove, keep, merge = false }) {
	const done = `/tmp/${name}.done`;
	const end = keep ? `docker stop -t 5 ${name}` : `docker rm -fv ${name}`;
	return `( cat >/dev/null; [ -e ${done} ] || { echo "$(date -Is) oven run gone, ${name} ended" >>/tmp/oven-watch.log; ${end}; }; rm -f ${done} ) <&0 >/dev/null 2>&1 &
docker start -a ${name}${merge ? " 2>&1" : ""}; c=$?; touch ${done}; ${remove} exit $c`;
}

/**
 * At the timeout: what is still running in the run (from /proc, as images may lack ps), but oven's own processes.
 * A command that does not end is often waiting for a process it started (a server, an open pipe).
 */
export const STILL_RUNNING = `echo "oven › the timeout ($1 s) is up and the command has not ended; still running:" >&2; for d in /proc/[0-9]*; do a=$(tr '\\0' ' ' <"$d/cmdline" 2>/dev/null | head -1 | cut -c1-160); case "$a" in ""|/sbin/docker-init*|"sh -c if command -v timeout"*|"sh -c set -e"*|"timeout -k 10"*|"tr "*|"head -1"*|"cut -c1-160"*) ;; *) echo "  \${d#/proc/} $a" >&2;; esac; done`;

/** The container's command: the script ($2) within the timeout ($1 seconds), with STILL_RUNNING shortly before it. */
export const WRAP = `if command -v timeout >/dev/null 2>&1; then ( s=$(( $1 - 3 )); [ "$s" -lt 1 ] && s=1; sleep "$s"; ${STILL_RUNNING} ) & w=$!; timeout -k 10 "$1" sh -c "$2"; c=$?; kill $w 2>/dev/null; exit $c; else exec sh -c "$2"; fi`;

/**
 * --docker: the run uses the oven's own Docker (its socket, its docker CLI and plugins: buildx, compose), on the
 * host's network: a container the run starts publishes its ports on localhost, as on a CI runner, and reaches the
 * run's servers at localhost too (docker run --network host). Bind mounts name the host's paths, not the run's.
 * The run controls the oven's Docker: only for your own projects.
 */
export const DOCKER = ["--network host", "-v /var/run/docker.sock:/var/run/docker.sock", "-v /usr/bin/docker:/usr/bin/docker:ro",
	"-v /usr/libexec/docker/cli-plugins:/usr/libexec/docker/cli-plugins:ro"];

/**
 * Runs on the oven.
 * @param {object} oven  the oven config
 * @param {{ root: string, files?: string[], command: string, cwd?: string, installAt?: string, install?: string, image: string,
 *   electron?: boolean, ui5?: boolean, xvfb?: boolean|"auto", env?: Record<string, string>, get?: string[], expose?: string,
 *   keep?: boolean, results?: string[], here?: string, timeout: number, project: string, out: string,
 *   cache?: string, quiet?: boolean, docker?: boolean }} spec  cache: the image's name, to keep node_modules (installStep);
 *   docker: the oven's Docker for the run (DOCKER below)
 * @returns {Promise<number>} the command's exit code
 */
export async function runOnOven(oven, spec) {
	const id = randomBytes(3).toString("hex");
	const name = `oven-run-${id}`;
	const files = spec.files ?? folderFiles(spec.root);
	const exposed = spec.expose ? nameAndPort(spec.expose) : null;
	if (spec.expose && !exposed) fail(`--expose ${spec.expose}: a name (a-z, 0-9, -), optionally :port`);
	if (exposed && !oven.domain) fail("--expose needs a domain: oven init");
	if (exposed && spec.docker) fail("--expose and --docker: --docker runs on the host's network, outside Traefik's");
	const env = Object.entries({
		...(process.stdout.isTTY ? { FORCE_COLOR: "1" } : {}), ...NPM_ENV, CI: "1", ...(exposed ? { PORT: exposed.port } : {}), ...spec.env
	}).map(([k, v]) => `-e ${q(`${k}=${v}`)}`).join(" ");
	const create = [
		"docker create", `--name ${name}`, "--init", ...(spec.docker ? DOCKER : [`--network ${q(oven.network)}`]),
		labels({
			"oven.kind": "run", "oven.project": spec.project, "oven.timeout": String(spec.timeout),
			...(exposed ? traefikLabels(exposed.name, oven.domain, exposed.port) : {})
		}), env,
		"-v oven-npm:/root/.npm", spec.cache ? `-v oven-modules:${MODULES}` : "", spec.electron ? "-v oven-electron:/root/.cache/electron" : "",
		spec.ui5 ? "-v oven-ui5:/root/.ui5" : "", // the UI5 CLI's framework libraries: each build would download them again
		"-v /app", "-w /app",
		q(spec.image), "sh -c", q(WRAP), "oven", String(spec.timeout), q(innerScript(spec))
	].filter(Boolean).join(" ");
	const later = spec.get?.length || spec.results?.length; // files to copy out first
	const remove = spec.keep || later ? "" : `docker rm -fv ${name} >/dev/null 2>&1;`;

	// oven's own lines: on stderr; with --brief on stdout, where the report is (one stream for an agent)
	const note = spec.brief ? console.log : console.error;
	const say = (text) => { if (!spec.quiet) note(`oven › ${text}`); };
	say(`${name} · ${spec.image} · ${files.length} files${spec.docker ? " · the oven's Docker, the host's network" : ""}`);
	// 1: the container with the files in it (the session's input is the files); how busy the oven is
	const made = await ssh(oven.host, `${BUSY}; ${create} >/dev/null || exit 125; docker cp - ${name}:/app || { docker rm -fv ${name} >/dev/null 2>&1; exit 125; }`,
		{ input: tarStream(spec.root, files), compress: true, capture: true });
	if (made.code !== 0) {
		if (made.code === 125) note("oven › the container could not be created (image name? oven doctor)");
		return made.code;
	}
	const busy = busyNote(parseBusy(made.stdout) ?? { runs: 0, load: 0, cpus: 0 });
	if (busy) say(busy);
	if (exposed) note(`oven › https://${exposed.name}.${oven.domain} → port ${exposed.port} while it runs`);

	// 2: the run, its output here (--brief: all of it, captured, for the report); the session's input stays open as
	// long as this process lives
	const alive = new PassThrough();
	let interrupted = false;
	const onSignal = () => { interrupted = true; };
	process.on("SIGINT", onSignal);
	const attach = attachScript(name, { remove, keep: spec.keep, merge: spec.brief });
	const { code, stdout: whole } = await ssh(oven.host, attach, { input: alive, capture: spec.brief });
	process.off("SIGINT", onSignal);
	alive.destroy();
	if (interrupted) {
		sshSync(oven.host, `docker rm -fv ${name} >/dev/null 2>&1`);
		note(`oven › stopped, ${name} removed`);
		return 130;
	}
	if (code === 124) note(`oven › ended by its timeout (${spec.timeout} s, --timeout): its command did not end (above: what was still running)`);
	if (spec.results?.length) await copyResults(oven.host, name, `/app/${spec.cwd ?? "."}`, spec.results, spec.here, say);
	if (spec.get?.length || spec.brief) mkdirSync(join(spec.out, id), { recursive: true });
	if (spec.get?.length) {
		for (const path of spec.get) {
			const got = await copyOut(oven.host, name, path, join(spec.out, id));
			note(got ? `oven › ${path} → ${join(spec.out, id, path.split("/").filter(Boolean).pop())}` : `oven › ${path}: not there`);
		}
	}
	if (later && !spec.keep) sshSync(oven.host, `docker rm -fv ${name} >/dev/null 2>&1`);
	if (spec.keep) note(`oven › kept: oven sh ${name} · oven debug ${name} · oven clean removes it`);
	if (spec.brief) {
		// the whole output in the run's folder; the report (last: its last line names the file) on stdout
		const logFile = resolve(spec.out, id, "output.log");
		writeFileSync(logFile, stripAnsi(whole));
		console.log(brief(stripAnsi(whole), { exitCode: code, logFile }));
	}
	return code;
}

/**
 * The result folders the run left in its folder (test-results, playwright-report, …) come back into `here`, each
 * replacing the one here, as after a run here.
 */
async function copyResults(host, name, dir, folders, here, say) {
	const script = `t=$(mktemp -d) && for d in ${folders.map(q).join(" ")}; do docker cp ${q(name)}:${q(dir)}/"$d" "$t/" >/dev/null 2>&1 || true; done; tar -C "$t" -cf - .; rm -rf "\${t:?}"`;
	const stage = mkdtempSync(join(tmpdir(), "oven-results-"));
	try {
		const remote = sshSpawn(host, script);
		const untar = spawn("tar", ["-x", "-C", stage], { stdio: ["pipe", "ignore", "ignore"] });
		remote.stdout.pipe(untar.stdin);
		untar.stdin.on("error", () => {});
		await Promise.all([remote, untar].map((c) => new Promise((done) => c.on("close", done))));
		for (const d of folders) {
			if (!existsSync(join(stage, d))) continue;
			rmSync(join(here, d), { recursive: true, force: true });
			try { renameSync(join(stage, d), join(here, d)); } catch { cpSync(join(stage, d), join(here, d), { recursive: true }); }
			say(`${d}/ → here`);
		}
	} finally {
		rmSync(stage, { recursive: true, force: true });
	}
}

/** docker cp out of the container, unpacked into `out`. */
function copyOut(host, name, path, out) {
	const remote = sshSpawn(host, `docker cp ${q(`${name}:${path}`)} - 2>/dev/null`);
	const untar = spawn("tar", ["-x", "-C", out], { stdio: ["pipe", "ignore", "ignore"] });
	remote.stdout.pipe(untar.stdin);
	untar.stdin.on("error", () => {});
	const closed = (child) => new Promise((done) => child.on("close", (c) => done(c)));
	return Promise.all([closed(remote), closed(untar)]).then(([a, b]) => a === 0 && b === 0);
}
