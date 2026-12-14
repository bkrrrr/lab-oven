// ssh to the oven: the system's ssh (your keys, ~/.ssh/config, SSH_ASKPASS with the Keychain), one shared
// connection (ControlMaster) so that commands after the first start at once.
import { spawn, spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { stripAnsi } from "./util.js";

// OVEN_SSH_OPTS: more ssh options, e.g. "-J me@server" for an oven behind another machine
const extra = () => (process.env.OVEN_SSH_OPTS ?? "").split(/\s+/).filter(Boolean);
const control = () => [...extra(), "-o", "ControlMaster=auto", "-o", `ControlPath=${join(homedir(), ".ssh", "oven-%C")}`, "-o", "ControlPersist=60"];
const base = (host, { tty = false, compress = false } = {}) => [
	...control(), "-o", "ConnectTimeout=15", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=4",
	...(compress ? ["-C"] : []), ...(tty ? ["-t"] : ["-T"]), host
];

/**
 * Runs a shell script on the oven.
 * @param {string} host
 * @param {string} script  run by the login shell there
 * @param {{ input?: import("node:stream").Readable, capture?: boolean, tty?: boolean, compress?: boolean, quiet?: boolean, plain?: boolean }} [options]
 *   capture: return stdout (stderr still shown unless quiet); plain: strip colours from what is shown
 * @returns {Promise<{ code: number, stdout: string }>}
 */
export function ssh(host, script, options = {}) {
	const { input, capture = false, tty = false, compress = false, quiet = false, plain = !process.stdout.isTTY } = options;
	return new Promise((resolvePromise, reject) => {
		const child = spawn("ssh", [...base(host, { tty, compress }), script], {
			stdio: [input ? "pipe" : tty ? "inherit" : "ignore", capture || plain ? "pipe" : "inherit", quiet ? "pipe" : plain ? "pipe" : "inherit"]
		});
		const chunks = []; // decoded at the end: a character split between two chunks stays whole
		if (input) {
			input.pipe(child.stdin);
			child.stdin.on("error", () => {});
		}
		if (child.stdout) child.stdout.on("data", (d) => { if (capture) chunks.push(d); else process.stdout.write(stripAnsi(String(d))); });
		if (child.stderr && !quiet) child.stderr.on("data", (d) => process.stderr.write(plain ? stripAnsi(String(d)) : d));
		child.on("error", reject);
		child.on("close", (code, signal) => resolvePromise({ code: code ?? (signal ? 130 : 1), stdout: Buffer.concat(chunks).toString("utf8") }));
	});
}

/** ssh as a child process with its stdout to read (e.g. docker cp out of a container). */
export const sshSpawn = (host, script) => spawn("ssh", [...base(host, { compress: true }), script], { stdio: ["ignore", "pipe", "inherit"] });

/** The same, waiting; for short questions to the oven. */
export function sshSync(host, script) {
	const r = spawnSync("ssh", [...base(host), script], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
	return { code: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

/** An interactive session (oven ssh, oven sh). */
export function sshInteractive(host, script) {
	const r = spawnSync("ssh", [...base(host, { tty: true }), ...(script ? [script] : [])], { stdio: "inherit" });
	return r.status ?? 1;
}

/** Ends the shared connection (before a reboot). */
export function sshClose(host) {
	spawnSync("ssh", [...control(), "-O", "exit", host], { stdio: "ignore" });
}

/** The address part of user@address. */
export const address = (host) => host.split("@").pop();
