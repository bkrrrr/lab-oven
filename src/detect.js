// What oven works out from the project itself, so that `oven run npm test` needs no config: the npm workspace the
// folder belongs to (sent whole, as npm sees it here), and from its dependencies the image (Playwright's) and
// Electron (unpacked so it starts on old CPUs, a virtual display).
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, posix, relative, resolve, sep } from "node:path";
import { folderFiles, gitFiles, walkFiles } from "./pack.js";
import { fail } from "./util.js";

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

/**
 * The npm workspace `dir` is a member of: { root, members }, or null. When more than one lists it (a repo that is
 * a workspace of its own, inside a bigger one that lists its packages too), the one installed here: the nearest
 * with node_modules, else the nearest.
 */
export function findWorkspace(dir) {
	const here = resolve(dir);
	const found = [];
	for (let up = dirname(here); up !== dirname(up); up = dirname(up)) {
		const pkg = readJson(join(up, "package.json"));
		if (!pkg?.workspaces) continue;
		const members = workspaceMembers(up, pkg.workspaces);
		if (members.includes(here)) found.push({ root: up, members });
		else if (!found.length) return null; // the nearest workspace root does not list it: npm would not see one either
	}
	return found.find((ws) => isDir(join(ws.root, "node_modules"))) ?? found[0] ?? null;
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
	return [...new Set(files)]; // a member inside another (a repo's own workspace listed too) comes once
}

/** The project's dependencies by name (dependencies, devDependencies, optionalDependencies). */
function deps(dir) {
	const pkg = readJson(join(dir, "package.json")) ?? {};
	return new Set(Object.keys({ ...pkg.dependencies, ...pkg.devDependencies, ...pkg.optionalDependencies }));
}

/**
 * What to send and how to run, for a command in `dir`.
 * @returns {{ root: string, files?: string[], cwd: string, installAt: string, workspace: string|null, playwright: boolean, electron: boolean, ui5: boolean }}
 */
export function detect(dir, { folderOnly = false } = {}) {
	// a workspace root's command may run any of its members' scripts (npm test -w test): their dependencies count
	const own = readJson(join(dir, "package.json"))?.workspaces;
	const sets = [deps(dir), ...(own ? workspaceMembers(dir, own).map(deps) : [])];
	const uses = (names) => sets.some((d) => names.some((n) => d.has(n)));
	const found = {
		playwright: uses(["playwright", "@playwright/test", "playwright-core"]),
		electron: uses(["electron"]),
		ui5: uses(["@ui5/cli"])
	};
	const ws = folderOnly ? null : findWorkspace(dir);
	if (!ws) return { ...found, root: dir, cwd: ".", installAt: ".", workspace: null };
	// Electron installed by any member is in the one node_modules, and a test here may start it (a test package
	// next to the app's): it is unpacked whoever asks for it
	found.electron ||= ws.members.some((m) => deps(m).has("electron"));
	found.ui5 ||= ws.members.some((m) => deps(m).has("@ui5/cli"));
	return { ...found, root: ws.root, files: workspaceFiles(ws), cwd: relative(ws.root, dir), installAt: ".", workspace: ws.root };
}

const inside = (path, dir) => path === dir || path.startsWith(dir.endsWith(sep) ? dir : dir + sep);

/**
 * --add: more folders go along, at the same place relative to the project as here. A folder inside what goes
 * goes as it is (built output git ignores, but node_modules); one outside as git would commit it (a sibling repo),
 * and then the container's /app is the folder both are in. Added folders are not installed.
 * @param {ReturnType<typeof detect>} found
 * @param {string[]} folders
 */
export function addFolders(found, folders) {
	const root = found.root;
	const dirs = folders.map((f) => resolve(f));
	for (const d of dirs) if (!isDir(d)) fail(`--add ${d}: no such folder`);
	let base = root;
	for (const d of dirs) while (!inside(d, base)) base = dirname(base);
	const lead = relative(base, root);
	const files = new Set((found.files ?? folderFiles(root)).map((f) => (lead ? `${lead}/${f}` : f)));
	const added = [];
	for (const d of dirs) {
		const list = inside(d, root) && !existsSync(join(d, ".git")) ? walkFiles(d) : folderFiles(d);
		const prefix = relative(base, d);
		for (const f of list) files.add(prefix ? `${prefix}/${f}` : f);
		added.push({ dir: d, files: list.length });
	}
	return {
		...found, root: base, files: [...files], added,
		cwd: posix.join(lead || ".", found.cwd), installAt: posix.join(lead || ".", found.installAt)
	};
}

/** Folders a test run leaves that come back here, as after a run here. */
export const RESULTS = ["test-results", "playwright-report", "blob-report", "coverage"];
