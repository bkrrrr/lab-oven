#!/bin/bash
# install-host.sh - runs inside the freshly installed system at the end of the automatic install
# (autoinstall late-commands). Network, Wi-Fi, lid, and the first-boot job. No secrets printed.
set -uo pipefail
cd /opt/lab

# NetworkManager runs all connections; Wi-Fi profile comes pre-filled from lab.env
printf 'network:\n  version: 2\n  renderer: NetworkManager\n' > /etc/netplan/01-network-manager.yaml
chmod 600 /etc/netplan/01-network-manager.yaml
if [ -f home-wifi.nmconnection ]; then
  install -m 600 home-wifi.nmconnection /etc/NetworkManager/system-connections/home-wifi.nmconnection
  rm -f home-wifi.nmconnection
fi

# Broadcom Wi-Fi driver (first boot retries if this fails)
lspci | grep -qiE 'network.*broadcom|broadcom.*(wireless|802\.11)' &&
  DEBIAN_FRONTEND=noninteractive apt-get install -y broadcom-sta-dkms

# Stay awake with the lid closed, screen off while it's closed
mkdir -p /etc/systemd/logind.conf.d
printf '[Login]\nHandleLidSwitch=ignore\nHandleLidSwitchExternalPower=ignore\nHandleLidSwitchDocked=ignore\n' \
  > /etc/systemd/logind.conf.d/lid.conf
cat > /etc/acpi/lid-backlight.sh <<'EOF'
#!/bin/sh
for b in /sys/class/backlight/*; do
  if grep -q closed /proc/acpi/button/lid/*/state; then echo 0; else cat "$b/max_brightness"; fi > "$b/brightness"
done
EOF
chmod +x /etc/acpi/lid-backlight.sh
printf 'event=button/lid.*\naction=/etc/acpi/lid-backlight.sh\n' > /etc/acpi/events/lid-backlight
echo '@reboot root sleep 15; /etc/acpi/lid-backlight.sh' > /etc/cron.d/lid-backlight

# Ubuntu always shows up as "EFI Boot" in the Mac's Option menu
grub-install --target=x86_64-efi --efi-directory=/boot/efi --force-extra-removable --no-nvram || true

# First boot: set passwords, then build the lab (lab-setup.sh) unattended
chmod 700 /opt/lab; chmod 600 /opt/lab/lab.env; chmod +x /opt/lab/*.sh
cat > /etc/systemd/system/lab-firstboot.service <<'EOF'
[Unit]
Description=Lab first-boot setup (LXD, ci, dev)
Wants=network-online.target
After=network-online.target cloud-final.service snapd.seeded.service
ConditionPathExists=/opt/lab/lab.env

[Service]
Type=oneshot
ExecStart=/opt/lab/firstboot.sh
StandardOutput=journal+console
StandardError=journal+console
TimeoutStartSec=infinity

[Install]
WantedBy=multi-user.target
EOF
systemctl enable lab-firstboot.service
exit 0
