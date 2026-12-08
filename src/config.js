// Two configs: the oven (yours, ~/.config/lab-oven/config.json) and the project's (oven.config.json, or "oven" in
// package.json), found from the current folder upwards.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fail } from "./util.js";

export const globalPath = () => join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "lab-oven", "config.json");

const DEFAULTS = { image: "node:26-slim", network: "web", timeout: "60m" };

/**
 * The oven: host (user@address), domain (apps become <name>.<domain>), server (the machine that runs the oven as an
 * LXD container, for oven reset), image, network (Traefik's Docker network), timeout (of a run).
 * OVEN_HOST, OVEN_DOMAIN, OVEN_SERVER override; DEV_IMAGE is the image, as the dev script had it.
 */
export function loadOven() {
	const file = globalPath();
	const saved = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
	const oven = { ...DEFAULTS, ...saved };
	if (process.env.OVEN_HOST) oven.host = process.env.OVEN_HOST;
	if (process.env.OVEN_DOMAIN) oven.domain = process.env.OVEN_DOMAIN;
	if (process.env.OVEN_SERVER) oven.server = process.env.OVEN_SERVER;
	if (process.env.DEV_IMAGE) oven.image = process.env.DEV_IMAGE;
	return oven;
}

export function requireOven() {
	const oven = loadOven();
	if (!oven.host) fail("No oven yet: run oven init (or set OVEN_HOST=user@address).");
	return oven;
}

export function saveOven(values) {
	const file = globalPath();
	mkdirSync(dirname(file), { recursive: true });
	const saved = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
	writeFileSync(file, `${JSON.stringify({ ...saved, ...values }, null, 2)}\n`);
	return file;
}

/** The project's config, from `from` upwards: { dir, file, config }; config {} where there is none (dir: the git root or `from`). */
export function loadProject(from = process.cwd()) {
	for (let dir = resolve(from); ; dir = dirname(dir)) {
		const own = join(dir, "oven.config.json");
		if (existsSync(own)) return { dir, file: own, config: JSON.parse(readFileSync(own, "utf8")) };
		const pkg = join(dir, "package.json");
		if (existsSync(pkg)) {
			const json = JSON.parse(readFileSync(pkg, "utf8"));
			if (json.oven) return { dir, file: pkg, config: json.oven };
		}
		if (existsSync(join(dir, ".git")) || dirname(dir) === dir) return { dir: existsSync(join(dir, ".git")) ? dir : resolve(from), file: null, config: {} };
	}
}

/** The project's name on the oven: its package name without scope, else its folder's. */
export function projectName(dir) {
	try {
		const name = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).name;
		if (name) return name.replace(/^@[^/]+\//, "");
	} catch {}
	return dir.split(/[\\/]/).pop();
}
