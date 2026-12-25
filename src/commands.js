// The commands. Each gets its parsed options (opts) and the words after them (args).
import { connect } from "node:tls";
import { lookup } from "node:dns/promises";
import { chmodSync, cpSync, existsSync, readFileSync, readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { globalPath, loadOven, loadProject, projectName, requireOven, saveOven } from "./config.js";
import { agentBlock, writeAgentFiles, writeGlobalAgentFiles } from "./agent.js";
import { containers, find, labels, leftover, probe } from "./docker.js";
import { addFolders, detect, RESULTS } from "./detect.js";
import { folderFiles, tarStream } from "./pack.js";
import { BUSY, installStep, MODULES, nameAndPort, NPM_ENV, parseBusy, resolveImage, runOnOven, traefikLabels } from "./run.js";
import { address, ssh, sshClose, sshInteractive, sshSync } from "./ssh.js";
import { age, ask, bad, confirm, duration, fail, ok, q, shellLine, table, warn } from "./util.js";

const NAME = /^[a-z][a-z0-9-]{0,40}$/;
const STACKS = "oven/stacks";
const pkgDir = resolve(fileURLToPath(import.meta.url), "../..");

// --- run ---------------------------------------------------------------------------------------------------

export async function run(opts, args) {
	if (!args.length) fail("What should run? e.g. oven run npm test");
	const oven = requireOven();
	const project = loadProject();
	const cwd = process.cwd();
	const detected = detect(cwd, { folderOnly: Boolean(opts.folder) });
	const found = opts.add?.length ? addFolders(detected, opts.add) : detected;
	const electron = opts.electron ?? found.electron;
	const quiet = Boolean(opts.quiet);
	const image = pickImage(opts.image, found, cwd, oven);
	const spec = {
		command: shellLine(args), image, install: opts.install ?? "auto", cache: opts["no-cache"] ? "" : image, quiet,
		xvfb: opts.xvfb ?? (electron ? "auto" : false), electron, ui5: found.ui5, env: envOf(opts.env), get: opts.get, keep: opts.keep, expose: opts.expose,
		docker: Boolean(opts.docker), brief: Boolean(opts.brief), results: RESULTS, here: cwd,
		timeout: duration(opts.timeout ?? oven.timeout), project: projectName(project.dir), out: join(project.dir, ".oven", "runs")
	};
	const note = opts.brief ? console.log : console.error; // as runOnOven's lines: with --brief, on stdout
	if (!quiet && found.workspace) note(`oven › the npm workspace ${found.workspace} (--folder: only this folder)`);
	if (!quiet) for (const a of found.added ?? []) note(`oven › also ${a.dir} (${a.files} files)`);
	return runOnOven(oven, { ...spec, root: found.root, files: found.files, cwd: found.cwd, installAt: found.installAt });
}

/** --image, else Playwright's image when the project uses Playwright, else the oven's default. */
function pickImage(image, found, dir, oven) {
	if (image || !found.playwright) return resolveImage(image, dir, oven.image);
	try {
		return resolveImage("playwright", dir, oven.image);
	} catch {
		warn("the project uses Playwright but it is not installed here (npm install), so its image is unknown: the default image");
		return oven.image;
	}
}

const envOf = (list = []) => Object.fromEntries(list.map((kv) => {
	const i = kv.indexOf("=");
	return i > 0 ? [kv.slice(0, i), kv.slice(i + 1)] : [kv, process.env[kv] ?? ""];
}));

function local(command, cwd) {
	console.error(`oven › here: ${command}`);
	const r = spawnSync("sh", ["-c", command], { cwd, stdio: "inherit" });
	if (r.status !== 0) fail(`"${command}" failed here (exit ${r.status}); nothing was sent.`);
}

// --- apps ----------------------------------------------------------------------------------------------------

export async function up(opts, args, dir = process.cwd()) {
	const oven = requireOven();
	const [target, ...words] = args;
	const np = nameAndPort(target);
	if (!np) fail("Which name? e.g. oven up shop  or  oven up shop:8080 -- npm run dev");
	const { name, port } = np;
	if (!oven.domain) fail("No domain set: oven init");
	const command = words.length ? shellLine(words) : "npm start";
	const image = resolveImage(opts.image, dir, oven.image);
	// as oven run: the npm workspace the folder belongs to, installed at its root (--folder: only the folder)
	const found = detect(dir, { folderOnly: Boolean(opts.folder) });
	const env = Object.entries({ ...NPM_ENV, ...envOf(opts.env) }).map(([k, v]) => `-e ${q(`${k}=${v}`)}`).join(" ");
	const project = loadProject(dir);
	const meta = labels({
		"oven.kind": "app", "oven.project": projectName(project.dir), "oven.dir": dir, "oven.port": port, "oven.image": opts.image ?? "",
		"oven.folder": opts.folder ? "1" : "",
		"oven.cmd": Buffer.from(JSON.stringify(words)).toString("base64"), "oven.env": Buffer.from(JSON.stringify(opts.env ?? [])).toString("base64"),
		...traefikLabels(name, oven.domain, port)
	});
	const startup = `cd /app/${found.installAt}\n${installStep(opts.install ?? "auto", { cache: opts["no-cache"] ? "" : image })}\ncd /app/${found.cwd}\nexec sh -c ${q(command)}`;
	const script = `docker rm -fv ${name} >/dev/null 2>&1; docker create --name ${name} --restart unless-stopped --network ${q(oven.network)} \
-v oven-npm:/root/.npm -v oven-modules:${MODULES} -v /app -w /app -e PORT=${port} ${env} ${meta} ${q(image)} sh -c ${q(startup)} >/dev/null \
&& docker cp - ${name}:/app && docker start ${name} >/dev/null`;
	const files = found.files ?? folderFiles(dir);
	if (found.workspace) console.error(`oven › the npm workspace ${found.workspace} (--folder: only this folder)`);
	console.error(`oven › ${name} · ${image} · ${files.length} files · ${command}`);
	const { code } = await ssh(oven.host, script, { input: tarStream(found.root, files), compress: true });
	if (code !== 0) return code;
	const url = `https://${name}.${oven.domain}`;
	if (opts["no-wait"]) {
		console.log(url);
		console.error(`oven › starting; oven logs ${name} -f to follow. It listens on 0.0.0.0:$PORT (${port}).`);
		return 0;
	}
	return waitForApp(oven, name, url, port, duration(opts.wait ?? "5m"));
}

/** The URL's status; Traefik's own 404 (no route to the app yet) as "no route". */
async function answerOf(url) {
	try {
		const r = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(6000) });
		const body = r.status === 404 ? (await r.text()).trim() : (r.body?.cancel(), "");
		return body === "404 page not found" ? "no route" : String(r.status);
	} catch (e) {
		return e.name === "TimeoutError" ? "timeout" : (e.cause?.code ?? "error");
	}
}

