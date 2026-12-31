// The commands, run as a person does against a stand-in for ssh (test/fake).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { container, folder, lab, listed, write } from "./fake/oven.js";

const now = () => String(Math.floor(Date.now() / 1000));
const run = (name, more = {}) => container(name, { "oven.kind": "run", "oven.started": now(), "oven.timeout": "600" }, more);
const app = (name, labels = {}) => container(name, { "oven.kind": "app", "oven.project": "shop", [`traefik.http.routers.${name}.rule`]: `Host(\`${name}.dev.invalid\`)`, ...labels });
const stack = (project, service) => container(`${project}-${service}-1`, { "com.docker.compose.project": project, "com.docker.compose.service": service });
const exited = { State: { Status: "exited", Running: false, ExitCode: 3 } };

test("help, version, unknown commands, no oven yet", async (t) => {
	const { oven } = lab(t, { config: null });
	const [help, deploy, version, unknown, own, none, bare] = await Promise.all(["", "help deploy", "--version", "bake", "deploy --help", "ps", "ps --help"].map((line) => oven(line)));
	assert.match(help.out, /oven run \[options\]/);
	assert.match(deploy.out, /"stack": "shop"/);
	assert.match(version.out, /^\d+\.\d+\.\d+$/m);
	assert.deepEqual([unknown.code, own.code, bare.code], [2, 0, 0]);
	assert.match(unknown.out, /no command "bake"/);
	assert.equal(none.code, 1);
	assert.match(none.out, /No oven yet/);
});

test("run: the folder goes over, the command runs there, its exit code and its results come back", async (t) => {
	const results = folder(t, { "test-results/results.json": "{}" });
	const { oven, project } = lab(t, {
		files: { "package.json": { name: "@me/shop" }, "a.js": "", "test-results/old.txt": "" },
		rules: [{ match: "docker create", out: "##busy 2 3.5 4\n" }, { match: "docker start -a", out: "\u001b[32mhi\u001b[39m\n", code: 3 }, { match: "mktemp -d", tar: results }]
	});
	const { code, out, sent } = await oven("run -e A=1 -e B npm test", { env: { B: "two" } });
	assert.equal(code, 3);
	assert.match(out, /^hi$/m);
	assert.match(out, /2 files/);
	assert.match(sent[0].script, /oven\.project=shop/);
	assert.match(sent[0].script, /-e 'A=1' -e 'B=two'/);
	assert.ok(sent[0].received > 0, "the files as a tar");
	assert.match(out, /test-results\/ → here/);
	assert.ok(existsSync(join(project, "test-results/results.json")));
	assert.ok(!existsSync(join(project, "test-results/old.txt")), "the results before are replaced");
	assert.match(sent.at(-1).script, /docker rm -fv oven-run-/);
});

test("run --brief: a report, all output in a file; --get, --keep, --expose, --docker, --add", async (t) => {
	const got = folder(t, { "report.txt": "yes" });
	const { oven, project, root } = lab(t, { rules: [{ match: "docker start -a", out: "✔ one\nℹ tests 1\nℹ pass 1\nℹ fail 0\n" }, { match: "docker cp 'oven-run-\\w+:/app/none'", code: 1 }, { match: "docker cp 'oven-run", tar: got }] });
	write(root, { "sibling/package.json": { name: "sibling" } });
	const brief = await oven("run --brief --keep --get /app/report.txt --get /app/none --add ../sibling npm test");
	assert.equal(brief.code, 0);
	const [, log] = brief.out.match(/full log: (.*output\.log)/);
	assert.match(readFileSync(log, "utf8"), /✔ one/);
	assert.ok(log.startsWith(join(project, ".oven/runs")));
	assert.match(brief.out, /report\.txt → /);
	assert.match(brief.out, /\/app\/none: not there/);
	assert.match(brief.out, /kept: oven sh oven-run-/);
	assert.match(brief.out, /also .*sibling/);
	const exposed = await oven("run --expose shop:4000 --no-cache npm start");
	assert.match(exposed.out, /https:\/\/shop\.dev\.invalid → port 4000/);
	assert.match(exposed.scripts, /-e 'PORT=4000'/);
	const docker = await oven("run --docker --quiet npm test");
	assert.match(docker.scripts, /docker\.sock/);
	assert.doesNotMatch(docker.out, /oven ›/);
});

