#!/bin/bash
# lab-setup.sh - turns a fresh Ubuntu Server into an isolated lab:
#   host : only LXD (system containers). Nothing else runs here.
#   ci   : GitHub Actions runner + Docker. Jobs get root/sudo INSIDE ci only.
#          Own network + firewall: internet yes, your home network no.
#   dev  : the oven: Docker for your apps, with its own IP on your home network,
#          Traefik routes https://<name>.$DOMAIN with a Let's Encrypt wildcard cert (OVH DNS).
#
# Run on the server:  sudo bash lab-setup.sh [step]      (safe to re-run; finished parts are skipped)
# Or from your Mac:   oven setup user@server [--only step]
# Steps: all (default), check (read-only, no sudo needed), runner, ci-tools, traefik, key, watchdog, fan, snapshot.
# Answers come from $LAB_ENV (default /opt/lab/lab.env; then it runs unattended), else it asks;
# settings without secrets are kept in /opt/lab/lab.conf for the next run.
set -euo pipefail
STEP=${1:-${LAB_ONLY:-all}}
LAB_ENV=${LAB_ENV:-/opt/lab/lab.env}
[ -r /opt/lab/lab.conf ] && . /opt/lab/lab.conf      # settings kept from an earlier run (root only: not for check)
[ -r "$LAB_ENV" ] && . "$LAB_ENV"

# ---- settings (lab.env overrides) -------------------------------------------
RUNNER_NAME=${RUNNER_NAME:-lab}      # name + label of the GitHub runner
IMAGE=${IMAGE:-ubuntu:26.04}         # OS inside the containers
MEM=${MEM:-10GiB}                    # memory cap per container (shared, not reserved)
RUNNER_IMAGES_REF=${RUNNER_IMAGES_REF:-ubuntu26/20261129.15}   # GitHub's ubuntu-latest image the runner copies
# DEV_IP (dev's address, outside your router's DHCP range) and DOMAIN (apps become <name>.$DOMAIN) are asked
# DEV_SSH_KEY: a public key for ubuntu@dev (oven setup sends yours)
# -----------------------------------------------------------------------------

step() { echo; echo "==> $*"; }
exists() { lxc info "$1" >/dev/null 2>&1; }
ask() {   # ask VAR "question" [default] - only if VAR is empty
  [ -n "${!1:-}" ] && return
  [ -t 0 ] || { [ -n "${3:-}" ] && { printf -v "$1" '%s' "$3"; return; }; echo "ERROR: $1 missing in $LAB_ENV"; exit 1; }
  local answer
  read -rp "$2${3:+ [$3]}: " answer
  printf -v "$1" '%s' "${answer:-${3:-}}"
  [ -n "${!1}" ] || { echo "ERROR: $1 is needed"; exit 1; }
}
ask_secret() {   # the same without showing what you type
  [ -n "${!1:-}" ] && return
  [ -t 0 ] || { echo "ERROR: $1 missing in $LAB_ENV"; exit 1; }
  local answer
  read -rsp "$2: " answer; echo
  printf -v "$1" '%s' "$answer"
  [ -n "${!1}" ] || { echo "ERROR: $1 is needed"; exit 1; }
}
runner_registered() { exists ci && lxc exec ci -- test -f /home/runner/actions-runner/.runner; }
traefik_configured() { exists dev && lxc exec dev -- test -s /opt/traefik/.env; }

setup_key() {   # the given public key may log in as ubuntu@dev (oven then needs no password)
  [ -n "${DEV_SSH_KEY:-}" ] || return 0
  exists dev || { echo "ERROR: no container dev yet"; exit 1; }
  lxc exec dev -- su ubuntu -c "mkdir -p ~/.ssh && chmod 700 ~/.ssh && touch ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys"
  printf '%s\n' "$DEV_SSH_KEY" | lxc exec dev -- su ubuntu -c 'k=$(cat); grep -qxF "$k" ~/.ssh/authorized_keys || printf "%s\n" "$k" >> ~/.ssh/authorized_keys'
  echo "ssh key added for ubuntu@dev"
}