/**
 * Waits until the app listens on its port (asked on the oven, so it needs no DNS here), or its container stops
 * or restarts; on failure shows its last lines. Then its URL once: Traefik may need a moment for the route.
 */
async function waitForApp(oven, name, url, port, seconds) {
	console.error(`oven › waiting for ${name} to listen on ${port} (installing, starting; --no-wait: not)`);
	const end = Date.now() + seconds * 1000;
	const look = `s=$(docker inspect -f '{{.State.Running}} {{.RestartCount}} {{.State.ExitCode}} {{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}' ${name} 2>/dev/null) || exit 0
echo "$s"; set -- $s; [ -n "\${4:-}" ] && timeout 2 bash -c "exec 3<>/dev/tcp/$4/${Number(port)}" 2>/dev/null && echo listens`;
	for (;;) {
		const out = sshSync(oven.host, look).stdout.trim();
		const [running, restarts, exit] = (out.split("\n")[0] ?? "").split(" ");
		if (/\nlistens$/.test(out)) break;
		const gone = !out ? "is gone" : running !== "true" ? `stopped (exit ${exit})` : Number(restarts) > 0 ? `restarted ${restarts}×` : "";
		if (gone || Date.now() > end) {
			bad(`${name} ${gone || `did not listen on ${port} within ${age(seconds)}`}; its last lines:`);
			await ssh(oven.host, `docker logs --tail 30 ${name} 2>&1`);
			console.error(`oven › it must listen on 0.0.0.0:$PORT (${port}); oven debug ${name} for more`);
			return 1;
		}
		await new Promise((r) => setTimeout(r, 2000));
	}
	let answer = "";
	for (const routeEnd = Date.now() + 30_000; ; await new Promise((r) => setTimeout(r, 2000))) {
		answer = await answerOf(url);
		if (!/^(no route|502|504|timeout|error|ECONNREFUSED)$/.test(answer) || Date.now() > routeEnd) break;
	}
	console.log(url);
	if (/^[1-5]\d\d$/.test(answer)) ok(`${name} answers (${answer})`);
	else if (answer === "ENOTFOUND") warn(`${name} listens, but ${new URL(url).hostname} does not resolve here: a wildcard DNS record *.${oven.domain} (oven doctor)`);
	else warn(`${name} listens on the oven, but ${url} gives ${answer} (oven doctor)`);
	return 0;
}

