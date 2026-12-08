// The oven's containers as oven sees them. Every container oven starts carries labels (oven.kind: run, app;
// oven.project, oven.started, oven.timeout), so status, logs and clean find them; compose stacks are known by
// compose's own labels, Traefik by its image.
import { sshSync } from "./ssh.js";
import { q, fail } from "./util.js";
import { userInfo } from "node:os";

/** Labels for `docker create` (as -l arguments, quoted for the oven's shell). */
export function labels(values) {
	return Object.entries({ "oven.user": userInfo().username, "oven.started": String(Math.floor(Date.now() / 1000)), ...values })
		.map(([k, v]) => `-l ${q(`${k}=${v}`)}`).join(" ");
}

/** All containers on the oven, inspected. */
export function containers(host) {
	const r = sshSync(host, "ids=$(docker ps -aq); [ -z \"$ids\" ] && echo '[]' || docker inspect $ids");
	if (r.code !== 0) fail(`the oven did not answer: ${r.stderr.trim() || `ssh exit ${r.code}`}`);
	return JSON.parse(r.stdout || "[]").map(describe);
}

/**
 * One container: name, kind (run, app, stack, infra, other), state, its age, the URLs Traefik routes to it.
 * @param {any} c  docker inspect's entry
 */
export function describe(c) {
	const l = c.Config?.Labels ?? {};
	const project = l["com.docker.compose.project"];
	const image = c.Config?.Image ?? "";
	const kind = l["oven.kind"] ?? (/(^|\/)traefik(:|$)/.test(image) ? "infra" : project ? "stack" : "other");
	const started = Number(l["oven.started"]) || Date.parse(c.Created) / 1000;
	const hosts = Object.entries(l).filter(([k]) => /^traefik\.http\.routers\.[^.]+\.rule$/.test(k))
		.flatMap(([, rule]) => [...rule.matchAll(/Host\(`([^`]+)`\)/g)].map((m) => m[1]));
	return {
		name: c.Name.replace(/^\//, ""), kind, project: l["oven.project"] ?? project ?? "", service: l["com.docker.compose.service"],
		state: c.State?.Status ?? "?", running: Boolean(c.State?.Running), exitCode: c.State?.ExitCode, restarts: c.RestartCount ?? 0,
		image, started, age: Date.now() / 1000 - started, timeout: Number(l["oven.timeout"]) || 0,
		urls: hosts.map((h) => `https://${h}/`), labels: l, raw: c
	};
}

/** A run that is over or has outlived its timeout (its ssh gone): left over, oven clean removes it. */
export const leftover = (c) => c.kind === "run" && (!c.running || (c.timeout && c.age > c.timeout + 120));

/** The container a name means: exact, else the one name that starts with it, else a compose service of that name. */
export function find(list, name) {
	const exact = list.find((c) => c.name === name);
	if (exact) return exact;
	const prefixed = list.filter((c) => c.name.startsWith(name) || c.service === name);
	if (prefixed.length === 1) return prefixed[0];
	if (prefixed.length > 1) fail(`"${name}" could be ${prefixed.map((c) => c.name).join(", ")}`);
	fail(`no container "${name}" on the oven (oven ps lists them)`);
}

/** The HTTP status of each URL (no redirects followed), 6 s each. */
export async function probe(urls) {
	return Object.fromEntries(await Promise.all(urls.map(async (url) => {
		try {
			const r = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(6000) });
			return [url, String(r.status)];
		} catch (e) {
			return [url, e.name === "TimeoutError" ? "timeout" : (e.cause?.code ?? "error")];
		}
	})));
}
