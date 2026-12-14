#!/usr/bin/env node
// oven: put your project in, it comes out done. Run, test, deploy and look after your projects on your own oven: a Linux machine
// with Docker and Traefik, from the project folder you are in.
import { readFileSync } from "node:fs";
import * as commands from "../src/commands.js";
import { OvenError } from "../src/util.js";
import { parse, REST } from "../src/args.js";
import { setup } from "../src/setup.js";

const version = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

const HELP = `oven ${version}: put your project in the oven: your own Linux machine with Docker

  oven run [options] [--] <command>     this folder in a fresh container on the oven; exit code kept, removed afterwards.
                                        oven run npm test: npm, on the oven. The npm workspace, Playwright's image and
                                        Electron are found by themselves; test-results etc. come back here.
                                        A run of minutes: in the background; its exit code comes when it ends
  oven up <name>[:port] [-- command]    an app at https://<name>.<domain> (default: npm start, port 3000), from the
                                        npm workspace as oven run (--folder: only this folder); waits until it listens
                                        and shows its last lines if it does not (--wait 5m, --no-wait)
  oven restart <name> · oven down <name> [-s] · oven stop <run>  (a run ends anyway when its oven run here ends)
  oven deploy [stack] [--dir folder]    a compose stack: the folder to the oven, docker compose up --build (oven help deploy)
  oven status                           the oven (load, memory, disk, Docker, how busy it is now) and everything on it,
                                        with each URL's answer
  oven ps                               the containers only
  oven logs <name> [-f] [--since 10m] [--tail 100]
  oven sh <name> · oven exec <name> -- <command> · oven debug <name>
  oven clean [--all] [--dry-run] [--yes]  left over runs, exited containers, old images and build cache, the npm
                                        cache and the kept node_modules
  oven reboot [--oven] [--yes]          restarts all apps and stacks; --oven: the oven itself
  oven reset [--yes]                    the oven back to its clean snapshot (on the LXD server)
  oven agent [-g] [--print]             oven's instructions into this project's CLAUDE.md / AGENTS.md; again: updates them.
                                        -g: for every project, into ~/.claude/CLAUDE.md, ~/.codex/AGENTS.md, ~/.gemini/GEMINI.md
  oven ssh · oven doctor · oven init

Setting up an oven:
  oven setup user@server               builds it on an Ubuntu Server over ssh: LXD, the oven "dev" (Docker, Traefik,
                                       https://<name>.<domain>), a GitHub runner "ci"; then it becomes your oven
  oven setup [server] --only <step>    check (read-only), runner, ci-tools (the runner as GitHub's ubuntu-latest),
                                       traefik, key (your ssh key on the oven),
                                       watchdog (reconnect or reboot when the network stalls),
                                       fan (an old Mac's fan follows the CPU temperature: mbpfan), snapshot
  oven setup --answers lab.env         answers from a file instead of questions · --here: on this machine (Ubuntu)
  oven server [folder]                 the setup scripts as files (also the installer for an old Mac laptop)

Options of run:
  --image <name|playwright|node>   default: Playwright's image if the project uses it (its version from
                                   node_modules or package-lock.json), else node:26 (DEV_IMAGE)
  --folder                         only this folder, not the npm workspace it belongs to
  --add <folder>                   this folder too, at its place relative to the project: one inside as it is
                                   (gitignored output), one outside as git would commit it (a sibling repo)
  --install auto|none|"<command>"  auto: npm ci with a lockfile, else npm install; node_modules installed by
                                   npm ci are kept per lockfile and unpacked next time (--no-cache: install)
  -q, --quiet                      only the command's own output, no oven › lines (for pipes)
  --get <path>                     also copy this out of the container afterwards (into .oven/runs/<id>/)
  --keep                           leave the container (oven sh, oven debug; oven clean removes it)
  --expose <name>[:port]           https://<name>.<domain> to the run's port while it runs (PORT is set; default 3000)
  --xvfb  --electron               a virtual display; Electron unpacked so it starts on old CPUs
  --brief                          for agents: the summary and each failure (title, location, first error lines), at most
                                   ~25 KB; the full output is in .oven/runs/<id>/output.log, named on the last line with the exit code
  --docker                         only when the run starts containers itself (docker build/run, compose): the oven's Docker
                                   in the run, on the host's network, so a container it starts is at localhost (your own projects only)
  --env K=V  --timeout 60m         the timeout is 60m unless the oven says otherwise: usually right, leave it out

More: https://github.com/bkrrrr/lab-oven`;

const DEPLOY_HELP = `oven deploy reads "deploy" from oven.config.json (or "oven" in package.json), next to package.json:

{
  "deploy": {
    "stack": "shop",                              the name on the oven (default: the package name)
    "prepare": "node scripts/stage.mjs",          runs here first (a build, a staging folder)
    "dir": "{tmp}/shop-stack",                    the folder with the compose file (default: the project)
    "before": "docker rm -f old-container || true",  runs on the oven before docker compose up
    "urls": ["https://shop.dev.example.com/"]     must answer 2xx/3xx afterwards (default: the stack's Traefik URLs, 4xx allowed)
  }
}`;

const COMMANDS = {
	run: commands.run, up: commands.up, restart: commands.restart, down: commands.down, stop: commands.down,
	deploy: commands.deploy, status: commands.status, ps: commands.ps, logs: commands.logs, sh: commands.sh, exec: commands.exec,
	debug: commands.debug, clean: commands.clean, reboot: commands.reboot, reset: commands.reset, ssh: commands.shell,
	doctor: commands.doctor, init: commands.init, agent: commands.agent, server: commands.server, setup
};

async function main(argv) {
	const [name, ...rest] = argv;
	if (!name || name === "help" || name === "--help" || name === "-h") {
		console.log(rest[0] === "deploy" || rest[0] === "config" ? DEPLOY_HELP : HELP);
		return 0;
	}
	if (name === "--version" || name === "-v" || name === "version") { console.log(version); return 0; }
	const command = COMMANDS[name];
	if (!command) { console.error(`oven: no command "${name}" (oven help)`); return 2; }
	const { opts, args } = parse(rest, REST[name] ?? Infinity);
	if (opts.help) { console.log(name === "deploy" ? DEPLOY_HELP : HELP); return 0; }
	return (await command(opts, args)) ?? 0;
}

// oven status | head: the reader went away, so stop quietly
for (const stream of [process.stdout, process.stderr]) stream.on("error", (e) => { if (e.code === "EPIPE") process.exit(0); throw e; });

main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (e) => {
	console.error(e instanceof OvenError ? `oven: ${e.message}` : e);
	process.exitCode = e instanceof OvenError ? 1 : 70;
});