export async function restart(opts, args) {
	const oven = requireOven();
	if (!args[0]) fail("Which app? oven restart <name>");
	const c = find(containers(oven.host), args[0]);
	if (c.kind === "stack") return compose(oven, c.project, "restart");
	if (c.kind !== "app") { sshSync(oven.host, `docker restart ${c.name}`); ok(`${c.name} restarted`); return 0; }
	const l = c.labels;
	const words = JSON.parse(Buffer.from(l["oven.cmd"] ?? "W10=", "base64").toString());
	const env = JSON.parse(Buffer.from(l["oven.env"] ?? "W10=", "base64").toString());
	if (!existsSync(l["oven.dir"] ?? "")) fail(`${c.name} came from ${l["oven.dir"]}, which is not here: oven up again from its folder`);
	return up({ ...opts, image: opts.image ?? (l["oven.image"] || undefined), env: opts.env ?? env, folder: opts.folder ?? (l["oven.folder"] === "1") }, [`${c.name}:${l["oven.port"]}`, ...words], l["oven.dir"]);
}

export async function down(opts, args) {
	const oven = requireOven();
	if (!args[0]) fail("Which app or stack? oven down <name>");
	const list = containers(oven.host);
	if (list.some((c) => c.kind === "stack" && c.project === args[0])) {
		const code = await compose(oven, args[0], "down");
		if (code === 0) sshSync(oven.host, `rm -rf ${STACKS}/${args[0]}`);
		return code;
	}
	const c = find(list, args[0]);
	if (!opts.silent) await ssh(oven.host, `docker logs --tail 50 ${c.name} 2>&1`);
	sshSync(oven.host, `docker rm -fv ${c.name}`);
	ok(`${c.name} removed`);
	return 0;
}

async function compose(oven, stack, action) {
	const { code } = await ssh(oven.host, `cd ${STACKS}/${stack} 2>/dev/null || { echo 'not deployed with oven: ~/${STACKS}/${stack} missing' >&2; exit 1; }; docker compose -p ${q(stack)} ${action}`);
	return code;
}

// --- deploy ----------------------------------------------------------------------------------------------------

export async function deploy(opts, args) {
	const oven = requireOven();
	const project = loadProject();
	const d = project.config.deploy ?? {};
	const stack = args[0] ?? d.stack ?? projectName(project.dir);
	if (!NAME.test(stack)) fail(`"${stack}" is no stack name (a-z, 0-9, -)`);
	if (d.prepare && !opts["no-prepare"]) local(d.prepare, project.dir);
	const dir = resolve(project.dir, (opts.dir ?? d.dir ?? ".").replace("{tmp}", tmpdir()));
	if (!existsSync(join(dir, "docker-compose.yml")) && !existsSync(join(dir, "compose.yaml")) && !existsSync(join(dir, "compose.yml")) && !existsSync(join(dir, "docker-compose.yaml")))
		fail(`No compose file in ${dir}`);
	const files = folderFiles(dir);
	console.error(`oven › stack ${stack} · ${files.length} files from ${dir}`);
	const script = `set -e; mkdir -p ${STACKS}/${stack}; cd ${STACKS}/${stack}; find . -mindepth 1 -maxdepth 1 -exec rm -rf {} +; tar -x
${d.before ? `${d.before}\n` : ""}docker compose -p ${q(stack)} up -d --build --remove-orphans
docker compose -p ${q(stack)} ps --format 'table {{.Name}}\t{{.Status}}'`;
	const { code } = await ssh(oven.host, script, { input: tarStream(dir, files), compress: true });
	if (code !== 0) return code;
	// the URLs of the config are pages that must be there; the stack's own Traefik URLs may answer 4xx at their root
	const urls = d.urls ?? containers(oven.host).filter((c) => c.kind === "stack" && c.project === stack).flatMap((c) => c.urls);
	return checkUrls(urls, Number(opts.wait ?? 90), Boolean(d.urls));
}

