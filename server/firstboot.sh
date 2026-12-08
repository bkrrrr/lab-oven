#!/bin/bash
# firstboot.sh - runs once on the first boot after the automatic install (systemd: lab-firstboot).
# Waits for internet, makes sure Wi-Fi works, runs lab-setup.sh with /opt/lab/lab.env,
# then deletes all secrets and disables itself. Log: journalctl -u lab-firstboot
# Re-run by hand if needed:  sudo /opt/lab/firstboot.sh
set -euo pipefail
export PATH=/snap/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
cd /opt/lab
. /opt/lab/lab.env

echo "==> Setting the admin password"
printf '%s:%s\n' "$ADMIN_USER" "$ADMIN_PW" | chpasswd

echo "==> Waiting for internet (up to 10 minutes)"
for i in $(seq 120); do
  curl -fsS -m 5 -o /dev/null https://api.github.com && break
  [ "$i" -eq 120 ] && { echo "No internet. Check Wi-Fi (sudo nmtui), then: sudo /opt/lab/firstboot.sh"; exit 1; }
  sleep 5
done

# Broadcom Wi-Fi driver, in case the installer couldn't build it
if lspci | grep -qiE 'network.*broadcom|broadcom.*(wireless|802\.11)' && ! lsmod | grep -q '^wl '; then
  echo "==> Installing Broadcom Wi-Fi driver, then rebooting"
  DEBIAN_FRONTEND=noninteractive apt-get install -y broadcom-sta-dkms
  reboot; exit 0
fi

echo "==> Waiting for snapd"
snap wait system seed.loaded

LAB_ENV=/opt/lab/lab.env bash /opt/lab/lab-setup.sh

echo "==> Removing secrets (settings without secrets stay in lab.conf)"
grep -E '^(DEV_IP|DOMAIN|RUNNER_NAME|IMAGE|MEM|ADMIN_USER)=' /opt/lab/lab.env > /opt/lab/lab.conf || true
shred -u /opt/lab/lab.env
mkdir -p /mnt/linux
if mount -L LINUX /mnt/linux 2>/dev/null; then       # the installer partition also had them
  rm -f /mnt/linux/lab/lab.env /mnt/linux/autoinstall.yaml
  umount /mnt/linux
fi
systemctl disable lab-firstboot.service
echo "==> Lab is ready."
