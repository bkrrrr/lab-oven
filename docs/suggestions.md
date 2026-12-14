# Suggestions from use

Each one came up in real work. **Done in 0.2.0** (December 2026): all but Safari, as noted under each.

## `oven up` in the npm workspace

`oven run` sends the whole npm workspace (local packages with uncommitted changes), but `oven up` only the
folder. An app that bundles a workspace package (the homepage bundles ui5-playwright-gherkin-sandbox, which
bundles ui5-playwright-gherkin) then installs the published version from npm, not the change being tried.

- **Suggestion:** `oven up` finds the workspace as `oven run` does, with `--folder` for the old behaviour.
- **Done instead:** `oven run -- sh -c 'npm run build && (node serve.js 8080 &) && node measure.mjs'`, with the
  measuring script inside the run.

**0.2.0:** `oven up` sends the workspace as `oven run` does; `--folder` for only the folder (kept by `oven restart`).

## A URL for a server inside `oven run`

A run that starts a server (a built site, a test environment) cannot be reached from outside: no browser on
the Mac, no phone on the network. Checking a change on a real iPhone needs a URL.

- **Suggestion:** `oven run --expose <name>[:port]`: Traefik routes `https://<name>.<domain>` to the run's
  port while it runs. With `--keep` it stays until `oven down`.

**0.2.0:** `oven run --expose <name>[:port]`, while the run runs (`PORT` is set). Not kept with `--keep`: the server ends with the command.

## Retry npm's network errors

Two runs at once both installed from npm; one build failed on `Invalid response body while trying to fetch`
(an OpenUI5 theme package). The same run again passed.

- **Suggestion:** `npm ci` in a run with `--fetch-retries` set higher, and one retry of the install step on
  a network error (ECONNRESET, "Invalid response body", ETIMEDOUT), with a note in the output.

**0.2.0:** npm retries downloads 5 times (`NPM_CONFIG_FETCH_RETRIES`); an `npm ci` that fails on a network error runs once more, with a note.

## Timing-sensitive tests on a busy oven

A step time limit (ui5-playwright-gherkin's `ui5StepTimeLimit`) measures the machine as much as the code:
on the oven (4 CPUs, two browsers) a click took 150 to 330 ms; one step went from 1.0 to 1.4 s between two
runs. Limits had to leave room for that.

- **Suggestion:** `oven status` shows how busy the oven is now (load per CPU, running oven containers), and
  `oven run` says so when it starts on a busy oven ("2 other runs: timings will be slower"). The pool
  ([plan-pool.md](plan-pool.md)) would pick a free oven.

**0.2.0:** `oven status` has a line "now: N runs running, load per CPU"; `oven run` warns when other runs are running or the load is above 0.5 per CPU. A free oven to pick waits for the pool.

## Safari

Playwright's WebKit on Linux is not Safari: an iPhone check needs Safari on a Mac (Responsive Design Mode
with an iPhone user agent) or the iOS Simulator. An oven is Linux.

- **Suggestion:** an old Mac laptop as an oven of the pool (`oven server` already writes its installer) with
  `safaridriver` enabled: `oven run --on mac` for the Safari checks. Until then they run on the Mac itself.

Open.

## Smaller things

- **`oven up` output:** the URL is printed before the app listens; `oven up --wait` could wait for the
  first answer (as `oven deploy` checks its URLs) and print the build's last lines on failure.
- **Two test commands in one run:** the second `playwright test` empties `test-results/` before it comes
  back. Not oven's doing, but `--get` could take a folder per command, or the README could say to use one
  `playwright test` with several projects.
- **A stopped `oven run` keeps running on the oven:** stopping the local `oven run` (its process killed, not
  Ctrl-C in a terminal) left `oven-run-…` running for minutes, and `oven clean` does not count a running run
  as left over ("No containers to remove"). It had to be removed with `docker rm -f` over ssh. Suggestion:
  the run's watcher ends it when its ssh session is gone, whatever ended the session; `oven stop <run>`
  (or `oven down` taking runs too) for the rest; `oven clean` lists running runs older than their timeout.

**0.2.0:**

