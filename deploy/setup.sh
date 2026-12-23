#!/usr/bin/env bash
# First-time setup of a fresh Ubuntu 24.04 droplet for Ringside. Run once as root, from inside the cloned repository:
#   sudo bash deploy/setup.sh
# Safe to run again. Contains no secrets.
set -euo pipefail

[ "$(id -u)" -eq 0 ] || { echo "Run as root: sudo bash deploy/setup.sh" >&2; exit 1; }
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
export DEBIAN_FRONTEND=noninteractive

echo "==> Updating packages"
apt-get update -y
apt-get upgrade -y
apt-get install -y ca-certificates curl gnupg ufw unattended-upgrades git nano cron

echo "==> Docker Engine and the compose plugin (Docker's official apt repository)"
if docker compose version >/dev/null 2>&1; then
  echo "    already installed: $(docker --version)"
else
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
  chmod a+r /etc/apt/keyrings/docker.asc
  # shellcheck disable=SC1091
  CODENAME=$(. /etc/os-release && echo "${UBUNTU_CODENAME:-$VERSION_CODENAME}")
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $CODENAME stable" \
    > /etc/apt/sources.list.d/docker.list
  apt-get update -y
  apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
fi
systemctl enable --now docker

echo "==> Firewall (SSH, HTTP, HTTPS)"
ufw allow OpenSSH
ufw allow 80/tcp
ufw allow 443/tcp
ufw allow 443/udp
ufw --force enable

echo "==> Automatic security updates"
cat > /etc/apt/apt.conf.d/20auto-upgrades <<'CONF'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
APT::Periodic::AutocleanInterval "7";
CONF
systemctl enable --now unattended-upgrades

echo "==> /opt/ringside"
mkdir -p /opt/ringside/backups
chmod 700 /opt/ringside/backups

echo "==> Swap (1 GB, only when RAM is under 2 GB and there is no swap yet)"
mem_mb=$(awk '/^MemTotal:/ {print int($2/1024)}' /proc/meminfo)
if [ "$mem_mb" -lt 1900 ] && [ -z "$(swapon --show --noheadings)" ]; then
  if [ ! -f /swapfile ]; then
    fallocate -l 1G /swapfile || dd if=/dev/zero of=/swapfile bs=1M count=1024
    chmod 600 /swapfile
    mkswap /swapfile
  fi
  swapon /swapfile
  grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
  echo "    swap enabled"
else
  echo "    not needed (RAM ${mem_mb} MB, swap already: $(swapon --show --noheadings | wc -l) device(s))"
fi

echo "==> Nightly database backup (03:17, keeps 14 days)"
cat > /etc/cron.d/ringside-backup <<CRON
SHELL=/bin/bash
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
17 3 * * * root bash $HERE/backup.sh >> /var/log/ringside-backup.log 2>&1
CRON
chmod 644 /etc/cron.d/ringside-backup

cat <<NEXT

Setup done. Next steps (from $HERE):
  1. cp .env.example .env
  2. nano .env      (set SESSION_SECRET and PAPER_RPC_URL; see README.md)
  3. docker compose up -d --build
  4. docker compose ps         (both services should be running; social "healthy")
  5. REQUIRED before the first nightly backup (03:17): put an age post-quantum PUBLIC recipient in /opt/ringside/backup-age.pub (README.md section 6).
     Without it backups are refused (nothing is written, the cron log says why).
NEXT