/** Whether a URL's answer counts: 1xx-3xx; with strict false 4xx too (a server that answers, no page at its root). */
export function answered(code, strict) {
	return (strict ? /^[1-3]\d\d$/ : /^[1-4]\d\d$/).test(code);
}

/** Waits until each URL answers (max `seconds`), then says how they answer. */
async function checkUrls(urls, seconds, strict) {
	if (!urls.length) return 0;
	const end = Date.now() + seconds * 1000;
	let codes;
	for (;;) {
		codes = await probe(urls);
		if (Object.values(codes).every((c) => answered(c, strict)) || Date.now() > end) break;
		await new Promise((r) => setTimeout(r, 3000));
	}
	let failed = 0;
	for (const [url, c] of Object.entries(codes)) {
		if (answered(c, strict)) ok(`${url} ${c}`);
		else { bad(`${url} ${c}`); failed++; }
	}
	return failed ? 1 : 0;
}

// --- looking at the oven ----------------------------------------------------------------------------------------

export async function status(opts) {
	const oven = requireOven();
	const info = sshSync(oven.host, `echo "##up"; uptime -p; echo "##load"; cut -d' ' -f1-3 /proc/loadavg; echo "##cpu"; nproc
echo "##mem"; free -m | awk 'NR==2{print $2, $7}'; echo "##disk"; df -Pk / | awk 'NR==2{print $2, $3, $5}'
echo "##docker"; docker system df --format '{{.Type}}|{{.Size}}|{{.Reclaimable}}'; ${BUSY}`);
	if (info.code !== 0) fail(`the oven did not answer (${info.stderr.trim() || `ssh exit ${info.code}`}): oven doctor`);
	const s = Object.fromEntries(info.stdout.split("##").filter(Boolean).map((part) => {
		if (part.startsWith("busy")) return ["busy", part];
		const [key, ...lines] = part.trim().split("\n");
		return [key.trim(), lines.join("\n").trim()];
	}));
	const [memTotal, memFree] = (s.mem ?? "0 0").split(" ").map(Number);
	const [diskTotal, diskUsed, diskPct] = (s.disk ?? "0 0 -").split(" ");
	const gb = (kb) => `${(kb / 1048576).toFixed(0)} GB`;
	console.log(`${oven.host} · ${s.up ?? "?"} · load ${s.load ?? "?"} on ${s.cpu ?? "?"} CPUs · memory ${((memTotal - memFree) / 1024).toFixed(1)} of ${(memTotal / 1024).toFixed(1)} GB used · disk ${diskPct} (${gb(diskUsed)} of ${gb(diskTotal)})`);
	const busy = parseBusy(`##${s.busy ?? ""}`);
	if (busy) console.log(`now: ${busy.runs} run${busy.runs === 1 ? "" : "s"} running, load ${(busy.load / busy.cpus).toFixed(2)} per CPU${busy.runs || busy.load / busy.cpus >= 0.5 ? " (busy: timings slower than on a free oven)" : " (free)"}`);
	if (s.docker) console.log(`docker: ${s.docker.split("\n").map((l) => { const [t, size, rec] = l.split("|"); return `${t.toLowerCase()} ${size} (${rec.replace(/\s*\(.*\)/, "")} free to clean)`; }).join(", ")}`);
	console.log();
	return ps({ ...opts, probe: true });
}

export async function ps(opts) {
	const oven = requireOven();
	const list = containers(oven.host).sort((a, b) => order(a) - order(b) || a.name.localeCompare(b.name));
	if (!list.length) { console.log("No containers on the oven."); return 0; }
	const codes = opts.probe ? await probe(list.flatMap((c) => c.urls)) : {};
	const rows = [["NAME", "KIND", "PROJECT", "STATE", "AGE", "URL"]];
	for (const c of list) {
		const state = c.running ? (c.restarts ? `running (${c.restarts} restarts)` : "running") : `${c.state}${c.exitCode != null && c.state === "exited" ? ` (${c.exitCode})` : ""}`;
		const url = c.urls.map((u) => (codes[u] ? `${u} ${codes[u]}` : u)).join(" ");
		rows.push([c.name, leftover(c) ? "run, left over" : c.kind, c.project || "-", state, age(c.age), url || "-"]);
	}
	console.log(table(rows));
	const left = list.filter((c) => leftover(c) || (c.kind === "other" && !c.running));
	if (left.length) console.log(`\n${left.length} left over: oven clean`);
	return 0;
}
const order = (c) => ({ infra: 0, stack: 1, app: 2, run: 3, other: 4 })[c.kind] ?? 5;