- `oven up` waits until the app answers (`--wait 5m`, `--no-wait`); when its container stops or restarts, it shows
  its last lines and exits with 1. Traefik's own 404 (no route yet) does not count as an answer. 0.2.3: "ready"
  is the app listening on its port, checked on the oven: without DNS for the domain (the setup test's VM) the URL
  never answers here, and `oven up` waited 5 minutes for an app that ran.
- The README says to use one `playwright test` with several projects, or `--get`.
- A run ends with its `oven run`: a watcher on the oven holds the ssh session's input and removes the run when
  that ends first (Ctrl-C, `kill -9`, a closed laptop). `oven clean` lists runs still running, with
  `oven stop <run>`.

## The server's Wi-Fi stalls

The lab server (an old MacBook, Broadcom BCM4331 with the `wl` driver) lost its network five times in a week:
still "connected", no traffic, the oven unreachable with it (its network goes through the Wi-Fi). Sometimes it
came back by itself, sometimes only a reboot at the laptop helped.

**0.2.1:** `oven setup` installs a watchdog (`--only watchdog` on an existing server): every 5 minutes the router
must answer; if not, reconnect; if still not, reboot, at most twice in 24 hours and not in the first 15 minutes
after a boot. Past the limit it only reconnects, so a broken router cannot make the server reboot all day.
An Ethernet cable is still the better fix.

## Setting up the Abnamo test environment (December 2026)

App repos outside the npm workspace, a CAP system, its apps built from GitHub. **Done in 0.2.5**, as noted.

- **Playwright's image from the lockfile.** `oven run --folder` in a repo that uses Playwright but has no
  `node_modules` here picked `node:26`, and the tests failed ("Executable doesn't exist"); `--image playwright`
  refused too ("no playwright installed here"). The workaround was `--image mcr.microsoft.com/playwright:v1.64.1-noble`.

  **0.2.5:** the version comes from `node_modules`, or else from `package-lock.json`.
- **A run that does not end.** A check that started a server (`npm run serve`, CAP as its child) and only
  killed `npm` kept the run waiting until its timeout. Tried: oven already ends a run when its command ends,
  background processes included (`sh -c 'sleep 300 &'` ends at once); here the command itself did not end,
  as node waited on the server's open pipes.

  **0.2.5:** shortly before the timeout, the run lists what is still running, and `oven run` says that the
  timeout ended it.
- **Folders git would not send.** A folder goes as git would commit it, which leaves out built output
  (`app/<id>/`, gitignored) and sibling repos outside the npm workspace.

  **0.2.5:** `--add <folder>`, at its place relative to the project. A folder inside the project goes as it is
  (but `node_modules`); one outside as git would commit it, and `/app` is then the folder both are in.
- **The workspace install.** A bare `oven run -- true` in the archsoft workspace took about 50 s. With the
  shared npm cache warm, `--prefer-offline` made no measurable difference (48 and 54 s without it, 60 and 57 s
  with it): the time goes to `npm ci` unpacking `node_modules`.

  **0.2.5:** what `npm ci` installed is kept per lockfile, image and folder (the volume `oven-modules`, the
  last 4) and unpacked by the next run; `--no-cache` installs anyway, `oven clean` empties it. Projects with
  install scripts of their own (`prepare`, `postinstall`) are installed every time.
- **Output in pipes.** Piped into `tail` or `grep`, the `oven ›` lines had to be filtered out.

  **0.2.5:** `-q`, `--quiet`: only the command's output (errors of oven itself still show).
- **The server's fan.** On an old Mac without macOS the fan stays at its minimum (2,000 rpm) however hot the CPU
  gets: 80 °C near idle, hotter through hours of test runs, when the Wi-Fi stalled on 2026-12-13.

  **0.2.10:** `oven setup` installs mbpfan on a Mac (`--only fan` on an existing server), and `check` shows it.
- **The runner isn't GitHub's image.** `ci` had Docker, curl and jq; jobs written for `ubuntu-latest` missed gh, yq,
  zip, xvfb, compilers and pip when the runner took them (label `ubuntu-latest` on it, 2026-12-14).

  **0.2.11:** `ci-tools` (part of `all`, `--only ci-tools`): GitHub's own scripts from actions/runner-images at a
  pinned release (`RUNNER_IMAGES_REF`) install those tools as GitHub's image does; `check` shows it.
- **Electron on the runner.** With `ci-tools` the desktop suite still failed: `libgtk-3.so.0` missing (GitHub's image
  has it with its browsers), and on the lab's CPU without AVX2 Node 26 dies unpacking Electron's zip.

  **0.2.12:** `ci-tools` also runs GitHub's `install-google-chrome` (Chrome and the desktop libraries), and runs again
  when its list changes. The unzip is the workflow's own matter (foundation unpacks with Python).

  GitHub's helpers query api.github.com for release assets without a token, 60 requests an hour per IP: the lab's
  IP ran out (`install-github-cli` hung retrying, and so did setup-vm on GitHub's runners). `oven setup` now sends a
  token (GH_TOKEN, GITHUB_TOKEN or `gh auth token`) as a 0600 file; ci gets it on stdin and only that API curl uses it.
