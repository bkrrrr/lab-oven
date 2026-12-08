// Small helpers shared by the commands.
import { createInterface } from "node:readline/promises";

/** Quotes one word for a POSIX shell (the oven's sh, inside ssh). */
export const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

/** A command given as words (oven run npm test) as one shell line; one word is taken as a shell line itself. */
export const shellLine = (words) => (words.length === 1 ? words[0] : words.map(q).join(" "));

const ANSI = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07/g;
export const stripAnsi = (s) => s.replace(ANSI, "");

/** Seconds as "45s", "12m", "3h", "2d". */
export function age(seconds) {
	if (!Number.isFinite(seconds) || seconds < 0) return "-";
	if (seconds < 90) return `${Math.round(seconds)}s`;
	if (seconds < 90 * 60) return `${Math.round(seconds / 60)}m`;
	if (seconds < 36 * 3600) return `${Math.round(seconds / 3600)}h`;
	return `${Math.round(seconds / 86400)}d`;
}

/** "10m", "90s", "2h", "600" (seconds) as seconds. */
export function duration(text) {
	const m = /^(\d+)\s*([smhd]?)$/.exec(String(text).trim());
	if (!m) throw new Error(`not a duration: ${text} (e.g. 90s, 10m, 2h)`);
	return Number(m[1]) * { "": 1, s: 1, m: 60, h: 3600, d: 86400 }[m[2]];
}

/** Rows (arrays of strings) as aligned columns. */
export function table(rows) {
	const widths = [];
	for (const row of rows) row.forEach((cell, i) => { widths[i] = Math.max(widths[i] ?? 0, String(cell).length); });
	return rows.map((row) => row.map((cell, i) => (i === row.length - 1 ? String(cell) : String(cell).padEnd(widths[i]))).join("  ")).join("\n");
}

/** Asks yes/no on the terminal; without one, only --yes says yes. */
export async function confirm(question, yes) {
	if (yes) return true;
	if (!process.stdin.isTTY) {
		console.error(`${question} Not a terminal: add --yes to go ahead.`);
		return false;
	}
	const rl = createInterface({ input: process.stdin, output: process.stdout });
	const answer = await rl.question(`${question} [y/N] `);
	rl.close();
	return /^y(es)?$/i.test(answer.trim());
}

/** Asks for a value with a default. */
export async function ask(question, fallback) {
	const rl = createInterface({ input: process.stdin, output: process.stdout });
	const answer = await rl.question(fallback ? `${question} [${fallback}]: ` : `${question}: `);
	rl.close();
	return answer.trim() || fallback || "";
}

export class OvenError extends Error {}
export const fail = (message) => { throw new OvenError(message); };

export const ok = (text) => console.log(`✓ ${text}`);
export const bad = (text) => console.log(`✗ ${text}`);
export const warn = (text) => console.log(`! ${text}`);
