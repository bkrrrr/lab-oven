#!/bin/bash
# make-lab-installer.sh - run in macOS on the MacBook that becomes the lab server.
# Puts a fully preconfigured Ubuntu installer on the FAT partition "LINUX". Booting it
# installs Ubuntu into the partition "UBUNTU" (macOS stays), then the first boot builds
# the whole lab (LXD, ci, dev, Traefik) on its own. No USB stick needed.
#
# Needs, in the same folder as this script:
#   lab.env  install-host.sh  firstboot.sh  lab-setup.sh
# and in Disk Utility: a FAT partition "LINUX" (5 GB) and a "Mac OS Extended" partition "UBUNTU".
#   bash make-lab-installer.sh [path/to/ubuntu-...-live-server-amd64.iso]
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
ISO=${1:-$(ls -t ~/Downloads/ubuntu-*-live-server-amd64.iso 2>/dev/null | head -1)}
INSTALLER_VOL=/Volumes/LINUX
TARGET_VOL=/Volumes/UBUNTU

fail() { echo "ERROR: $*"; exit 1; }
info() { diskutil info "$1" | awk -F': *' -v k="$2" '$1 ~ k {print $2; exit}'; }
bytes() { diskutil info "$1" | sed -n 's/.*Disk Size:.*(\([0-9]*\) Bytes).*/\1/p'; }

# ---- checks -----------------------------------------------------------------
[ -f "$ISO" ] || fail "Ubuntu Server ISO not found (put it in Downloads or pass its path)"
for f in lab.env install-host.sh firstboot.sh lab-setup.sh; do
  [ -f "$HERE/$f" ] || fail "$f missing next to this script"
done
. "$HERE/lab.env"
for v in LAB_HOSTNAME ADMIN_USER ADMIN_PW WIFI_SSID WIFI_PW DEV_IP DOMAIN DEV_PW ACME_EMAIL OVH_AK OVH_AS OVH_CK; do
  [ -n "${!v:-}" ] || fail "$v is empty in lab.env"
