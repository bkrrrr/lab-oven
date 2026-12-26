# lab-oven

`oven run npm test` is `npm test`, on your own oven. An oven is a Linux machine of yours with Docker and Traefik,
reached over ssh. Your project goes into a fresh container on it, with your uncommitted changes. You see the output as it comes, the exit code is yours, and the test results come
back. Apps get a real https name.

```sh
npm i -g lab-oven
oven init          # the oven's ssh login and domain, then a check
```

Needs Node 26, `ssh` and `tar`. The oven needs Docker and Traefik; `oven setup` builds one (below).

## Use

```sh
oven run npm test                  # any npm script: oven run npm run e2e
oven run --brief npm test          # for coding agents: the summary and each failure; the full output in .oven/runs/
oven up shop                       # npm start at https://shop.<domain>, once it listens
oven up shop:5173 -- npm run dev -- --host
oven down shop
oven deploy                        # a compose stack (see Deploy)
```

No config. oven works out from the project:

- **what goes:** the files git would commit, uncommitted changes included. A folder in an npm workspace takes
  the whole workspace along and installs at its root, as npm does here (`--folder`: only this folder).
- **the image:** Playwright's for the project's version when it uses Playwright (from `node_modules`, or from
  `package-lock.json` when it is not installed here), else `node:26` (Debian with git, curl and build tools; the
  slim image lacks git).
- **the install:** `npm ci`, with npm's cache shared by all runs. What `npm ci` installed is kept per lockfile
  (and image and folder; the last 4), and the next run with that lockfile unpacks it instead of installing.
  Projects whose own `package.json` has install scripts (`prepare`, `postinstall`, …) are installed every time;
  `--no-cache` installs anyway.
- **UI5:** with `@ui5/cli` in the project, the framework libraries it downloads are kept for all runs.
- **Electron:** a virtual display, and its binary unpacked so it also starts on old CPUs.
- **the results:** `test-results`, `playwright-report`, `blob-report` and `coverage` come back into your folder.
  Two `playwright test` commands in one run leave only the second's `test-results`: use one with several
  projects, or `--get` for the first one's folder.
- **apps** (`oven up`) take the workspace along as well, and the command waits until the app listens on its port
  (checked on the oven, so it works before DNS does). If it stops or does not listen, you see its last lines.