export async function logs(opts, args) {
	const oven = requireOven();
	if (!args[0]) fail("Whose logs? oven logs <name> [-f]");
	const c = find(containers(oven.host), args[0]);
	const flags = [`--tail ${Number(opts.tail ?? 100)}`, opts.since ? `--since ${q(opts.since)}` : "", opts.follow ? "-f" : "", opts.timestamps ? "-t" : ""].filter(Boolean).join(" ");
	const { code } = await ssh(oven.host, `docker logs ${flags} ${c.name} 2>&1`, { tty: Boolean(opts.follow && process.stdout.isTTY) });
	return code;
}

export function sh(opts, args) {
	const oven = requireOven();
	if (!args[0]) fail("Into which container? oven sh <name>");
	const c = find(containers(oven.host), args[0]);
	if (!c.running) fail(`${c.name} is ${c.state}; oven debug ${c.name} shows why`);
	return sshInteractive(oven.host, `docker exec -it ${c.name} sh -c 'command -v bash >/dev/null && exec bash || exec sh'`);
}

export async function exec(opts, args) {
	const oven = requireOven();
	const [name, ...words] = args;
	if (!name || !words.length) fail("oven exec <name> -- <command>");
	const c = find(containers(oven.host), name);
	const { code } = await ssh(oven.host, `docker exec ${c.name} sh -c ${q(shellLine(words))}`);
	return code;
}

const SECRET = /(KEY|SECRET|TOKEN|PASSWORD|PASSWD|_PW|CREDENTIAL|AUTH)/i;

export async function debug(opts, args) {
	const oven = requireOven();
	if (!args[0]) fail("Which container? oven debug <name>");
	const c = find(containers(oven.host), args[0]);
	const r = c.raw;
	const st = r.State ?? {};
	const lines = [
		["name", c.name], ["kind", `${c.kind}${c.project ? ` · ${c.project}` : ""}${c.service ? ` · service ${c.service}` : ""}`], ["image", c.image],
		["state", `${st.Status}${st.ExitCode ? ` · exit ${st.ExitCode}` : ""}${st.OOMKilled ? " · killed: out of memory" : ""}${st.Error ? ` · ${st.Error}` : ""}`],
		["started", `${st.StartedAt ?? "-"}${st.FinishedAt && !st.Running ? ` · finished ${st.FinishedAt}` : ""}`],
		["restarts", `${c.restarts} (policy ${r.HostConfig?.RestartPolicy?.Name || "no"})`],
		...(st.Health ? [["health", `${st.Health.Status}: ${st.Health.Log?.at(-1)?.Output?.trim().slice(0, 200) ?? ""}`]] : []),
		["command", [...(r.Config?.Entrypoint ?? []), ...(r.Config?.Cmd ?? [])].join(" ").slice(0, 300)],
		["networks", Object.entries(r.NetworkSettings?.Networks ?? {}).map(([n, v]) => `${n} ${v.IPAddress}`).join(", ") || "-"],
		["ports", Object.keys(r.Config?.ExposedPorts ?? {}).join(", ") || "-"],
		["urls", c.urls.join(" ") || "-"],
		["mounts", (r.Mounts ?? []).map((m) => `${m.Name ? m.Name.slice(0, 12) : m.Source} → ${m.Destination}`).join(", ") || "-"],
		["env", (r.Config?.Env ?? []).map((e) => { const [k] = e.split("="); return SECRET.test(k) ? `${k}=•••` : e; }).join("\n         ")],
		["labels", Object.entries(c.labels).filter(([k]) => /^oven\.(kind|project|dir|port|timeout|started)$|^traefik\.http\.routers\..*\.rule$/.test(k)).map(([k, v]) => `${k}=${v}`).join("\n         ") || "-"]
	];
	console.log(lines.map(([k, v]) => `${k.padEnd(8)} ${v}`).join("\n"));
	console.log("\nlast 50 log lines:");
	await ssh(oven.host, `docker logs --tail 50 ${c.name} 2>&1`);
	return 0;
}

