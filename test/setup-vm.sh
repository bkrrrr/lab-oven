#!/usr/bin/env bash
# oven setup end to end: a fresh Ubuntu VM becomes a lab server (oven setup, unattended), then oven works with the
# new oven inside it (doctor, check, run, status, reset), then the VM is deleted.
#
#   test/setup-vm.sh                      LXD with KVM on this machine (CI: a GitHub runner)
#   LAB_HOST=me@server test/setup-vm.sh   the VM on that server's LXD; oven reaches it with ssh -J me@server
#
# KEEP_VM=1 leaves the VM for a look (lxc delete --force <name> afterwards). VM_IMAGE (default ubuntu:26.04).
# Traefik gets dummy DNS keys and a .test domain: it is installed and started, no certificate is asked for.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
oven() { node "$root/bin/oven.js" "$@"; }
VM=${VM:-oven-test-$(date +%H%M%S)}
VM_IMAGE=${VM_IMAGE:-ubuntu:26.04}
LAB_HOST=${LAB_HOST:-}
t0=$SECONDS
say() { printf '\n=== %s (%ds)\n' "$*" $((SECONDS - t0)); }

lxc() {   # lxc here, or on LAB_HOST; stdin empty (lxc launch waits for YAML on an open stdin), 10 minutes at most
	if [ -n "$LAB_HOST" ]; then ssh -n -o BatchMode=yes "$LAB_HOST" "timeout 600 lxc $(printf '%q ' "$@")"; else timeout 600 lxc "$@" </dev/null; fi
}

# oven's config, known_hosts and answers stay in a temporary folder: your own oven config is not touched
tmp=$(mktemp -d)
export XDG_CONFIG_HOME="$tmp/config"
export OVEN_SSH_OPTS="-o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=$tmp/known_hosts -o BatchMode=yes${LAB_HOST:+ -J $LAB_HOST}"
cleanup() {
	code=$?
	for h in "${VM_HOST:-}" "${DEV_HOST:-}"; do [ -n "$h" ] && ssh $OVEN_SSH_OPTS -o ControlPath="$HOME/.ssh/oven-%C" -O exit "$h" 2>/dev/null || true; done
	if [ "${KEEP_VM:-}" = 1 ]; then echo "VM kept: $VM (${VM_HOST:-})"; else lxc delete --force "$VM" >/dev/null 2>&1 || true; fi
	rm -rf "$tmp"
	[ $code -eq 0 ] && echo "PASSED in $((SECONDS - t0))s" || echo "FAILED (exit $code) after $((SECONDS - t0))s"
}
trap cleanup EXIT

key=$(cat "$HOME"/.ssh/id_ed25519.pub "$HOME"/.ssh/id_ecdsa.pub "$HOME"/.ssh/id_rsa.pub 2>/dev/null | head -1 || true)
if [ -z "$key" ]; then   # CI: a key of its own
	mkdir -p "$HOME/.ssh" && ssh-keygen -q -t ed25519 -N '' -f "$HOME/.ssh/id_ed25519"
	key=$(cat "$HOME/.ssh/id_ed25519.pub")
fi

say "VM $VM ($VM_IMAGE)${LAB_HOST:+ on $LAB_HOST}"
lxc launch "$VM_IMAGE" "$VM" --vm -c limits.cpu=2 -c limits.memory=4GiB -d root,size=25GiB \
	-c cloud-init.user-data="$(printf '#cloud-config\nssh_authorized_keys:\n  - %s\n' "$key")" >/dev/null
for i in $(seq 90); do
	ip=$(lxc list "$VM" -f csv -c 4 | grep -oE '[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+ \((eth|enp)[^)]*\)' | cut -d' ' -f1 | head -1 || true)
	[ -n "$ip" ] && break
	[ "$i" -eq 90 ] && { echo "the VM got no address"; exit 1; }
	sleep 2
done
VM_HOST=ubuntu@$ip
for i in $(seq 60); do
	ssh $OVEN_SSH_OPTS "$VM_HOST" 'cloud-init status --wait >/dev/null; true' 2>/dev/null && break
	[ "$i" -eq 60 ] && { echo "no ssh to $VM_HOST"; exit 1; }
	sleep 3
done
echo "VM at $ip"

# dev's address: the VM's network, .250 (LXD's own bridge; free when nothing answers)
DEV_IP=${ip%.*}.250
cat > "$tmp/lab.env" <<EOF
DEV_IP=$DEV_IP
DOMAIN=oven-vm.test
DEV_PW=$(od -An -tx1 -N12 /dev/urandom | tr -d ' \n')
ACME_EMAIL=oven-test@example.com
OVH_AK=dummy
OVH_AS=dummy
OVH_CK=dummy
EOF
chmod 600 "$tmp/lab.env"

say "oven setup $VM_HOST"
set +e
oven setup "$VM_HOST" --answers "$tmp/lab.env" --yes </dev/null
setup_code=$?
set -e
echo "oven setup: exit $setup_code (the doctor's part may fail: no DNS, no certificate for a .test domain)"
DEV_HOST=ubuntu@$DEV_IP
grep -q "\"host\": \"$DEV_HOST\"" "$XDG_CONFIG_HOME/lab-oven/config.json" || { echo "the new oven was not saved as yours"; cat "$XDG_CONFIG_HOME/lab-oven/config.json"; exit 1; }

say "oven setup --only check"
oven setup --only check </dev/null | tee "$tmp/check.txt" || true   # exits 1: no runner without a token
for want in "LXD installed" "container ci RUNNING" "container dev RUNNING" "Docker in dev" "Traefik configured" "Traefik running" "snapshot ci/clean" "snapshot dev/clean"; do
	grep -q "✓ $want" "$tmp/check.txt" || { echo "missing: ✓ $want"; exit 1; }
done
grep -q "✗ GitHub runner" "$tmp/check.txt" || { echo "a runner without a token?"; exit 1; }

say "oven setup again (done parts are skipped)"
oven setup --only key </dev/null

say "oven doctor"
oven doctor </dev/null || true

say "oven run"
mkdir -p "$tmp/project" && echo 'console.log("baked " + (6 * 7))' > "$tmp/project/hello.js"
out=$(cd "$tmp/project" && oven run --install none -- node hello.js </dev/null)
echo "$out"
grep -q "baked 42" <<<"$out" || { echo "oven run did not bake"; exit 1; }
(cd "$tmp/project" && oven run --install none -- sh -c 'exit 3' </dev/null) && { echo "exit code lost"; exit 1; } || [ $? -eq 3 ] || { echo "exit code not 3"; exit 1; }

say "oven up"
(cd "$tmp/project" && oven up hello -- node -e 'require("http").createServer((q, s) => s.end("hi")).listen(process.env.PORT, "0.0.0.0")' </dev/null)
oven status </dev/null | tee "$tmp/status.txt"
grep -q hello "$tmp/status.txt" || { echo "hello not in oven status"; exit 1; }
oven down hello </dev/null

say "oven reset"
ssh $OVEN_SSH_OPTS "$DEV_HOST" 'touch ~/dirty'
oven reset --yes </dev/null
for i in $(seq 40); do ssh $OVEN_SSH_OPTS -o ControlPath=none "$DEV_HOST" true 2>/dev/null && break; sleep 3; done
ssh $OVEN_SSH_OPTS -o ControlPath=none "$DEV_HOST" 'test ! -e ~/dirty' || { echo "reset left ~/dirty"; exit 1; }