done
[ ${#OVH_AS} -eq 32 ] || echo "WARNING: OVH_AS has ${#OVH_AS} characters, usually 32"
[ -d "$INSTALLER_VOL" ] || fail "$INSTALLER_VOL not mounted (FAT partition named LINUX)"
[ -d "$TARGET_VOL" ] || fail "$TARGET_VOL not mounted (Mac OS Extended partition named UBUNTU)"

# ---- partitions ---------------------------------------------------------------
DISK=$(info "$INSTALLER_VOL" "Part of Whole")
TGT=$(info "$TARGET_VOL" "Device Identifier")
INS=$(info "$INSTALLER_VOL" "Device Identifier")
[ "$(info "$TARGET_VOL" "Part of Whole")" = "$DISK" ] || \
  fail "UBUNTU is not a plain partition (APFS?). Erase it in Disk Utility as 'Mac OS Extended (Journaled)'."
ESP=$(diskutil list "$DISK" | awk '$2=="EFI"{print $NF; exit}')
[ -n "$ESP" ] || fail "No EFI partition found on $DISK"
[ "$TGT" != "$INS" ] && [ "$TGT" != "$ESP" ] || fail "Partition mix-up, stopping"
TGT_N=${TGT##*s}; ESP_N=${ESP##*s}
TGT_B=$(bytes "$TGT"); ESP_B=$(bytes "$ESP")

echo "ISO:               $(basename "$ISO")"
echo "Disk:              $DISK  (= /dev/sda in Linux)"
echo "EFI (kept):        $ESP"
echo "Installer (kept):  $INS"
echo "Ubuntu (ERASED):   $TGT  $((TGT_B/1000000000)) GB"
echo "macOS:             untouched"
read -r -p "Correct? [y/N] " ok
[ "$ok" = "y" ] || exit 1

# ---- 1. installer files -------------------------------------------------------
DEV=$(hdiutil attach -nomount "$ISO" | head -1 | awk '{print $1}')
mkdir -p /tmp/iso
sudo mount -t cd9660 "$DEV" /tmp/iso
echo "Copying installer (a few minutes)..."
rsync -r --size-only /tmp/iso/ "$INSTALLER_VOL/" 2>&1 | grep -v "non-regular" || true   # FAT can't hold the ISO's symlink
cp /tmp/iso/boot/grub/grub.cfg "$INSTALLER_VOL/boot/grub/grub.cfg"                      # fresh copies of the
cp /tmp/iso/md5sum.txt "$INSTALLER_VOL/md5sum.txt"                                      # two files we edit
sudo umount /tmp/iso
hdiutil detach "$DEV" >/dev/null

# ---- 2. boot options: run from RAM (frees the disk), skip the media check ----------
sed -i '' 's/ ---/ toram fsck.mode=skip ---/' "$INSTALLER_VOL/boot/grub/grub.cfg"
( cd "$INSTALLER_VOL" && sed -i '' "s|^[0-9a-f]*  ./boot/grub/grub.cfg|$(md5 -q boot/grub/grub.cfg)  ./boot/grub/grub.cfg|" md5sum.txt )

# ---- 3. lab files ---------------------------------------------------------------
rm -rf "$INSTALLER_VOL/lab"; mkdir -p "$INSTALLER_VOL/lab"
cp "$HERE"/{lab.env,install-host.sh,firstboot.sh,lab-setup.sh} "$INSTALLER_VOL/lab/"
cat > "$INSTALLER_VOL/lab/home-wifi.nmconnection" <<EOF
[connection]
id=home-wifi
type=wifi
autoconnect=true

[wifi]
mode=infrastructure
ssid=$WIFI_SSID

[wifi-security]
key-mgmt=wpa-psk
psk=$WIFI_PW

[ipv4]
method=auto

[ipv6]
method=auto
EOF

# ---- 4. the automatic install ---------------------------------------------------
# The password below is a throwaway placeholder; the first boot sets ADMIN_PW from lab.env.
cat > "$INSTALLER_VOL/autoinstall.yaml" <<EOF
autoinstall:
  version: 1
  locale: en_US.UTF-8
  keyboard: {layout: ${KEYBOARD:-de}, variant: mac}
  timezone: ${TIMEZONE:-Europe/Berlin}
  refresh-installer: {update: no}
  identity:
    hostname: $LAB_HOSTNAME
    username: $ADMIN_USER
    realname: $ADMIN_USER
    password: '\$6\$H9MS2amV3HpGF7E7\$jWryTSe0XeaOXWI/Hom.87p6f8li0o/cKUr6fyk8WGu1i45tcWosZbV16iOiGhstTJ77FndYOk5vuthLRt4am0'
  ssh:
    install-server: true
    allow-pw: true
  packages: [network-manager, acpid]
  storage:
    config:
      - {type: disk, id: disk0, path: /dev/sda, ptable: gpt, preserve: true}
      - {type: partition, id: esp, device: disk0, number: $ESP_N, size: $ESP_B, flag: boot, grub_device: true, preserve: true}
      - {type: format, id: esp-fmt, volume: esp, fstype: fat32, preserve: true}
      - {type: partition, id: root, device: disk0, number: $TGT_N, size: $TGT_B, preserve: true}
      - {type: format, id: root-fmt, volume: root, fstype: ext4, preserve: false}
      - {type: mount, id: root-mnt, device: root-fmt, path: /}
      - {type: mount, id: esp-mnt, device: esp-fmt, path: /boot/efi}
  late-commands:
    - sgdisk -t $TGT_N:8300 /dev/sda || true
    - mkdir -p /target/opt/lab && cp /cdrom/lab/* /target/opt/lab/
    - curtin in-target -- bash /opt/lab/install-host.sh
EOF

[ -e "$INSTALLER_VOL/EFI/boot/bootx64.efi" ] || fail "No EFI loader on LINUX"
echo
echo "Ready."
echo " 1. Connect Ethernet or phone USB tethering (needed during the install)."
echo " 2. If you use a runner token: create it now (valid 1 hour) and put it in lab.env, then run this again."
echo " 3. Restart holding Option, pick 'EFI Boot', answer 'yes' to the autoinstall question."
echo " 4. When the install says it's done: unplug the phone/cable, let it reboot. Wi-Fi + lab setup run by themselves"
echo "    (~20 min). Progress on the screen, or later: journalctl -u lab-firstboot"
