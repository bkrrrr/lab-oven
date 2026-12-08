# Plan: several ovens, one pool

Status: planned, not started (December 2026). Waiting for the laptops.

## Why

One laptop gets slow when several test runs happen at once, or Playwright and Electron run side by side.
With 2–3 laptops as ovens, `oven run` should go to whichever one is least busy, without a cluster to look after.

## What oven does today

The config (`~/.config/lab-oven/config.json`) holds one `host`. Every command goes there.

## What else exists, and why not

| Tool | What it balances | Why not (for now) |
|---|---|---|
| Several GitHub runners with the same label | CI jobs: GitHub gives each job to a free runner | Already works with `oven setup` on each laptop. Only for CI, not for `oven run` from the laptop. |
| Docker Swarm (built into Docker) | Services and one-off jobs (`docker service create --mode replicated-job`) across nodes; Traefik supports Swarm | Docker is on every oven already, but `oven run`'s copy-in and live output get harder as Swarm services. Worth a look past about 3 runs at once. |
| Nomad, k3s | Everything, with scheduling and failover | Too heavy for 2–3 laptops. |
| Docker contexts, `DOCKER_HOST` | Nothing: switching by hand | — |

## The plan: a pool in oven

- **Config:** `ovens: [{ name, host, server? }, …]` next to the one `domain`. The single `host` keeps working: a pool
  of one. `oven init` asks for more; `oven setup` builds each laptop the same way as the first.
- **`oven run`:** before each run, one quick ssh call per oven (in parallel, short timeout) reads load, CPUs,
  free memory and running oven containers. The run goes to the least busy oven that answered. Runs are short
  and leave nothing behind, so there is no shared state and no cluster.
  - Score: running oven containers first, then load per CPU, then free memory. An oven that does not answer
    within ~2 s is skipped, with a note.
  - `oven run --on <name>` picks one by hand.
- **`oven up`, `oven deploy`:** stay on one oven, the first one unless `--on` says otherwise, because the
  wildcard DNS name points to one IP. Spreading apps needs Swarm or a Traefik in front of all ovens; little gain
  with 2–3 laptops.
- **`oven status`, `oven ps`, `oven clean`:** over all ovens, each line with its oven's name. `logs`, `sh`,
  `exec` and `debug` find the container on whichever oven has it.
- **`oven doctor`:** checks each oven.
- **`oven reboot --oven`, `oven reset`:** one oven, named; all with `--all`.
- **`oven agent`:** unchanged; agents keep calling `oven run`.

## Where in the code

- `src/config.js`: `loadOven` → a list; `requireOven` returns the pool.
- `src/commands.js`: `run` picks the oven; `status`, `ps`, `clean` loop; `find` searches all ovens.
- `src/run.js`: unchanged, it already takes one oven.
- `src/docker.js`: containers per oven, tagged with the oven's name.
- Tests: the scoring as a pure function (unit test); the VM test with two VMs.

## Open

- Shared caches (npm, Playwright browsers) are per oven: the first run on a new oven is slower.
- Same CPU on every laptop? The no-AVX2 Electron fix already works per run, so mixed CPUs are fine.
- Should a pool also join the ovens' GitHub runners under one label? Comes free with `oven setup` on each.