// --- keeping it tidy ---------------------------------------------------------------------------------------------

export async function clean(opts) {
	const oven = requireOven();
	const list = containers(oven.host);
	const go = list.filter((c) => leftover(c) || (c.kind === "other" && !c.running) || (opts.all && ["app", "other", "run"].includes(c.kind)));
	const stacks = opts.all ? [...new Set(list.filter((c) => c.kind === "stack").map((c) => c.project))] : [];
	const prune = ["docker image prune -f", "docker builder prune -f --filter until=168h", "docker volume prune -f"];
	if (opts.all) prune.push("docker image prune -af --filter until=168h");
	console.log(go.length || stacks.length ? "Goes:" : "No containers to remove.");
	for (const c of go) console.log(`  ${c.name}  ${leftover(c) ? "run, left over" : c.kind}  ${c.state}  ${age(c.age)}`);
	for (const s of stacks) console.log(`  stack ${s} (docker compose down)`);
	const running = list.filter((c) => c.kind === "run" && c.running && !leftover(c) && !opts.all);
	for (const c of running) console.log(`Stays: ${c.name}, a run still running (${age(c.age)} of its ${age(c.timeout)}): oven stop ${c.name} ends it`);
	// the shared npm cache (volume oven-npm) and the kept node_modules (oven-modules): emptied, unless a run is
	// installing from them right now
	const busy = list.some((c) => c.kind === "run" && c.running && !go.includes(c));
	console.log(`Then: unused images${opts.all ? " (also tagged ones unused for a week)" : " (untagged)"}, build cache older than a week, unused anonymous volumes`
		+ `${busy ? "; the npm cache, the kept node_modules and UI5 libraries stay (a run is using them)" : ", the npm cache, the kept node_modules and UI5 libraries (the next run downloads again)"}.`);
	if (opts["dry-run"]) return 0;
	if (!(await confirm("Clean up?", opts.yes))) return 1;
	const script = [
		go.length ? `docker rm -fv ${go.map((c) => c.name).join(" ")} >/dev/null` : "",
		...stacks.map((s) => `(cd ${STACKS}/${s} 2>/dev/null && docker compose -p ${q(s)} down) || docker rm -fv $(docker ps -aq --filter label=com.docker.compose.project=${s}) >/dev/null`),
		...prune.map((p) => `${p} | grep -i 'total reclaimed' || true`),
		busy ? "" : `docker volume inspect oven-npm >/dev/null 2>&1 && docker run --rm -v oven-npm:/npm ${q(oven.image)} sh -c 'echo "npm cache: $(du -sh /npm | cut -f1) freed"; rm -rf /npm/_cacache /npm/_npx /npm/_logs' || true`,
		busy ? "" : `docker volume inspect oven-modules >/dev/null 2>&1 && docker run --rm -v oven-modules:/m ${q(oven.image)} sh -c 'echo "kept node_modules: $(du -sh /m | cut -f1) freed"; find /m -mindepth 1 -delete' || true`,
		busy ? "" : `docker volume inspect oven-ui5 >/dev/null 2>&1 && docker run --rm -v oven-ui5:/m ${q(oven.image)} sh -c 'echo "UI5 libraries: $(du -sh /m | cut -f1) freed"; find /m -mindepth 1 -delete' || true`
	].filter(Boolean).join("\n");
	const { code } = await ssh(oven.host, script);
	if (code === 0) ok(`${go.length} containers${stacks.length ? `, ${stacks.length} stacks` : ""} removed`);
	return code;
}

export async function reboot(opts) {
	const oven = requireOven();
	if (opts.oven || opts.box) { // --box: its old name
		if (!(await confirm(`Reboot the oven (${oven.host})? Apps with a restart policy come back.`, opts.yes))) return 1;
		sshSync(oven.host, "sudo -n systemctl reboot || sudo -n reboot");
		sshClose(oven.host);
		console.error("oven › rebooting, waiting for the oven");
		return (await waitForOven(oven)) ? status({}) : 1;
	}
	const list = containers(oven.host).filter((c) => c.kind === "app" || c.kind === "stack");
	if (!list.length) { console.log("No apps or stacks on the oven."); return 0; }
	const { code } = await ssh(oven.host, `docker restart ${list.map((c) => c.name).join(" ")} >/dev/null`);
	if (code === 0) ok(`restarted ${list.map((c) => c.name).join(", ")}`);
	return code;
}