test("run: what it refuses, and a container that cannot be made", async (t) => {
	const { oven } = lab(t, { rules: [{ match: "docker create", code: 125 }] });
	const refused = async (line, message) => { const { code, out } = await oven(line); assert.equal(code, 1, line); assert.match(out, message); };
	await refused("run", /What should run/);
	await refused("run --expose Shop! npm test", /a name/);
	await refused("run --expose shop --docker npm test", /outside Traefik/);
	const { code, out } = await oven("run npm test");
	assert.equal(code, 125);
	assert.match(out, /could not be created/);
	const bare = lab(t, { config: { host: "me@10.0.0.5" } });
	assert.match((await bare.oven("run --expose shop npm test")).out, /needs a domain/);
	assert.match((await bare.oven("up shop")).out, /No domain set/);
});

test("run: the command that outlives its timeout; Playwright that is not installed; the npm workspace", async (t) => {
	const late = lab(t, { files: { "package.json": { name: "shop", devDependencies: { "@playwright/test": "*" } } }, rules: [{ match: "docker start -a", code: 124 }] });
	const { code, out } = await late.oven("run --timeout 5s npm test");
	assert.equal(code, 124);
	assert.match(out, /ended by its timeout \(5 s/);
	assert.match(out, /its image is unknown/);
	const { oven, project } = lab(t, { files: { "package.json": { name: "all", workspaces: ["packages/*"] }, "package-lock.json": "{}", "packages/a/package.json": { name: "a" } } });
	const inside = { cwd: join(project, "packages/a") };
	assert.match((await oven("run npm test", inside)).out, /the npm workspace/);
	assert.match((await oven("up a --no-wait", inside)).out, /the npm workspace/);
});

test("up: waits until the app listens; says why when it does not", async (t) => {
	const looks = (...outs) => outs.map((out) => ({ match: "docker inspect -f", out, once: true }));
	const { oven } = lab(t, { rules: [
		...looks("true 0 0 10.1.0.2\n", "true 0 0 10.1.0.2\nlistens\n", "false 0 7 \n", "", "true 2 0 10.1.0.2\n"),
		{ match: "docker inspect -f", out: "true 0 0 10.1.0.2\n" }, { match: "docker logs", out: "last words\n" }
	] });
	const up = await oven("up shop:8080 -e A=1 -- npm run dev");
	assert.equal(up.code, 0);
	assert.match(up.out, /https:\/\/shop\.dev\.invalid/);
	assert.match(up.out, /does not resolve here/);
	assert.match(up.scripts, /PORT=8080/);
	const why = async (line, message) => { const { code, out } = await oven(line); assert.equal(code, 1); assert.match(out, message); assert.match(out, /last words/); };
	await why("up shop", /stopped \(exit 7\)/);
	await why("up shop", /is gone/);
	await why("up shop", /restarted 2×/);
	await why("up shop --wait 0s", /did not listen on 3000/);
	assert.match((await oven("up shop --no-wait")).out, /oven logs shop -f/);
	assert.match((await oven("up")).out, /Which name/);
});

test("up: a container that cannot be made; an address nothing answers at", async (t) => {
	const { oven } = lab(t, { rules: [{ match: "docker create", code: 9 }] });
	assert.equal((await oven("up shop")).code, 9);
	const local = lab(t, { config: { host: "me@10.0.0.5", domain: "0.0.1:1" }, rules: [{ match: "docker inspect -f", out: "true 0 0 10.1.0.2\nlistens\n" }] });
	const odd = await local.oven("up shop");
	assert.equal(odd.code, 0);
	assert.match(odd.out, /listens on the oven, but .* gives/);
});

test("restart, down, stop", async (t) => {
	const { oven, project } = lab(t);
	const words = Buffer.from(JSON.stringify(["npm", "run", "dev"])).toString("base64");
	const from = (dir) => ({ "oven.dir": dir, "oven.port": "8080", "oven.cmd": words, "oven.folder": "1" });
	const all = lab(t, { rules: [listed(app("shop", from(project)), app("away", from("/not/here")), stack("site", "web"), container("odd")), { match: "docker compose", code: 0 }] });
	const again = await all.oven("restart shop --no-wait");
	assert.equal(again.code, 0);
	assert.match(again.scripts, /'npm' 'run' 'dev'|npm.*run.*dev/);
	assert.match((await all.oven("restart away")).out, /which is not here/);
	assert.match((await all.oven("restart site")).scripts, /docker compose -p 'site' restart/);
	assert.match((await all.oven("restart odd")).out, /odd restarted/);
	assert.match((await all.oven("down site")).scripts, /down[^]*rm -rf oven\/stacks\/site/);
	const down = await all.oven("down shop");
	assert.match(down.scripts, /docker logs --tail 50 shop[^]*docker rm -fv shop/);
	assert.doesNotMatch((await all.oven("down shop -s")).scripts, /docker logs/);
	assert.match((await all.oven("restart")).out, /Which app/);
	assert.match((await all.oven("down")).out, /Which app or stack/);
	assert.match((await all.oven("down nothing")).out, /no container "nothing"/);
	assert.match((await oven("restart shop")).out, /no container/);
	const two = lab(t, { rules: [listed(app("shop-a"), app("shop-b"))] });
	assert.match((await two.oven("down shop")).out, /could be shop-a, shop-b/);
});

test("deploy: prepares here, sends the folder, waits for the pages", async (t) => {
	const server = createServer((req, res) => { res.statusCode = req.url === "/missing" ? 404 : 200; res.end(); });
	await new Promise((done) => server.listen(0, "127.0.0.1", done));
	t.after(() => server.close());
	const page = `http://127.0.0.1:${server.address().port}`;
	const files = (deploy) => ({ "package.json": { name: "shop", oven: { deploy } }, "stack/compose.yaml": "" });
	const { oven } = lab(t, { files: files({ dir: "stack", prepare: "echo ready > stack/made", before: "echo first", urls: [`${page}/`] }) });
	const good = await oven("deploy");
	assert.equal(good.code, 0);
	assert.match(good.out, /stack shop · 2 files/);
	assert.match(good.out, /✓ http/);
	assert.match(good.scripts, /echo first\n.*docker compose -p 'shop' up -d --build/);
	const missing = lab(t, { files: files({ dir: "stack", urls: [`${page}/missing`] }) });
	assert.equal((await missing.oven("deploy --wait 0")).code, 1);
	const failing = lab(t, { files: files({ dir: "stack", prepare: "exit 4" }) });
	assert.match((await failing.oven("deploy")).out, /failed here \(exit 4\)/);
	assert.match((await failing.oven("deploy Shop!")).out, /no stack name/);
	assert.match((await failing.oven("deploy --no-prepare --dir .")).out, /No compose file/);
	const own = lab(t, { files: files({ dir: "stack" }), rules: [{ match: "docker compose", code: 0 }, listed()] });
	assert.equal((await own.oven("deploy")).code, 0, "no URLs: nothing to wait for");
	const broken = lab(t, { files: files({ dir: "stack" }), rules: [{ match: "docker compose", code: 5 }] });
	assert.equal((await broken.oven("deploy")).code, 5);
});

test("status and ps: the oven, and everything on it", async (t) => {
	const facts = "##up\nup 2 days\n##load\n2.0 1.0 0.5\n##cpu\n4\n##mem\n10240 8192\n##disk\n343932928 193986560 60%\n##docker\nImages|27GB|18GB (68%)\n##busy 1 2.00 4\n";
	const list = [stack("site", "web"), app("shop"), run("oven-run-a"), container("oven-run-b", { "oven.kind": "run" }, exited), container("odd", {}, { ...exited, RestartCount: 2 }), container("busy", {}, { RestartCount: 3 }),
		container("traefik", {}, { Config: { Image: "traefik:v3" } })];
	const { oven } = lab(t, { rules: [{ match: "uptime -p", out: facts }, listed(...list)] });
	const { code, out } = await oven("status");
	assert.equal(code, 0);
	assert.match(out, /up 2 days · load 2\.0 1\.0 0\.5 on 4 CPUs · memory 2\.0 of 10\.0 GB used · disk 60%/);
	assert.match(out, /1 run running, load 0\.50 per CPU \(busy/);
	assert.match(out, /docker: images 27GB \(18GB free to clean\)/);
	assert.match(out, /shop\.dev\.invalid\/ ENOTFOUND/);
	assert.match(out, /run, left over/);
	assert.match(out, /running \(3 restarts\)/);
	assert.match(out, /exited \(3\)/);
	assert.match(out, /2 left over: oven clean/);
	assert.match((await lab(t, { rules: [listed()] }).oven("ps")).out, /No containers/);
	const away = lab(t, { rules: [{ match: ".", code: 255, err: "no route\n" }] });
	assert.match((await away.oven("status")).out, /did not answer \(no route\)/);
	assert.match((await away.oven("ps")).out, /did not answer: no route/);
});

test("logs, sh, exec, debug, ssh", async (t) => {
	const full = container("shop", { "oven.kind": "app", "oven.port": "3000", "com.docker.compose.service": "web" }, {
		State: { Status: "exited", Running: false, ExitCode: 137, OOMKilled: true, Error: "ouch", StartedAt: "a", FinishedAt: "b", Health: { Status: "unhealthy", Log: [{ Output: "no\n" }] } },
		HostConfig: { RestartPolicy: { Name: "always" } }, NetworkSettings: { Networks: { web: { IPAddress: "10.1.0.2" } } }, Mounts: [{ Name: "oven-npm-and-more", Destination: "/npm" }, { Source: "/x", Destination: "/y" }],
		Config: { Image: "node:26", Cmd: ["npm", "start"], Env: ["A=1", "API_KEY=hidden"], ExposedPorts: { "3000/tcp": {} } }
	});
	const { oven } = lab(t, { rules: [listed(full, app("up")), { match: "docker logs", out: "a line\n" }, { match: "docker exec", code: 4 }] });
	const logs = await oven("logs shop -f -t --since 10m --tail 5");
	assert.match(logs.out, /a line/);
	assert.match(logs.scripts, /docker logs --tail 5 --since '10m' -f -t shop/);
	assert.equal((await oven("exec up -- ls -l")).code, 4);
	assert.equal((await oven("sh up")).code, 4);
	assert.match((await oven("sh shop")).out, /shop is exited/);
	const { out } = await oven("debug shop");
	for (const part of [/exit 137 · killed: out of memory · ouch/, /finished b/, /policy always/, /unhealthy: no/, /web 10\.1\.0\.2/, /oven-npm-and → \/npm, \/x → \/y/, /API_KEY=•••/, /oven\.port=3000/, /a line/]) assert.match(out, part);
	assert.doesNotMatch(out, /hidden/);
	assert.match((await oven("debug up")).out, /policy no/);
	for (const line of ["logs", "sh", "exec up", "debug"]) assert.equal((await oven(line)).code, 1, line);
	assert.equal((await oven("ssh")).code, 0);
});

test("clean: says what goes, asks first, keeps what is in use", async (t) => {
	const list = listed(app("shop"), run("oven-run-a"), container("oven-run-b", { "oven.kind": "run" }, exited), stack("site", "web"));
	const { oven } = lab(t, { rules: [list] });
	const dry = await oven("clean --dry-run");
	assert.match(dry.out, /oven-run-b {2}run, left over/);
	assert.match(dry.out, /Stays: oven-run-a/);
	assert.match(dry.out, /a run is using them/);
	assert.doesNotMatch(dry.scripts, /docker rm/);
	assert.equal((await oven("clean")).code, 1, "not a terminal: --yes needed");
	const all = await oven("clean --all --yes");
	assert.match(all.out, /stack site/);
	assert.match(all.scripts, /docker rm -fv shop oven-run-a oven-run-b/);
	assert.match(all.scripts, /oven-npm:\/npm/);
	assert.match(all.out, /3 containers, 1 stacks removed/);
	assert.match((await lab(t, { rules: [listed()] }).oven("clean --yes")).out, /No containers to remove/);
});

test("reboot and reset", async (t) => {
	const some = lab(t, { rules: [listed(app("shop"), stack("site", "web"))] });
	assert.match((await some.oven("reboot")).out, /restarted shop, site-web-1/);
	assert.match((await lab(t, { rules: [listed()] }).oven("reboot")).out, /No apps or stacks/);
	assert.equal((await some.oven("reboot --oven")).code, 1);
	assert.equal((await some.oven("reset")).code, 1);
	const [reboot, reset] = await Promise.all([lab(t, { rules: [listed()] }).oven("reboot --oven --yes"), lab(t, { rules: [listed()] }).oven("reset --yes")]);
	assert.match(reboot.scripts, /systemctl reboot/);
	assert.match(reboot.out, /the oven is back/);
	assert.match(reset.scripts, /lxc restore dev clean/);
	assert.equal((await lab(t, { rules: [{ match: "lxc restore", code: 2 }] }).oven("reset --yes")).code, 2);
	assert.match((await lab(t, { config: { host: "me@x" } }).oven("reset")).out, /No server set/);
});

const HEALTHY = "ok\n28.0.1\nv2.40.0\n4\n4\nweb\nabc123\nsudo\n";
test("init asks and saves; doctor says what is wrong", async (t) => {
	const { oven, home } = lab(t, { config: null, rules: [{ match: "echo ok", out: HEALTHY }] });
	assert.match((await oven("doctor")).out, /no oven set/);
	const { out } = await oven("init", { answers: ["me@10.0.0.9", "", ""] });
	assert.match(out, /ssh login of the oven/);
	assert.equal(JSON.parse(readFileSync(join(home, ".config/lab-oven/config.json"), "utf8")).host, "me@10.0.0.9");
	const fine = await oven("doctor");
	assert.match(fine.out, /no domain set/);
	assert.match(fine.out, /All good/);
	const named = await oven("init --host me@10.0.0.9 --domain dev.invalid --server me@s");
	assert.equal(named.code, 1);
	assert.match(named.out, /does not resolve/);
	assert.match(named.out, /https on \*\.dev\.invalid: ENOTFOUND/);
	const poor = lab(t, { config: { host: "me@x" }, rules: [{ match: "echo ok", out: "ok\nnone\nnone\n0\n4\nno-web\n\nno-sudo\n" }] });
	const { out: wrong } = await poor.oven("doctor");
	for (const part of [/Docker missing/, /needed by oven deploy/, /docker network create web/, /no AVX2/, /no sudo without/, /4 problems/]) assert.match(wrong, part);
	assert.match((await lab(t, { rules: [{ match: ".", code: 255, err: "denied\n" }] }).oven("doctor")).out, /ssh to the oven: denied/);
	const env = await poor.oven("doctor", { env: { OVEN_HOST: "me@y", OVEN_SERVER: "me@s", DEV_IMAGE: "node:27", OVEN_DOMAIN: "" } });
	assert.match(env.out, /oven me@y/);
});

test("agent and server write their files", async (t) => {
	const { oven, project, home } = lab(t, { files: { "package.json": { name: "shop", scripts: { test: "x" }, oven: { deploy: {} } } } });
	assert.match((await oven("agent --print")).out, /oven run/);
	assert.match((await oven("agent")).out, /oven's instructions in/);
	assert.match((await oven("agent")).out, /up to date/);
	assert.match((await oven("agent -g")).out, /no coding agent found/);
	write(home, { ".claude/settings.json": "{}" });
	assert.match((await oven("agent -g --print")).out, /oven run/);
	assert.match((await oven("agent -g")).out, /oven's instructions in/);
	assert.match((await oven("agent -g")).out, /up to date/);
	assert.match((await oven("server lab")).out, /wrote/);
	assert.ok(existsSync(join(project, "lab/lab-setup.sh")));
	assert.match((await oven("server lab")).out, /is not empty/);
});

const SERVER = "ubuntu 26.04\nme\nsudo\n";
test("setup: over ssh, step by step; the new oven becomes yours", async (t) => {
	const bin = { gh: "echo token-of-gh" };
	const { oven, home } = lab(t, { config: null, bin, rules: [
		{ match: "os-release", out: SERVER }, { match: "lxc config device", out: "10.0.0.7\ndev.invalid\n" }, { match: "echo ok", out: HEALTHY }
	] });
	write(home, { ".ssh/id_ed25519.pub": "ssh-ed25519 AAA me", "lab.env": "DOMAIN=x" });
	const all = await oven(["setup", "me@server", "--yes", "--answers", join(home, "lab.env")]);
	assert.match(all.out, /the oven is ubuntu@10\.0\.0\.7/);
	assert.match(all.scripts, /DEV_SSH_KEY='ssh-ed25519 AAA me'/);
	assert.match(all.scripts, /GITHUB_TOKEN_FILE/);
	assert.match(all.scripts, /LAB_ONLY=all/);
	assert.match((await oven("setup --only check")).scripts, /lab-setup\.sh" check/);
	assert.match((await oven("setup --only runner")).out, /runner step done/);
	assert.equal((await oven("setup --only ci-tools", { env: { GH_TOKEN: "mine" } })).code, 0);
	assert.match((await oven("setup --only roof")).out, /the steps are/);
	assert.equal((await oven("setup other@server")).code, 1, "asks first");
	const replaced = lab(t, { bin, rules: [{ match: "os-release", out: SERVER }, { match: "lxc config device", out: "10.0.0.8\n\n" }] });
	assert.equal((await replaced.oven("setup --yes")).code, 0);
});

test("setup: what stops it", async (t) => {
	const bin = { gh: "exit 1" }, setup = (rules, config) => lab(t, { config, bin, rules });
	assert.match((await setup([], null).oven("setup")).out, /Which server/);
	assert.match((await setup([{ match: ".", code: 255, err: "a\nrefused\n" }]).oven("setup --yes")).out, /failed: refused/);
	const other = await setup([{ match: "os-release", out: "debian 13\nme\n" }]).oven("setup --yes");
	assert.match(other.out, /made for Ubuntu/);
	assert.match(other.out, /no sudo there/);
	assert.match((await setup([{ match: "os-release", out: SERVER }]).oven("setup --yes")).out, /could not read dev's address/);
	assert.equal((await setup([{ match: "lab-setup", code: 6 }, { match: "os-release", out: SERVER }]).oven("setup --yes")).code, 6);
});

test("setup --here: on the machine itself, Ubuntu only", { skip: process.platform !== "linux" && "Linux only" }, async (t) => {
	const { oven, home } = lab(t, { bin: { gh: "echo token-of-gh", sudo: 'echo "sudo $*"' } });
	const { code, out } = await oven("setup --here");
	assert.equal(code, 0);
	assert.match(out, /sudo env GITHUB_TOKEN_FILE=.* LAB_ONLY=all bash/);
	assert.match(out, /On your laptop/);
	assert.ok(!existsSync(join(home, ".oven-gh.token")), "the token is not left behind");
});
