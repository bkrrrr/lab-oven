// oven run: a fresh container on the oven with your files, its output here as it comes, its exit
// code yours; removed afterwards (--keep: left for oven sh / oven debug). Files it should hand back (--get) are
// copied here before it goes.
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { labels } from "./docker.js";
import { folderFiles, tarStream } from "./pack.js";
import { ssh, sshSpawn, sshSync } from "./ssh.js";
import { fail, q } from "./util.js";

const QUIET = "--no-audit --no-fund --loglevel=error";

/** "playwright" as the image the project's Playwright needs (its browsers match), any other name as it is. */
export function resolveImage(image, from, fallback) {
	if (!image || image === "node") return fallback;
	if (image !== "playwright") return image;
	for (let dir = resolve(from); ; dir = dirname(dir)) {
		for (const pkg of ["playwright", "@playwright/test", "playwright-core"]) {
			const file = join(dir, "node_modules", pkg, "package.json");
			if (existsSync(file)) return `mcr.microsoft.com/playwright:v${JSON.parse(readFileSync(file, "utf8")).version}-noble`;
		}
		if (dirname(dir) === dir) fail("--image playwright: no playwright installed here (npm install first, or name the image)");
	}
}

/**
 * The install step: auto (npm ci with a lockfile, npm install when there is none or it is out of step), none, or a
 * command of your own. With Electron its binary is not fetched here (its unzip crashes on old CPUs): see ELECTRON.
 */
export function installStep(install = "auto", { electron = false } = {}) {
	if (install === "none" || install === false) return "";
	const cmd = install === "auto"
		? `if [ -f package-lock.json ]; then npm ci ${QUIET} || { echo 'oven › npm ci failed (lockfile out of step?), npm install' >&2; npm install ${QUIET}; }; elif [ -f package.json ]; then npm install ${QUIET}; fi`
		: install;
	const env = electron ? "export ELECTRON_SKIP_BINARY_DOWNLOAD=1; " : "";
	const fix = install === "auto" ? `; if [ -f package-lock.json ]; then node -e ${q(PLATFORM_FIX)}; fi` : "";
	return `echo 'oven › install' >&2; ( ${env}${cmd}${fix} ) >/tmp/oven-install.log 2>&1 || { echo 'oven: the install failed:' >&2; tail -40 /tmp/oven-install.log >&2; exit 1; }`;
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

// Electron's own unzip (Node 26's) dies on a CPU without AVX2, as old servers have: its zip unpacked with Python
const ELECTRON = `d=$(node -p "require('path').dirname(require.resolve('electron/package.json'))" 2>/dev/null) || d=
if [ -n "$d" ]; then
	echo 'oven › electron' >&2
	node "$d/install.js" >/dev/null 2>&1 || true
	z=$(find /root/.cache/electron -name 'electron-v*-linux-x64.zip' 2>/dev/null | head -1)
	if [ -n "$z" ]; then rm -rf "$d/dist"; python3 -m zipfile -e "$z" "$d/dist"; chmod +x "$d/dist/electron" "$d/dist/chrome_crashpad_handler" 2>/dev/null || true; printf electron > "$d/path.txt"; fi
fi`;

/**
 * The script the container runs.
 * @param {{ command: string, cwd?: string, installAt?: string, install?: string, electron?: boolean, xvfb?: boolean|"auto" }} spec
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
		installStep(spec.install, { electron: spec.electron }),
		`cd ${cwd}`,
		spec.electron ? ELECTRON : "",
		"set +e",
		command
	].filter(Boolean).join("\n");
}

/**
 * Runs on the oven.
 * @param {object} oven  the oven config
 * @param {{ root: string, files?: string[], command: string, cwd?: string, installAt?: string, install?: string, image: string,
 *   electron?: boolean, xvfb?: boolean|"auto", env?: Record<string, string>, get?: string[],
 *   keep?: boolean, results?: string[], here?: string, timeout: number, project: string, out: string }} spec
 * @returns {Promise<number>} the command's exit code
 */
export async function runOnOven(oven, spec) {
	const id = randomBytes(3).toString("hex");
	const name = `oven-run-${id}`;
	const files = spec.files ?? folderFiles(spec.root);
	const env = Object.entries({ ...(process.stdout.isTTY ? { FORCE_COLOR: "1" } : {}), NPM_CONFIG_UPDATE_NOTIFIER: "false", CI: "1", ...spec.env })
		.map(([k, v]) => `-e ${q(`${k}=${v}`)}`).join(" ");
	const wrap = `if command -v timeout >/dev/null 2>&1; then exec timeout -k 10 "$1" sh -c "$2"; else exec sh -c "$2"; fi`;
	const create = [
		"docker create", `--name ${name}`, "--init", `--network ${q(oven.network)}`,
		labels({ "oven.kind": "run", "oven.project": spec.project, "oven.timeout": String(spec.timeout) }), env,
		"-v oven-npm:/root/.npm", spec.electron ? "-v oven-electron:/root/.cache/electron" : "", "-v /app", "-w /app",
		q(spec.image), "sh -c", q(wrap), "oven", String(spec.timeout), q(innerScript(spec))
	].filter(Boolean).join(" ");
	const later = spec.get?.length || spec.results?.length; // files to copy out first
	const remove = spec.keep || later ? "" : `docker rm -fv ${name} >/dev/null 2>&1;`;
	const script = `${create} >/dev/null || exit 125; docker cp - ${name}:/app || { docker rm -fv ${name} >/dev/null 2>&1; exit 125; }
docker start -a ${name}; c=$?; ${remove} exit $c`;

	console.error(`oven › ${name} · ${spec.image} · ${files.length} files`);
	let interrupted = false;
	const onSignal = () => { interrupted = true; };
	process.on("SIGINT", onSignal);
	const { code } = await ssh(oven.host, script, { input: tarStream(spec.root, files), compress: true });
	process.off("SIGINT", onSignal);
	if (interrupted) {
		sshSync(oven.host, `docker rm -fv ${name} >/dev/null 2>&1`);
		console.error(`oven › stopped, ${name} removed`);
		return 130;
	}
	if (spec.results?.length) await copyResults(oven.host, name, `/app/${spec.cwd ?? "."}`, spec.results, spec.here);
	if (spec.get?.length) {
		const out = join(spec.out, id);
		mkdirSync(out, { recursive: true });
		for (const path of spec.get) {
			const got = await copyOut(oven.host, name, path, out);
			console.error(got ? `oven › ${path} → ${join(out, path.split("/").filter(Boolean).pop())}` : `oven › ${path}: not there`);
		}
	}
	if (later && !spec.keep) sshSync(oven.host, `docker rm -fv ${name} >/dev/null 2>&1`);
	if (spec.keep) console.error(`oven › kept: oven sh ${name} · oven debug ${name} · oven clean removes it`);
	if (code === 125) console.error("oven › the container could not be created (image name? oven doctor)");
	return code;
}

/**
 * The result folders the run left in its folder (test-results, playwright-report, …) come back into `here`, each
 * replacing the one here, as after a run here.
 */
async function copyResults(host, name, dir, folders, here) {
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
			console.error(`oven › ${d}/ → here`);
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