export async function reset(opts) {
	const oven = requireOven();
	if (!oven.server) fail("No server set (the machine that runs the oven): oven init");
	const name = oven.lxc ?? "dev";
	if (!(await confirm(`Restore ${name} on ${oven.server} to its clean snapshot? Everything on the oven since then is lost (apps, stacks, images).`, opts.yes))) return 1;
	sshClose(oven.host);
	const code = sshInteractive(oven.server, `sudo lxc restore ${name} clean && (sudo lxc start ${name} 2>/dev/null; true)`);
	if (code !== 0) return code;
	return (await waitForOven(oven)) ? status({}) : 1;
}

async function waitForOven(oven, seconds = 300) {
	await new Promise((r) => setTimeout(r, 8000));
	for (const end = Date.now() + seconds * 1000; Date.now() < end; await new Promise((r) => setTimeout(r, 4000))) {
		if (sshSync(oven.host, "docker info >/dev/null 2>&1").code === 0) { ok("the oven is back"); return true; }
	}
	bad(`the oven did not come back within ${seconds / 60} minutes`);
	return false;
}

export function shell() {
	return sshInteractive(requireOven().host);
}

// --- setting up ----------------------------------------------------------------------------------------------------

/** oven agent: oven's instructions into this project's CLAUDE.md / AGENTS.md; -g: into each agent's global file\n * (~/.claude/CLAUDE.md, ~/.codex/AGENTS.md, ~/.gemini/GEMINI.md); --print: only show them. */
export function agent(opts) {
	if (opts.global) {
		const block = agentBlock({ domain: loadOven().domain, global: true });
		if (opts.print) { console.log(block); return 0; }
		const [written, found] = writeGlobalAgentFiles(block);
		if (!found.length) fail("no coding agent found here (~/.claude, ~/.codex, ~/.gemini)");
		if (written.length) ok(`oven's instructions in ${written.join(", ")}`);
		else ok("the global agent files are up to date");
		return 0;
	}
	const project = loadProject();
	const pkg = join(project.dir, "package.json");
	const scripts = existsSync(pkg) ? JSON.parse(readFileSync(pkg, "utf8")).scripts ?? {} : {};
	const block = agentBlock({ domain: loadOven().domain, scripts, deploy: Boolean(project.config.deploy) });
	if (opts.print) { console.log(block); return 0; }
	const written = writeAgentFiles(project.dir, block);
	if (written.length) ok(`oven's instructions in ${written.join(" and ")} (${project.dir})`);
	else ok("the agent files are up to date");
	return 0;
}

export async function init(opts) {
	const oven = loadOven();
	console.log("The oven: a Linux machine with Docker and Traefik that you reach over ssh (oven server sets one up).");
	const host = opts.host ?? await ask("ssh login of the oven (user@address)", oven.host);
	const domain = opts.domain ?? await ask("domain of its apps (<name>.<domain>)", oven.domain);
	const server = opts.server ?? await ask("ssh login of the machine that runs it as an LXD container (for oven reset; empty: none)", oven.server);
	const file = saveOven({ host, domain, ...(server ? { server } : {}) });
	ok(`saved ${file}`);
	const code = await doctor(opts);
	console.log("In a project: oven agent tells its coding agents (CLAUDE.md, AGENTS.md) to use oven.");
	return code;
}

