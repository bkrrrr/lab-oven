// oven setup: builds the lab on an Ubuntu server (LXD, the GitHub runner container ci, the oven dev with Docker
// and Traefik) from here, over ssh. Nothing needs installing there first: server/lab-setup.sh goes over, runs with
// sudo in your terminal (its questions and sudo's password are answered there, secrets hidden), and is kept as
// /opt/lab/lab-setup.sh. --here runs it on the machine oven runs on.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadOven, saveOven } from "./config.js";
import { sshClose, sshInteractive, sshSync } from "./ssh.js";
import { confirm, fail, ok, q, warn } from "./util.js";

const STEPS = ["all", "check", "runner", "ci-tools", "traefik", "key", "watchdog", "fan", "snapshot"];
const script = () => readFileSync(resolve(fileURLToPath(import.meta.url), "../../server/lab-setup.sh"), "utf8");

/** Your public ssh key, for ubuntu@dev (oven then logs in without a password). */
function publicKey() {
	for (const name of ["id_ed25519.pub", "id_ecdsa.pub", "id_rsa.pub"]) {
		const file = join(homedir(), ".ssh", name);
		if (existsSync(file)) return readFileSync(file, "utf8").trim();
	}
	return "";
}

export async function setup(opts, args) {
	const step = opts.only ?? "all";
	if (!STEPS.includes(step)) fail(`--only ${step}: the steps are ${STEPS.join(", ")}`);
	if (opts.here) return here(step, opts);
	const server = args[0] ?? loadOven().server ?? fail("Which server? oven setup user@server (an Ubuntu Server you can ssh to, with sudo)");

	const facts = sshSync(server, ". /etc/os-release 2>/dev/null; echo \"$ID $VERSION_ID\"; id -un; command -v sudo >/dev/null && echo sudo");
	if (facts.code !== 0) fail(`ssh ${server} failed: ${facts.stderr.trim().split("\n").pop()}`);
	const [os, user, sudo] = facts.stdout.trim().split("\n");
	if (!/^ubuntu /.test(os ?? "")) warn(`${server} runs ${os || "an unknown system"}; the setup is made for Ubuntu Server`);
	if (step !== "check" && sudo !== "sudo" && user !== "root") fail(`${server}: no sudo there`);
	if (step === "all" && !opts.yes && !(await confirm(`Set up the lab on ${server}? It installs LXD and builds the containers ci and dev (safe to re-run; done parts are skipped).`))) return 1;

	// the script travels in base64 (no quoting trouble), with the answers of --env and your public key
	const key = step === "all" || step === "key" ? `DEV_SSH_KEY=${q(publicKey())} ` : "";
	const b64 = (text) => q(Buffer.from(text).toString("base64"));
	const answers = opts.answers ? readFileSync(resolve(opts.answers), "utf8") : "";
	const token = step === "all" || step === "ci-tools" ? githubToken() : "";
	const install = `d=$(mktemp -d) && trap 'rm -rf "$d"' EXIT && echo ${b64(script())} | base64 -d > "$d/lab-setup.sh"${
		answers ? ` && (umask 077; echo ${b64(answers)} | base64 -d > "$d/lab.env")` : ""}${
		token ? ` && (umask 077; echo ${b64(token)} | base64 -d > "$d/gh.token")` : ""}`;
	const env = `${key}${answers ? `LAB_ENV="$d/lab.env" ` : ""}${token ? `GITHUB_TOKEN_FILE="$d/gh.token" ` : ""}`;
	const run = step === "check" || step === "key" // the lxd group is enough for these
		? `${env}bash "$d/lab-setup.sh" ${step}`
		: `sudo install -D -m 755 "$d/lab-setup.sh" /opt/lab/lab-setup.sh && sudo env ${env}LAB_ONLY=${step} bash /opt/lab/lab-setup.sh`;
	console.error(`oven › ${step === "check" ? "checking" : `setup (${step})`} on ${server}${["check", "key"].includes(step) ? "" : "; sudo may ask for your password there"}`);
	const code = sshInteractive(server, `${install} && ${run}`);
	if (code !== 0 || step === "check") return code;
	if (step === "all") return adopt(server);
	if (step === "runner") ok("runner step done (oven setup --only check shows it)");
	return 0;
}

/** A GitHub token for GitHub's install scripts in ci (ci-tools): its API allows 60 requests an hour per IP without one.
 *  GH_TOKEN, GITHUB_TOKEN or gh's login; none is fine. */
function githubToken() {
	const env = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
	if (env) return env;
	const r = spawnSync("gh", ["auth", "token"], { encoding: "utf8" });
	return r.status === 0 ? r.stdout.trim() : "";
}

/** After a full setup: the new oven becomes yours (oven init's config), then oven doctor. */
async function adopt(server) {
	sshClose(server); // a new login, so that the lxd group the setup gave you applies
	const r = sshSync(server, "lxc config device get dev eth0 ipv4.address; lxc exec dev -- sed -n 's/^DOMAIN=//p' /opt/traefik/.env");
	const [ip, domain] = r.stdout.trim().split("\n").map((l) => l.trim());
	const values = { DEV_IP: /^\d+\.\d+\.\d+\.\d+$/.test(ip ?? "") ? ip : "", DOMAIN: domain };
	if (!values.DEV_IP) {
		warn("could not read dev's address from LXD; set the oven up here with: oven init");
		return 0;
	}
	const oven = loadOven();
	const host = `ubuntu@${values.DEV_IP}`;
	if (oven.host && oven.host !== host && !(await confirm(`Your oven is ${oven.host} now; use ${host} instead?`))) return 0;
	const file = saveOven({ host, ...(values.DOMAIN ? { domain: values.DOMAIN } : {}), server });
	ok(`the oven is ${host} (${file})`);
	const { doctor } = await import("./commands.js");
	return doctor();
}

/** On the server itself (oven installed there). The oven's own IP is not reachable from here (ipvlan): oven run etc. work from your other machines. */
function here(step, opts) {
	if (process.platform !== "linux") fail("--here runs the setup on this machine; that needs Ubuntu (from your Mac: oven setup user@server)");
	const file = join(homedir(), ".oven-lab-setup.sh");
	writeFileSync(file, script(), { mode: 0o600 });
	const token = step === "all" || step === "ci-tools" ? githubToken() : "";
	const tokenFile = join(homedir(), ".oven-gh.token");
	if (token) writeFileSync(tokenFile, token, { mode: 0o600 });
	const args = step === "check"
		? ["bash", file, "check"]
		: ["sudo", "env", ...(opts.answers ? [`LAB_ENV=${resolve(opts.answers)}`] : []), ...(token ? [`GITHUB_TOKEN_FILE=${tokenFile}`] : []),
			`LAB_ONLY=${step}`, "bash", file];
	const r = spawnSync(args[0], args.slice(1), { stdio: "inherit" });
	spawnSync("rm", ["-f", file, tokenFile]);
	if (r.status === 0 && step === "all") console.log("\nOn your laptop: npm i -g lab-oven, then oven init (the oven's IP is not reachable from this server itself).");
	return r.status ?? 1;
}