# ---- watchdog: the server's own network (Wi-Fi drivers can stall while "connected") ----
# Every 5 minutes: does the router answer? No: reconnect at once. Still no 5 minutes later: reboot, but at most
# MAX_REBOOTS times in 24 hours and never in the first 15 minutes after a boot. Past that limit (the router or the
# line is down, a reboot would not help) it only reconnects and logs. journalctl -t lab-watchdog shows what it did.
watchdog_script() {
  cat <<'WATCHDOG'
#!/bin/bash
# lab-watchdog (written by lab-setup.sh): keeps the server's network up. Run by lab-watchdog.timer every 5 minutes.
set -u
STATE=${LAB_WATCHDOG_STATE:-/var/lib/lab-watchdog}   # reboot times: kept across reboots
RUN=${LAB_WATCHDOG_RUN:-/run/lab-watchdog}           # failed checks in a row: start again at each boot
MAX_REBOOTS=${MAX_REBOOTS:-2}                        # per 24 hours
MIN_UPTIME=${MIN_UPTIME:-900}                        # seconds after a boot before it may reboot again
WAIT=${LAB_WATCHDOG_WAIT:-30}                        # seconds a reconnect gets
mkdir -p "$STATE" "$RUN"
log() { logger -t lab-watchdog "$*" 2>/dev/null; echo "$*"; }

route=$(ip route show default 2>/dev/null | head -1)
gw=$(awk '{for(i=1;i<NF;i++) if($i=="via"){print $(i+1); exit}}' <<<"$route")
dev=$(awk '{for(i=1;i<NF;i++) if($i=="dev"){print $(i+1); exit}}' <<<"$route")
dev=${dev:-${LAB_WATCHDOG_DEV:-}}
[ -n "$dev" ] && echo "$dev" > "$STATE/dev" || dev=$(cat "$STATE/dev" 2>/dev/null || true)

# the router (ping, or its DNS or web port: some drop ping), or the internet
reachable() {
  [ -n "$gw" ] || return 1
  ping -c 3 -W 2 -q "$gw" >/dev/null 2>&1 && return 0
  for target in "$gw/53" "$gw/80" "1.1.1.1/443"; do
    timeout 3 bash -c "exec 3<>/dev/tcp/$target" >/dev/null 2>&1 && return 0
  done
  return 1
}

reconnect() {
  [ -n "$dev" ] || { log "no network device known: nothing to reconnect"; return; }
  log "reconnecting $dev"
  if command -v nmcli >/dev/null && nmcli -t -f DEVICE device 2>/dev/null | grep -qx "$dev"; then
    nmcli device disconnect "$dev" >/dev/null 2>&1; sleep 2; nmcli device connect "$dev" >/dev/null 2>&1
  else
    ip link set "$dev" down; sleep 2; ip link set "$dev" up
    command -v networkctl >/dev/null && networkctl reconfigure "$dev" >/dev/null 2>&1
  fi
  sleep "$WAIT"
  route=$(ip route show default 2>/dev/null | head -1)
  gw=$(awk '{for(i=1;i<NF;i++) if($i=="via"){print $(i+1); exit}}' <<<"$route")
}

if reachable; then
  [ -f "$RUN/fails" ] && log "network fine again (after $(cat "$RUN/fails") failed checks)"
  rm -f "$RUN/fails"
  exit 0
fi

fails=$(( $(cat "$RUN/fails" 2>/dev/null || echo 0) + 1 ))
echo "$fails" > "$RUN/fails"
log "router ${gw:-(no default route)} not reachable over ${dev:-?} (check $fails in a row)"

if [ "$fails" -eq 1 ]; then
  reconnect
  if reachable; then log "fixed by reconnecting"; rm -f "$RUN/fails"; fi
  exit 0
fi

# the second failed check in a row: reboot, within the limits
now=$(date +%s)
uptime=$(cut -d. -f1 "${LAB_WATCHDOG_UPTIME:-/proc/uptime}")
recent=$(cat "$STATE/reboots" 2>/dev/null | awk -v now="$now" 'now - $1 < 86400 {n++} END {print n+0}')
if [ "$uptime" -lt "$MIN_UPTIME" ]; then
  log "no reboot: up only ${uptime}s"; reconnect
elif [ "$recent" -ge "$MAX_REBOOTS" ]; then
  log "no reboot: $recent in the last 24 hours already (limit $MAX_REBOOTS), the router or the line may be down; reconnecting only"
  reconnect
else
  { cat "$STATE/reboots" 2>/dev/null | awk -v now="$now" 'now - $1 < 86400'; echo "$now"; } > "$STATE/reboots.new"
  mv "$STATE/reboots.new" "$STATE/reboots"
  log "rebooting (reboot $((recent + 1)) of at most $MAX_REBOOTS in 24 hours)"
  ${LAB_WATCHDOG_REBOOT:-systemctl reboot}
fi
WATCHDOG
}

