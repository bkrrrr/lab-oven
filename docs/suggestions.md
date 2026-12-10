# Suggestions from use

Status: ideas, not planned (December 2026). Each one came up in real work; what was done instead is noted.

## `oven up` in the npm workspace

`oven run` sends the whole npm workspace (local packages with uncommitted changes), but `oven up` only the
folder. An app that bundles a workspace package (the homepage bundles ui5-playwright-gherkin-sandbox, which
bundles ui5-playwright-gherkin) then installs the published version from npm, not the change being tried.

- **Suggestion:** `oven up` finds the workspace as `oven run` does, with `--folder` for the old behaviour.
- **Done instead:** `oven run -- sh -c 'npm run build && (node serve.js 8080 &) && node measure.mjs'`, with the
  measuring script inside the run.

## A URL for a server inside `oven run`

A run that starts a server (a built site, a test environment) cannot be reached from outside: no browser on
the Mac, no phone on the network. Checking a change on a real iPhone needs a URL.

- **Suggestion:** `oven run --expose <name>[:port]`: Traefik routes `https://<name>.<domain>` to the run's
  port while it runs. With `--keep` it stays until `oven down`.

## Retry npm's network errors

Two runs at once both installed from npm; one build failed on `Invalid response body while trying to fetch`
(an OpenUI5 theme package). The same run again passed.

- **Suggestion:** `npm ci` in a run with `--fetch-retries` set higher, and one retry of the install step on
  a network error (ECONNRESET, "Invalid response body", ETIMEDOUT), with a note in the output.

## Timing-sensitive tests on a busy oven

A step time limit (ui5-playwright-gherkin's `ui5StepTimeLimit`) measures the machine as much as the code:
on the oven (4 CPUs, two browsers) a click took 150 to 330 ms; one step went from 1.0 to 1.4 s between two
runs. Limits had to leave room for that.

- **Suggestion:** `oven status` shows how busy the oven is now (load per CPU, running oven containers), and
  `oven run` says so when it starts on a busy oven ("2 other runs: timings will be slower"). The pool
  ([plan-pool.md](plan-pool.md)) would pick a free oven.

## Safari

Playwright's WebKit on Linux is not Safari: an iPhone check needs Safari on a Mac (Responsive Design Mode
with an iPhone user agent) or the iOS Simulator. An oven is Linux.

- **Suggestion:** an old Mac laptop as an oven of the pool (`oven server` already writes its installer) with
  `safaridriver` enabled: `oven run --on mac` for the Safari checks. Until then they run on the Mac itself.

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
