// What oven works out from the project itself, so that `oven run npm test` needs no config: the npm workspace the
// folder belongs to (sent whole, as npm sees it here), and from its dependencies the image (Playwright's) and
// Electron (unpacked so it starts on old CPUs, a virtual display).
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { folderFiles, gitFiles } from "./pack.js";

const readJson = (file) => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; } };
const isDir = (path) => { try { return statSync(path).isDirectory(); } catch { return false; } };

/** A workspace's member folders (absolute): its patterns as npm reads them ("packages/*", "apps/web"). */
export function workspaceMembers(root, patterns) {
	const list = Array.isArray(patterns) ? patterns : patterns?.packages ?? [];
	const out = new Set();
	for (const pattern of list) {
		const clean = pattern.replace(/\/+$/, "");
		const star = clean.match(/^(.*?)\/\*\*?$/);
		const dirs = star
			? (isDir(join(root, star[1])) ? readdirSync(join(root, star[1])).map((d) => join(root, star[1], d)) : [])
			: [join(root, clean)];
		for (const d of dirs) if (existsSync(join(d, "package.json"))) out.add(resolve(d));
	}
	return [...out].sort();
}

/** The npm workspace `dir` is a member of: { root, members }, or null. */
export function findWorkspace(dir) {
	const here = resolve(dir);
	for (let up = dirname(here); up !== dirname(up); up = dirname(up)) {
		const pkg = readJson(join(up, "package.json"));
		if (!pkg?.workspaces) continue;
		const members = workspaceMembers(up, pkg.workspaces);
		if (members.includes(here)) return { root: up, members };
		return null; // the nearest workspace root does not list it: npm would not see one either
	}
	return null;
}

/**
 * The files of a workspace, relative to its root: the root's own (as git would commit them; outside git its
 * top-level files, without .npmrc), then each member's as git would commit them (a member may be a repo of its own).
 */
export function workspaceFiles(ws) {
	const under = ws.members.map((m) => `${relative(ws.root, m)}/`);
	const inMember = (f) => under.some((u) => f === u || f.startsWith(u));
	const own = gitFiles(ws.root)
		?? readdirSync(ws.root, { withFileTypes: true }).filter((e) => e.isFile() && e.name !== ".npmrc" && e.name !== ".DS_Store").map((e) => e.name);
	const files = own.filter((f) => !f.endsWith("/") && !inMember(f));
	for (const m of ws.members) {
		const prefix = relative(ws.root, m);
		for (const f of folderFiles(m)) if (!f.endsWith("/")) files.push(`${prefix}/${f}`);
	}
	return files;
}

/** The project's dependencies by name (dependencies, devDependencies, optionalDependencies). */
function deps(dir) {
	const pkg = readJson(join(dir, "package.json")) ?? {};
	return new Set(Object.keys({ ...pkg.dependencies, ...pkg.devDependencies, ...pkg.optionalDependencies }));
}

/**
 * What to send and how to run, for a command in `dir`.
 * @returns {{ root: string, files?: string[], cwd: string, installAt: string, workspace: string|null, playwright: boolean, electron: boolean }}
 */
export function detect(dir, { folderOnly = false } = {}) {
	const d = deps(dir);
	const found = {
		playwright: ["playwright", "@playwright/test", "playwright-core"].some((p) => d.has(p)),
		electron: d.has("electron")
	};
	const ws = folderOnly ? null : findWorkspace(dir);
	if (!ws) return { ...found, root: dir, cwd: ".", installAt: ".", workspace: null };
	return { ...found, root: ws.root, files: workspaceFiles(ws), cwd: relative(ws.root, dir), installAt: ".", workspace: ws.root };
}

/** Folders a test run leaves that come back here, as after a run here. */
export const RESULTS = ["test-results", "playwright-report", "blob-report", "coverage"];