setup_watchdog() {
  step "Network watchdog (every 5 minutes; reconnects, reboots at most twice a day)"
  mkdir -p /opt/lab && chmod 700 /opt/lab   # private, as keep_settings leaves it (lab.conf)
  watchdog_script > /opt/lab/lab-watchdog.sh && chmod 755 /opt/lab/lab-watchdog.sh
  cat > /etc/systemd/system/lab-watchdog.service <<'EOF'
[Unit]
Description=lab watchdog: reconnect or reboot when the router stops answering
After=network-online.target

[Service]
Type=oneshot
ExecStart=/opt/lab/lab-watchdog.sh
EOF
  cat > /etc/systemd/system/lab-watchdog.timer <<'EOF'
[Unit]
Description=lab watchdog every 5 minutes

[Timer]
OnBootSec=10min
OnUnitActiveSec=5min
AccuracySec=30s

[Install]
WantedBy=timers.target
EOF
  systemctl daemon-reload
  systemctl enable --now lab-watchdog.timer >/dev/null
  /opt/lab/lab-watchdog.sh >/dev/null && echo "The router answers now; journalctl -t lab-watchdog shows what the watchdog does."
}

# ---- fan: an old Mac's fan (without macOS the SMC keeps it at its minimum, however hot the CPU gets) ----
# mbpfan drives it from the CPU temperature (applesmc, coretemp). Only on Apple hardware; elsewhere nothing to do.
# A hot CPU under hours of test runs is a suspect for the Wi-Fi stalls the watchdog catches.
is_mac() { [ -d /sys/devices/platform/applesmc.768 ] || grep -qi '^apple' /sys/class/dmi/id/sys_vendor 2>/dev/null; }
setup_fan() {
  step "Fan control (mbpfan: the fan follows the CPU temperature)"
  is_mac || { echo "Not a Mac: nothing to do."; return 0; }
  printf 'applesmc\ncoretemp\n' > /etc/modules-load.d/lab-fan.conf
  modprobe applesmc 2>/dev/null || true
  modprobe coretemp 2>/dev/null || true
  export DEBIAN_FRONTEND=noninteractive
  dpkg -s mbpfan >/dev/null 2>&1 || { apt-get update -q >/dev/null && apt-get -yq install mbpfan >/dev/null; }
  systemctl enable --now mbpfan >/dev/null
  echo "mbpfan $(systemctl is-active mbpfan); fan at $(cat /sys/devices/platform/applesmc.768/fan1_input 2>/dev/null || echo '?') rpm"
}

