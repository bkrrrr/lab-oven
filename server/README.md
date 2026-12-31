# An old laptop as a lab server for oven

What you get: Ubuntu Server running only LXD, with two system containers:

- **ci**: a GitHub Actions runner with Docker and the tools of GitHub's `ubuntu-latest` (GitHub's own install scripts). Jobs get root inside it only; it reaches the internet, not your home network.
- **dev**: the oven. It has Docker and Traefik, its own IP on your network, and `https://<name>.<domain>` with a Let's Encrypt wildcard certificate.

Both keep a `clean` snapshot (`oven reset`). A watchdog on the server checks every 5 minutes that the router
answers: it reconnects, and if that does not help, reboots (at most twice in 24 hours; `journalctl -t lab-watchdog`).
On a Mac, mbpfan drives the fan from the CPU temperature (without macOS it stays at its minimum).

## Before

1. **Hardware:** a 64-bit Intel machine (an old MacBook works). On a Mac, keep the battery in, or the CPU runs at about 1 GHz.
2. **Partitions** (macOS Disk Utility):
   - `LINUX`: 5 GB, MS-DOS (FAT), for the installer;
   - `UBUNTU`: 100+ GB, Mac OS Extended (Journaled); it gets erased.

   macOS stays.
3. **DNS API key** for the certificate. These scripts use OVH (`eu.api.ovh.com/createToken`), with rights only on:
   - `GET /domain/zone/<zone>/record/*`
   - `POST /domain/zone/<zone>/record`
   - `DELETE /domain/zone/<zone>/record/*`
   - `POST /domain/zone/<zone>/refresh`

   The secret has 32 characters.
4. **Wildcard DNS record** `*.<domain>` → the oven's IP (`DEV_IP`, outside your DHCP range). Use your router's DNS, or a public A record. Chrome's secure DNS skips the router.
5. Copy `lab.env.example` to `lab.env` and fill it in. A GitHub runner token is valid for 1 hour, so create it right before booting, or leave it empty and register later.

## Install

```sh
bash make-lab-installer.sh            # on the laptop's macOS; shows which partition gets erased, asks first
```

1. Connect Ethernet or USB tethering; the install needs internet.
2. Restart holding Option, pick **EFI Boot**, and answer **yes** to the autoinstall question.
3. When the install has finished, unplug the cable and let it reboot.

The first boot joins your Wi-Fi and builds LXD, `ci`, `dev` and Traefik (~20 minutes), then deletes the secrets. To follow it: `journalctl -u lab-firstboot`.

On any Ubuntu Server instead: from your laptop `oven setup user@server` (nothing to install there), or on the server `sudo bash lab-setup.sh`. Both ask for what's missing, secrets hidden.

## Your Mac

- **ssh without passwords:**
  - a key: `ssh-copy-id ubuntu@<DEV_IP>`;
  - or the Keychain helper `askpass-keychain`: copy it to `~/.ssh/`, store the password with `security add-generic-password -s "ssh ubuntu@<DEV_IP>" -a ubuntu -w`, then `export SSH_ASKPASS=~/.ssh/askpass-keychain SSH_ASKPASS_REQUIRE=force`.
- `npm i -g lab-oven`, then `oven init` (the ssh login, the domain, and the server's ssh login for `oven reset`). `oven doctor` checks it all.

## Gotchas

| Symptom | Cause | Fix |
| --- | --- | --- |
| Docker containers in dev get no connection | ipvlan L3S mode | ipvlan L2 (lab-setup.sh does it) |
| dev unreachable from the server itself | ipvlan never lets host and container talk | expected; test from another device |
| OVH `Invalid signature` | the secret copied incompletely | a new key; check its 32 characters |
| Works in Safari, not in Chrome | Chrome's secure DNS skips the router | a public A record, or secure DNS off |
| Electron crashes unpacking itself | an old CPU without AVX2 (Node 26's unzip) | oven's `--electron` unpacks it with Python or unzip |