A run ends when its command ends; what it started in the background ends with it. A command that does not end
(it waits for a server it started, or on that server's open pipes) runs into its timeout, and oven then lists
what was still running.

A run lasts as long as `oven run` here does. Ctrl-C, a killed process or a closed laptop end it on the oven too:
a watcher there notices that its ssh session is gone and removes the container. A run that outlived its timeout
is left over for `oven clean`; `oven stop <run>` ends one by hand.

`oven run` says so when the oven is busy (other runs, high load): timings, such as test time limits, are then
slower than on a free oven.

npm downloads are retried (5 times), and an install that fails on a network error runs once more.

A test that needs a server starts it itself (Playwright's `webServer`, or a small script), so it runs the same
here and on the oven. Apps listen on `0.0.0.0` and `$PORT`.

| Option of run | |
|---|---|
| `--image <name>` | another image (`DEV_IMAGE` works too) |
| `--folder` | only this folder, not its npm workspace |
| `--add <folder>` | this folder too, at its place relative to the project. Inside the project: as it is, gitignored output included (but `node_modules`); outside: as git would commit it, a sibling repo with your changes. Added folders are not installed |
| `--no-cache` | `npm ci` even when node_modules for this lockfile are kept |
| `-q`, `--quiet` | only the command's output, no `oven ›` lines (for `\| grep`) |
| `--install auto\|none\|"<cmd>"` | auto: `npm ci`, else `npm install` |
| `--brief` | for coding agents: the summary and each failure (title, location, first error lines), at most ~25 KB. The whole output goes to `.oven/runs/<id>/output.log`, named on the last line with the exit code (which is oven's own) |
| `--get <path>` | copy something else out of the container (into `.oven/runs/<id>/`) |
| `--keep` | keep the container for `oven sh` and `oven debug` |
| `--expose <name>[:port]` | `https://<name>.<domain>` to the run's port while it runs (a server inside the run, for a phone) |
| `--env K=V`, `--timeout 2h`, `--xvfb`, `--electron` | `--timeout` defaults to 60m (`timeout` in the oven's config): usually right |
| `--docker` | only when the run starts containers itself (`docker build`/`run`, compose): the oven's Docker in the run (its socket, its `docker` CLI with buildx and compose), on the host's network, so a container the run starts is at `localhost`, as on a CI runner. Bind mounts name the host's paths. The run controls the oven's Docker: for your own projects only; not with `--expose` |

## The oven

```sh
oven status          # load, memory, disk, how busy it is now; every container with its age and its URL's answer
oven logs shop -f    # --since 10m, --tail 200
oven sh shop         # a shell in it; oven exec shop -- ls /app
oven debug shop      # why it is not running: exit code, out of memory, restarts, last logs
oven clean           # left over runs, old images and build cache, the npm cache, kept node_modules and UI5 libraries; --all: apps and stacks too
oven reboot          # restarts apps and stacks; --oven: the oven itself
oven reset           # back to the clean snapshot
oven doctor          # ssh, Docker, Traefik, DNS, certificate
```

## Deploy

The one thing that needs a config: which compose stack goes to the oven. In `oven.config.json` next to
`package.json` (or `"oven"` in it):

```json
{ "deploy": { "stack": "shop", "dir": ".", "urls": ["https://shop.dev.example.com/"] } }
```

`oven deploy` sends `dir` to the oven, runs `docker compose up -d --build` and waits until the URLs answer.
`oven help deploy` shows the rest (`prepare` here first, `before` on the oven).

## Tell your coding agent

oven itself needs no config, but your coding agent has to be told to use it, or it runs `npm test` on your
laptop. That goes where every agent looks: the project's `CLAUDE.md` and `AGENTS.md`.

```sh
oven agent           # in the project: writes the block below into CLAUDE.md and AGENTS.md
oven agent -g        # for every project: into ~/.claude/CLAUDE.md, ~/.codex/AGENTS.md, ~/.gemini/GEMINI.md
```

It writes into the files that exist (`CLAUDE.md` when neither does), between two markers: running it again
replaces only that block, so a newer oven updates it. It lists the project's own test scripts, and `oven deploy`
when the project has one. `-g` writes the general version into the global file of each agent installed here (Claude
Code, Codex, Gemini CLI; AGENTS.md itself has no global place). `--print` only shows it:

```md
## Oven
Run tests and servers with oven, not here. oven sends this project (uncommitted changes too) to a fresh
container on the oven and keeps the exit code: do not redirect its output or echo $?.
- `oven run --brief npm test`, `oven run --brief npm run <script>`: npm on the oven. --brief prints the summary and each failure; the full output goes to the file named on its last line (.oven/runs/<id>/output.log)
- Add `--docker` only when the run starts containers itself. Leave `--timeout` out (60m is right). A run of minutes: in the background, and read its report when it ends.
- A test framework's own report comes back here too (Playwright: test-results/results.json): read it for the details of a failure.
- `oven up <name>[:port] -- <command>`: an app at https://<name>.dev.example.com, returns once it listens; `oven down <name>` removes it
- `oven run --expose <name>[:port] -- <command>`: a server inside a run at https://<name>.dev.example.com while it runs
- `oven logs <name>`, `oven debug <name>` when something is wrong; `oven status`, `oven clean`
Apps listen on 0.0.0.0 and $PORT. A test that needs a server starts it itself (Playwright's webServer).
```

## Setting up an oven

Any Ubuntu Server you can ssh to with sudo:

```sh
oven setup admin@192.168.1.142
```

It asks for the oven's IP, the domain, your DNS provider's keys (OVH) for the certificate, and optionally a
GitHub runner token, then builds:

- `dev`, the oven: its own IP on your network, Docker, and Traefik with a wildcard certificate;
- `ci`, a GitHub Actions runner that reaches the internet but not your network, with the tools of GitHub's
  `ubuntu-latest` installed by GitHub's own scripts (actions/runner-images): jobs written for GitHub's runners run here;
- a network watchdog on the server: every 5 minutes it checks that the router answers. If not, it reconnects;
  if that did not help 5 minutes later, it reboots the server, at most twice in 24 hours and never in the first
  15 minutes after a boot. Past that limit (the router or the line is down) it only reconnects.
  `journalctl -t lab-watchdog` on the server shows what it did. Old laptops' Wi-Fi can stall while it still
  shows "connected", and with it the oven, whose network goes through it;
- on an old Mac, fan control (mbpfan): without macOS the fan stays at its minimum however hot the CPU gets;
- a `clean` snapshot of both, for `oven reset`.

Then the oven is yours (config and your ssh key). Running it again repairs or completes a server.
`--only check|runner|ci-tools|traefik|key|watchdog|fan|snapshot` does one part, `--answers lab.env` answers from a file.

An old Mac laptop as the server: `oven server` writes an installer that turns it into one.

## Development

`npm test` runs the unit tests. `npm run test:setup` runs `oven setup` on a fresh Ubuntu VM and then uses the
new oven; CI does this when the setup changes.

## License

[MIT](LICENSE)