# ---- ci-tools: the runner as GitHub's ubuntu-latest (jobs written for GitHub's runners run here unchanged) ----
# GitHub's own scripts (actions/runner-images, at RUNNER_IMAGES_REF), for what workflows commonly use: apt as GitHub
# configures it, its vital and common packages (compilers, zip, xvfb, ...), git and git-lfs, gh, yq, Python, zstd,
# Google Chrome (with it the desktop libraries, GTK and others, that Electron and headed browsers need).
# Docker is there already (provision: Docker's own packages, as in GitHub's image). Not the rest of the image (Android,
# Java, other browsers, ...: 80 GB), and not GitHub's tests of it (PowerShell). Runs again when RUNNER_IMAGES_REF or
# the list below changes.
CI_TOOLS="configure-apt install-apt-vital install-apt-common install-git install-git-lfs install-github-cli install-google-chrome install-yq install-python install-zstd"
ci_tools_script() {   # the script run inside ci (as root); it goes in on stdin, so the token is in no command line
  local token=${GITHUB_TOKEN:-}
  [ -r "${GITHUB_TOKEN_FILE:-}" ] && token=$(cat "$GITHUB_TOKEN_FILE")
  cat <<SCRIPT
set -euo pipefail
ref='$RUNNER_IMAGES_REF'
export GITHUB_TOKEN=$(printf %q "$token")
done_file="/opt/runner-images/.done-\${ref//\//-}-$(printf %s "$CI_TOOLS" | cksum | cut -d' ' -f1)"
[ -f "\$done_file" ] && { echo "ci has GitHub's tools of \$ref already."; exit 0; }
rm -rf /opt/runner-images && mkdir -p /opt/runner-images && cd /opt/runner-images
curl -fsSL "https://github.com/actions/runner-images/archive/refs/tags/\$ref.tar.gz" | tar xz --strip-components=3 --wildcards '*/images/ubuntu/*'
cp toolsets/toolset-2604.json toolset.json
# GitHub's helpers ask api.github.com for release assets without a token: 60 requests an hour per IP, used up quickly
# on a shared home IP. With a token (oven setup sends GH_TOKEN, GITHUB_TOKEN or gh's login) that one curl carries it.
if [ -n "\$GITHUB_TOKEN" ]; then
  grep -qF 'curl -sSL -o "\$response_path"' scripts/helpers/install.sh || { echo "ERROR: GitHub's get_github_api_json changed; lab-setup.sh's token patch needs updating"; exit 1; }
  sed -i 's|curl -sSL -o "\$response_path"|curl -sSL -H "Authorization: Bearer \$GITHUB_TOKEN" -o "\$response_path"|' scripts/helpers/install.sh
fi
export HELPER_SCRIPTS=/opt/runner-images/scripts/helpers INSTALLER_SCRIPT_FOLDER=/opt/runner-images DEBIAN_FRONTEND=noninteractive
invoke_tests() { :; }   # GitHub's image tests (PowerShell, Pester) are not run here
export -f invoke_tests
apt-get update -q >/dev/null
for s in $CI_TOOLS; do
  echo "  \$s"
  bash "scripts/build/\$s.sh" > "/var/log/runner-images-\$s.log" 2>&1 || { echo "FAILED: \$s (/var/log/runner-images-\$s.log in ci)"; tail -20 "/var/log/runner-images-\$s.log"; exit 1; }
done
touch "\$done_file"
echo "ci has GitHub's tools of \$ref."
SCRIPT
}
setup_ci_tools() {
  step "ci as GitHub's ubuntu-latest: GitHub's scripts ($RUNNER_IMAGES_REF)"
  exists ci || { echo "ERROR: no container ci yet (sudo bash $0)"; exit 1; }
  ci_tools_script | lxc exec ci -- bash -s
}

# ---- check: what is there (read-only; the lxd group is enough) ------------------
check() {
  local ok=0
  DEV_IP=${DEV_IP:-$(lxc config device get dev eth0 ipv4.address 2>/dev/null || true)}
  DOMAIN=${DOMAIN:-$(lxc exec dev -- sed -n 's/^DOMAIN=//p' /opt/traefik/.env 2>/dev/null || true)}
  say() { if [ "$1" = yes ]; then echo "✓ $2"; else echo "✗ $2"; ok=1; fi; }
  say "$(command -v lxc >/dev/null && echo yes || echo no)" "LXD installed"
  command -v lxc >/dev/null || return 1
  say "$(exists ci && echo yes || echo no)" "container ci $(lxc list ci -f csv -c s 2>/dev/null)"
  say "$(runner_registered && echo yes || echo no)" "GitHub runner registered in ci"
  say "$(exists ci && lxc exec ci -- sh -c 'ls /opt/runner-images/.done-* >/dev/null 2>&1' && echo yes || echo no)" "GitHub's tools in ci (ci-tools)"
  say "$(exists dev && echo yes || echo no)" "container dev $(lxc list dev -f csv -c s 2>/dev/null) ${DEV_IP:-}"
  say "$(exists dev && lxc exec dev -- docker info >/dev/null 2>&1 && echo yes || echo no)" "Docker in dev"
  say "$(traefik_configured && echo yes || echo no)" "Traefik configured in dev ${DOMAIN:-}"
  say "$(exists dev && lxc exec dev -- sh -c 'docker ps --filter ancestor=traefik:v3 -q | grep -q .' 2>/dev/null && echo yes || echo no)" "Traefik running"
  say "$(systemctl is-active lab-watchdog.timer >/dev/null 2>&1 && echo yes || echo no)" "network watchdog (lab-watchdog.timer)"
  if is_mac; then say "$(systemctl is-active mbpfan >/dev/null 2>&1 && echo yes || echo no)" "fan control (mbpfan)"; fi
  for c in ci dev; do
    say "$(exists $c && lxc query "/1.0/instances/$c/snapshots" 2>/dev/null | grep -q '/clean"' && echo yes || echo no)" "snapshot $c/clean"
  done
  return $ok
}
if [ "$STEP" = check ]; then check; exit $?; fi
if [ "$STEP" = watchdog-script ]; then watchdog_script; exit 0; fi   # for the tests
if [ "$STEP" = ci-tools-script ]; then ci_tools_script; exit 0; fi   # for the tests, and to run it by hand
if [ "$STEP" = ci-tools ]; then setup_ci_tools; exit $?; fi         # the lxd group is enough
if [ "$STEP" = key ]; then setup_key; exit $?; fi      # the lxd group is enough

