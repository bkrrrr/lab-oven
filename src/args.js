// Options and words of a command line. For run, up and exec the command to run starts at the first word after
// the leading ones (oven run npm test --watch: --watch is npm's), or after --.
import { OvenError } from "./util.js";

const VALUES = new Set(["image", "install", "env", "get", "add", "timeout", "dir", "since", "tail", "host", "domain", "server", "wait", "only", "answers", "expose"]);
const MULTI = new Set(["env", "get", "add"]);
const ALIAS = { f: "follow", s: "silent", y: "yes", t: "timestamps", h: "help", a: "all", e: "env", g: "global", q: "quiet" };
export const REST = { run: 0, up: 1, exec: 1 };

/**
 * @param {string[]} argv
 * @param {number} [restAfter]  how many words come before the command to run (none: no command)
 * @returns {{ opts: Record<string, any>, args: string[] }}
 */
export function parse(argv, restAfter = Infinity) {
	const opts = {};
	const args = [];
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === "--") { args.push(...argv.slice(i + 1)); break; }
		const long = /^--([a-z][a-z-]*)(?:=(.*))?$/.exec(a);
		const short = /^-([a-zA-Z])$/.exec(a);
		if (!long && !short) {
			if (args.length >= restAfter) { args.push(...argv.slice(i)); break; }
			args.push(a);
			continue;
		}
		const key = long ? long[1] : ALIAS[short[1]] ?? short[1];
		let value = true;
		if (VALUES.has(key)) {
			value = long?.[2] ?? argv[++i];
			if (value === undefined) throw new OvenError(`--${key} needs a value`);
		}
		if (MULTI.has(key)) (opts[key] ??= []).push(value);
		else opts[key] = value;
	}
	return { opts, args };
}