export async function doctor() {
	const oven = loadOven();
	let problems = 0;
	const say = (good, text, hint) => { if (good) ok(text); else { bad(hint ? `${text}: ${hint}` : text); problems++; } };
	say(Boolean(oven.host), oven.host ? `oven ${oven.host} (${globalPath()})` : "no oven set", "oven init");
	if (!oven.host) return 1;
	const r = sshSync(oven.host, "echo ok; docker version --format '{{.Server.Version}}' 2>&1; docker compose version --short 2>&1; grep -c avx2 /proc/cpuinfo; nproc; docker network inspect web >/dev/null 2>&1 && echo web || echo no-web; docker ps --filter ancestor=traefik:v3 -q | head -1; sudo -n true 2>/dev/null && echo sudo || echo no-sudo");
	const [hello, dockerV, composeV, avx2, cpus, web, traefik, sudo] = r.stdout.trim().split("\n");
	say(hello === "ok", "ssh to the oven", r.stderr.trim().split("\n").pop() || `exit ${r.code}`);
	if (hello !== "ok") {
		console.log("  oven needs ssh without questions: a key (ssh-copy-id), or on macOS the Keychain helper from oven server (askpass-keychain).");
		return 1;
	}
	say(/^\d+\./.test(dockerV ?? ""), `Docker ${dockerV}`, "Docker missing, or the user is not in the docker group");
	say(/^v?\d+\./.test(composeV ?? ""), `Docker Compose ${composeV}`, "needed by oven deploy");
	say(web === "web", `Docker network ${oven.network}`, `docker network create ${oven.network}`);
	say(Boolean(traefik), "Traefik runs", "apps get no https URL (oven server sets it up)");
	if (avx2 === "0") warn(`the oven's CPU (${cpus} cores) has no AVX2: Electron's own unzip crashes under Node 26; tests with "electron": true unpack it with Python`);
	if (sudo !== "sudo") warn("no sudo without a password on the oven: oven reboot --oven will not work");
	if (oven.domain) {
		const probeHost = `oven-doctor.${oven.domain}`;
		try {
			const { address: ip } = await lookup(probeHost);
			const want = address(oven.host);
			say(!/^\d+\.\d+\.\d+\.\d+$/.test(want) || ip === want, `*.${oven.domain} → ${ip}`, `should be ${want} (a wildcard DNS record; Chrome's secure DNS may skip your router)`);
		} catch {
			say(false, `*.${oven.domain} does not resolve`, `add a wildcard record *.${oven.domain} → ${address(oven.host)}`);
		}
		const cert = await certificate(probeHost);
		if (cert.error) say(false, `https on *.${oven.domain}`, cert.error);
		else {
			const days = Math.floor((Date.parse(cert.valid_to) - Date.now()) / 86400000);
			say(cert.authorized && days > 7, `certificate for *.${oven.domain}, ${days} days left`, cert.authorized ? "renews soon; Traefik should have renewed it" : `not trusted: ${cert.reason}`);
		}
	} else warn("no domain set: oven up has no URLs (oven init)");
	console.log(problems ? `${problems} problem${problems > 1 ? "s" : ""}` : "All good.");
	return problems ? 1 : 0;
}

function certificate(host) {
	return new Promise((done) => {
		const socket = connect({ host, port: 443, servername: host, timeout: 8000, rejectUnauthorized: false }, () => {
			const cert = socket.getPeerCertificate();
			done({ valid_to: cert.valid_to, authorized: socket.authorized, reason: socket.authorizationError });
			socket.end();
		});
		socket.on("timeout", () => { done({ error: "no answer on port 443" }); socket.destroy(); });
		socket.on("error", (e) => done({ error: e.code ?? e.message }));
	});
}

export function server(opts, args) {
	const target = resolve(args[0] ?? "lab-server");
	if (existsSync(target) && readdirSync(target).length && !opts.force) fail(`${target} is not empty (--force writes over it)`);
	cpSync(join(pkgDir, "server"), target, { recursive: true, force: true });
	for (const f of readdirSync(target)) if (/\.sh$|^askpass-keychain$/.test(f)) chmodSync(join(target, f), 0o755);
	ok(`wrote ${target}`);
	console.log(`
Turns an old laptop into the oven (Ubuntu Server, LXD: a GitHub runner "ci" and the oven "dev" with Docker
and Traefik, https://<name>.<your domain>). The whole story: ${join(target, "README.md")}

  1. Fill in ${join(target, "lab.env")} (from lab.env.example).
  2. On the laptop's macOS:  bash make-lab-installer.sh        (asks before it erases anything)
  3. Boot it holding Option, pick "EFI Boot", answer yes. The first boot builds the lab (~20 min).
  4. Here: oven init, then oven doctor.

On a plain Ubuntu Server instead: copy lab-setup.sh there and run  sudo bash lab-setup.sh`);
	return 0;
}