[ "$(id -u)" -eq 0 ] || { echo "Run with: sudo bash $0 $STEP"; exit 1; }
ADMIN=${ADMIN_USER:-${SUDO_USER:-}}
[ -n "$ADMIN" ] || { echo "Set ADMIN_USER in lab.env or run via sudo"; exit 1; }
CT_OPTS=(-c security.nesting=true -c security.syscalls.intercept.mknod=true
         -c security.syscalls.intercept.setxattr=true -c limits.memory=$MEM)
ROUTE=$(ip route get 1.1.1.1)
PARENT=$(awk '{for(i=1;i<NF;i++) if($i=="dev"){print $(i+1); exit}}' <<<"$ROUTE")   # Wi-Fi or Ethernet
GW=$(awk '{for(i=1;i<NF;i++) if($i=="via"){print $(i+1); exit}}' <<<"$ROUTE")       # your router
LAN=$(ip -4 route show dev "$PARENT" scope link | awk 'NR==1{print $1}')              # e.g. 192.168.1.0/24
LAN=${LAN:-192.168.0.0/16}

keep_settings() {   # what the next run needs, no secrets
  mkdir -p /opt/lab && chmod 700 /opt/lab
  { for v in DEV_IP DOMAIN RUNNER_NAME IMAGE MEM ADMIN_USER; do [ -n "${!v:-}" ] && printf '%s=%q\n' "$v" "${!v}"; done; } > /opt/lab/lab.conf
  [ -n "${ADMIN_USER:-}" ] || printf 'ADMIN_USER=%q\n' "$ADMIN" >> /opt/lab/lab.conf
  chmod 600 /opt/lab/lab.conf
}

provision() {   # wait for boot + internet, then install Docker inside container $1
  lxc exec "$1" -- systemctl is-system-running --wait >/dev/null 2>&1 || true
  for i in $(seq 30); do
    # TCP, not ping: some networks drop ICMP (GitHub's hosted runners do)
    lxc exec "$1" -- timeout 3 bash -c 'exec 3<>/dev/tcp/1.1.1.1/443' >/dev/null 2>&1 && break
    [ "$i" -eq 30 ] && { echo "ERROR: $1 has no internet"; exit 1; }
    sleep 2
  done
  lxc exec "$1" -- bash -c 'set -o pipefail; export DEBIAN_FRONTEND=noninteractive
    echo net.ipv4.ip_forward=1 > /etc/sysctl.d/99-forward.conf && sysctl -q -p /etc/sysctl.d/99-forward.conf
    apt-get update -q && apt-get -yq upgrade && apt-get -yq install curl jq openssh-server
    command -v docker >/dev/null || curl -fsSL https://get.docker.com | sh || apt-get -yq install docker.io docker-compose-v2'
}

setup_lxd() {
  step "LXD"
  snap list lxd >/dev/null 2>&1 || snap install lxd
  lxd waitready
  lxc storage list -f csv | grep -q . || lxd init --auto --storage-backend=dir
  usermod -aG lxd "$ADMIN"
}

