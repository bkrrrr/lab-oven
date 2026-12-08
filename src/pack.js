// What goes to the oven: a folder as git would commit it (tracked and new files, .gitignore respected, your
// uncommitted changes included); a whole npm workspace is put together from such folders (detect.js).
import { spawn, spawnSync } from "node:child_process";
import { lstatSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";

const SKIP = new Set(["node_modules", ".DS_Store", "test-results", "playwright-report", "coverage", ".oven"]);

/** The files git would commit in `dir` (relative paths), or null when it is no git work tree. */
export function gitFiles(dir) {
	const r = spawnSync("git", ["ls-files", "-co", "--exclude-standard", "-z"], { cwd: dir, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
	if (r.status !== 0) return null;
	return r.stdout.split("\0").filter((f) => f && !f.split("/").some((part) => SKIP.has(part)) && exists(join(dir, f)));
}

const exists = (path) => { try { lstatSync(path); return true; } catch { return false; } };

/** Every file under `dir` but node_modules, reports and .DS_Store (a folder outside git). */
export function walkFiles(dir, base = dir) {
	const out = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (SKIP.has(entry.name)) continue;
		const path = join(dir, entry.name);
		if (entry.isDirectory()) out.push(...walkFiles(path, base));
		else out.push(relative(base, path));
	}
	return out;
}

export const folderFiles = (dir) => gitFiles(dir) ?? walkFiles(dir);

/** The files as a tar stream (macOS: without its ._ and extended attribute entries). */
export function tarStream(root, files) {
	const mac = process.platform === "darwin" ? ["--no-mac-metadata", "--no-xattrs"] : [];
	const child = spawn("tar", ["-c", ...mac, "-f", "-", "--null", "-T", "-"], {
		cwd: root, stdio: ["pipe", "pipe", "inherit"], env: { ...process.env, COPYFILE_DISABLE: "1" }
	});
	child.stdin.end(files.join("\0") + (files.length ? "\0" : ""));
	return child.stdout;
}