setup_runner() {   # $1: ask (a token is needed now) or maybe (only with a token or a terminal)
  if runner_registered; then echo "GitHub runner '$RUNNER_NAME' is registered already."; return; fi
  if [ "$1" = maybe ] && ! [ -t 0 ] && [ -z "${RUNNER_TOKEN:-}" ]; then SKIP_RUNNER=1; return; fi
  ask RUNNER_URL "GitHub repo or org URL (https://github.com/you/repo)"
  ask_secret RUNNER_TOKEN "Runner token, valid 1 hour (repo > Settings > Actions > Runners > New self-hosted runner)"
  lxc exec ci -- bash -s <<EOF || SKIP_RUNNER=2
set -euo pipefail
id runner >/dev/null 2>&1 || useradd -m -s /bin/bash -G docker,sudo runner
echo 'runner ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/runner
DEBIAN_FRONTEND=noninteractive apt-get -yq install libicu-dev >/dev/null
mkdir -p /home/runner/actions-runner && cd /home/runner/actions-runner
if [ ! -f config.sh ]; then
  VER=\$(curl -fsSL https://api.github.com/repos/actions/runner/releases/latest | jq -r .tag_name | sed 's/^v//')
  curl -fsSL "https://github.com/actions/runner/releases/download/v\$VER/actions-runner-linux-x64-\$VER.tar.gz" | tar xz
  chown -R runner:runner /home/runner/actions-runner
fi
if [ ! -f .runner ]; then
  su runner -c "./config.sh --unattended --replace --url '${RUNNER_URL:-}' --token '${RUNNER_TOKEN:-}' --name $RUNNER_NAME --labels $RUNNER_NAME"
  ./svc.sh install runner
fi
./svc.sh start || true
EOF
}

setup_ci() {
  step "Container 'ci': GitHub runner"
  lxc network show cibr0 >/dev/null 2>&1 || lxc network create cibr0
  if ! lxc network acl show ci-isolate >/dev/null 2>&1; then   # internet yes, home network no
    lxc network acl create ci-isolate
    lxc network acl rule add ci-isolate egress action=reject destination=192.168.0.0/16
    [ "$LAN" = 192.168.0.0/16 ] || lxc network acl rule add ci-isolate egress action=reject destination="$LAN"
  fi
  lxc network set cibr0 security.acls=ci-isolate \
    security.acls.default.egress.action=allow security.acls.default.ingress.action=allow
  exists ci || { lxc init "$IMAGE" ci --network cibr0 "${CT_OPTS[@]}"; lxc start ci; }
  provision ci
  setup_ci_tools
  setup_runner maybe
}


setup_dev() {
  step "Container 'dev': ${DEV_IP} on your home network"
  if ! exists dev; then
    lxc init "$IMAGE" dev "${CT_OPTS[@]}"
    # ipvlan L2: own IP on your network, works over Wi-Fi (shares the server's MAC address)
    lxc config device add dev eth0 nic nictype=ipvlan mode=l2 parent="$PARENT" \
      ipv4.address="$DEV_IP" ipv4.gateway="$GW"
    local tmp; tmp=$(mktemp -d)
    cat > "$tmp/60-lan.yaml" <<EOF
network:
  version: 2
  ethernets:
    eth0:
      dhcp4: false
      addresses: [$DEV_IP/24]
      routes:
        - to: default
          via: $GW
      nameservers:
        addresses: [$GW]
EOF
    echo 'network: {config: disabled}' > "$tmp/99-no-network.cfg"
    lxc file push "$tmp/60-lan.yaml" dev/etc/netplan/60-lan.yaml --mode 0600
    lxc file push "$tmp/99-no-network.cfg" dev/etc/cloud/cloud.cfg.d/99-no-network.cfg
    rm -rf "$tmp"
    lxc start dev
    provision dev
    lxc exec dev -- usermod -aG docker ubuntu
    printf 'ubuntu:%s\n' "$DEV_PW" | lxc exec dev -- chpasswd
    lxc exec dev -- bash -c "printf 'PasswordAuthentication yes\n' > /etc/ssh/sshd_config.d/00-password.conf; systemctl try-reload-or-restart ssh || true"
    # passwordless sudo for ubuntu inside dev only (oven reboot --oven); dev is a container, not the host
    lxc exec dev -- bash -c "echo 'ubuntu ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/90-ubuntu && chmod 440 /etc/sudoers.d/90-ubuntu"
  else
    provision dev
  fi
  setup_key
}

setup_traefik() {   # $1: ask (new keys asked when missing) or keep (an existing .env stays)
  step "Traefik in dev: https://<name>.$DOMAIN"
  exists dev || { echo "ERROR: no container dev yet (sudo bash $0)"; exit 1; }
  if [ "$1" = ask ] || ! traefik_configured; then
    ask ACME_EMAIL "Email for Let's Encrypt"
    ask OVH_AK "OVH application key"
    ask_secret OVH_AS "OVH application secret (32 characters)"
    ask_secret OVH_CK "OVH consumer key"
  fi
  local tmp; tmp=$(mktemp -d)
  cat > "$tmp/compose.yaml" <<'EOF'
services:
  traefik:
    image: traefik:v3
    restart: unless-stopped
    command:
      - --providers.docker=true
      - --providers.docker.exposedbydefault=false
      - --providers.docker.network=web
      - --entrypoints.web.address=:80
      - --entrypoints.web.http.redirections.entrypoint.to=websecure
      - --entrypoints.web.http.redirections.entrypoint.scheme=https
      - --entrypoints.websecure.address=:443
      - --entrypoints.websecure.http.tls.certresolver=le
      - --entrypoints.websecure.http.tls.domains[0].main=${DOMAIN}
      - --entrypoints.websecure.http.tls.domains[0].sans=*.${DOMAIN}
      - --certificatesresolvers.le.acme.email=${ACME_EMAIL}
      - --certificatesresolvers.le.acme.storage=/certs/acme.json
      - --certificatesresolvers.le.acme.dnschallenge.provider=ovh
    environment:
      OVH_ENDPOINT: ovh-eu
      OVH_APPLICATION_KEY: ${OVH_APPLICATION_KEY}
      OVH_APPLICATION_SECRET: ${OVH_APPLICATION_SECRET}
      OVH_CONSUMER_KEY: ${OVH_CONSUMER_KEY}
    ports: ["80:80", "443:443"]
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock:ro
      - ./certs:/certs
    networks: [web]
networks:
  web:
    external: true
EOF
  lxc exec dev -- mkdir -p /opt/traefik/certs
  lxc file push "$tmp/compose.yaml" dev/opt/traefik/compose.yaml
  if [ -n "${OVH_AK:-}" ]; then
    printf 'DOMAIN=%s\nACME_EMAIL=%s\nOVH_APPLICATION_KEY=%s\nOVH_APPLICATION_SECRET=%s\nOVH_CONSUMER_KEY=%s\n' \
      "$DOMAIN" "$ACME_EMAIL" "$OVH_AK" "$OVH_AS" "$OVH_CK" > "$tmp/.env"
    lxc file push "$tmp/.env" dev/opt/traefik/.env --mode 0600
  fi
  rm -rf "$tmp"
  lxc exec dev -- bash -c 'docker network inspect web >/dev/null 2>&1 || docker network create web
    cd /opt/traefik && docker compose up -d'
}

take_snapshots() {
  step "Snapshots of the clean state (oven reset goes back to them)"
  for c in ci dev; do exists "$c" && lxc snapshot "$c" clean --reuse; done
}

SKIP_RUNNER=0
case "$STEP" in
  all)
    ask DEV_IP "dev's IP address on your network (outside the router's DHCP range)"
    ask DOMAIN "Domain of the apps (<name>.<domain>, a wildcard DNS record points to dev's IP)"
    exists dev || ask_secret DEV_PW "Password for logging in to dev (user ubuntu)"
    keep_settings
    setup_lxd
    setup_ci
    setup_dev
    setup_traefik keep
    setup_watchdog
    setup_fan
    take_snapshots
    cat <<EOF

Done.
  GitHub   : runner '$RUNNER_NAME' should be Idle. In workflows: runs-on: [self-hosted, $RUNNER_NAME]
  dev      : ssh ubuntu@$DEV_IP   (not reachable from this server itself - that's how ipvlan works)
  DNS      : add an A record  *.$DOMAIN -> $DEV_IP  in your router
  Reset    : oven reset   (or: sudo lxc restore dev clean)
EOF
    [ "$SKIP_RUNNER" -eq 0 ] || echo "  RUNNER   : not registered yet (token missing or expired): oven setup <server> --only runner"
    ;;
  runner)   exists ci || { echo "ERROR: no container ci yet (sudo bash $0)"; exit 1; }; setup_runner ask ;;
  traefik)  ask DOMAIN "Domain of the apps"; keep_settings; setup_traefik ask ;;
  snapshot) take_snapshots ;;
  watchdog) setup_watchdog ;;
  fan)      setup_fan ;;
  *)        echo "Unknown step '$STEP' (all, check, runner, ci-tools, traefik, key, watchdog, fan, snapshot)"; exit 2 ;;
esac
