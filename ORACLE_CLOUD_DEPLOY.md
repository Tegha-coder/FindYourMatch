# Deploying FindYourMatch on Oracle Cloud (OCI)

FindYourMatch is a long-running Node.js + Socket.IO app. Accounts/messages are
stored as JSON files under `DATA_DIR` (`./data` by default), uploads are stored in
`./uploads`, and sessions/sockets live in memory. Use a single Node process and
never expose port `8080` publicly.

Oracle Cloud is a good fit through the **Always Free** compute tier. You still
need a domain name from a registrar (Hostinger Domains, Namecheap, Cloudflare,
Porkbun, etc.) — Oracle Cloud does not sell domains.

## 1. Buy a domain

1. Buy the domain from any registrar.
2. Add these DNS records at the registrar / DNS provider:
   - `A` `@` → your Oracle instance's public IPv4 address
   - `A` `www` → your Oracle instance's public IPv4 address
3. Remove conflicting parked-domain records for `@` / `www`.
4. If using Cloudflare DNS, start with **DNS only** (grey cloud) so Certbot can
   issue the certificate cleanly, or use Cloudflare SSL **Full (strict)** later.

Wait until DNS resolves:

```bash
nslookup your-domain.com
nslookup www.your-domain.com
```

Both should return the Oracle public IP.

## 2. Create the Oracle Cloud instance

1. Sign in at <https://cloud.oracle.com>.
2. Go to **Compute → Instances → Create instance**.
3. Name it `findyourmatch`.
4. **Image:** Canonical **Ubuntu 24.04 LTS** (important: this guide uses the
   Ubuntu default user `ubuntu`).
5. **Shape:**
   - **Ampere A1 Flex** (`VM.Standard.A1.Flex`) — Always Free eligible, for
     example 1 OCPU / 6 GB RAM (ARM64 is fine; all app dependencies are pure JS)
   - or **VM.Standard.E2.1.Micro** (AMD, Always Free eligible)
6. **Networking:** create/select a VCN with a public subnet and assign a public
   IPv4 address.
7. **SSH keys:** upload your public key or let OCI generate a key pair and
   download the private key. You need this to SSH in.
8. Create the instance and copy its **public IPv4 address**.

Tip: assign a **Reserved public IP** in OCI if you want the address to remain
stable if the instance is stopped/recreated. Ephemeral public IPs can change.

## 3. Open ports in Oracle Cloud

In OCI, open the VCN firewall (Security List or Network Security Group attached
to the instance):

| Direction | Source | Protocol | Destination port | Purpose |
|---|---|---|---|---|
| Ingress | `0.0.0.0/0` | TCP | `80` | HTTP → HTTPS redirect / Certbot |
| Ingress | `0.0.0.0/0` | TCP | `443` | HTTPS site, Socket.IO WebSockets |
| Ingress | your IP (best) | TCP | `22` | SSH |

Do **not** open port `8080` publicly.

Ubuntu images on OCI also have an OS-level firewall (iptables). You will open
ports there in step 5 after logging in.

## 4. SSH in and install software

From your computer, using the private key downloaded from OCI:

```bash
chmod 600 path/to/private-key.key
ssh -i path/to/private-key.key ubuntu@YOUR_ORACLE_PUBLIC_IP
```

Then on the server:

```bash
sudo apt update && sudo apt upgrade -y
sudo apt install -y git curl nano nginx certbot python3-certbot-nginx build-essential iptables-persistent
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt install -y nodejs
node -v    # v20.x or newer
npm -v
sudo npm install -g pm2
```

## 5. Open the OS firewall on Ubuntu (OCI)

OCI Ubuntu images commonly have an iptables rule that rejects incoming traffic.
Allow SSH, HTTP and HTTPS at the OS level:

```bash
sudo iptables -I INPUT 1 -p tcp --dport 22 -j ACCEPT
sudo iptables -I INPUT 1 -p tcp --dport 80 -j ACCEPT
sudo iptables -I INPUT 1 -p tcp --dport 443 -j ACCEPT
sudo netfilter-persistent save
sudo iptables -L INPUT -n --line-numbers
```

If `ufw` is active (`sudo ufw status`), also run:

```bash
sudo ufw allow OpenSSH
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
```

Do not enable `ufw` if it is inactive unless you also allow SSH first.

## 6. Clone and install the app

```bash
cd /home/ubuntu
git clone https://github.com/Tegha-coder/FindYourMatch.git findyourmatch
cd findyourmatch
npm ci --omit=dev
mkdir -p data uploads
```

## 7. Create `.env`

```bash
cp .env.example .env
nano .env
```

Minimum values for a live site:

```env
NODE_ENV=production
PORT=8080
SESSION_SECRET=replace-with-a-long-random-string
APP_BASE_URL=https://your-domain.com
SUPPORT_EMAIL=you@your-domain.com
DATA_DIR=/home/ubuntu/findyourmatch/data

# First-run admin — only used when data/users.json does not exist yet
ADMIN_EMAIL=you@your-domain.com
ADMIN_PASSWORD=replace-with-a-strong-password
ADMIN_NAME=Administrator
SEED_DEMO_DATA=0

# Required for male anti-fraud/signup checks
IP_CHECK_API_KEY=your-proxycheck-or-ipinfo-key
IP_CHECK_PROVIDER=proxycheck

# Recommended for real email verification/reset
SMTP_HOST=smtp-relay.brevo.com
SMTP_PORT=587
SMTP_USER=your-smtp-login@smtp-brevo.com
SMTP_PASS=your-smtp-key
SMTP_FROM=you@your-domain.com
SMTP_FROM_NAME="FindYourMatch"

# Optional but needed for full production features
GOOGLE_CLIENT_ID=your-google-client-id.apps.googleusercontent.com
TWILIO_ACCOUNT_SID=your-twilio-account-sid
TWILIO_AUTH_TOKEN=your-twilio-auth-token
TWILIO_FROM_NUMBER=+15551234567
NOWPAYMENTS_API_KEY=your-nowpayments-key
NOWPAYMENTS_IPN_SECRET=your-nowpayments-ipn-secret
```

Generate `SESSION_SECRET` with:

```bash
openssl rand -hex 32
```

Notes:

- `APP_BASE_URL` must be your exact final HTTPS domain (no trailing slash).
- For a fresh public site use `SEED_DEMO_DATA=0` and your own admin credentials.
  To enable demo accounts set `SEED_DEMO_DATA=1`; defaults are
  `admin@site.com` / `admin123` and demo users with `password123`.
- Without SMTP/Twilio, verification codes are shown on-screen instead of being
  emailed/texted. Configure them before public launch.
- If migrating from Render with a persistent disk, copy its `data/` and
  `uploads/` folders here before first start.
- `DATA_DIR` should be writable by the `ubuntu` user. Keeping it inside the
  checkout is fine; just back it up.

## 8. Start the app with PM2

Keep **one instance** — sessions, sockets and JSON data are in memory.

```bash
cd /home/ubuntu/findyourmatch
pm2 start ecosystem.config.cjs
pm2 save
pm2 startup
# Run the command pm2 startup prints (usually prefixed with sudo env PATH=...)
pm2 logs findyourmatch --lines 50
```

Check locally:

```bash
curl http://127.0.0.1:8080/health
# expected: OK
```

## 9. Configure Nginx + WebSocket proxy

Create the WebSocket upgrade map:

```bash
sudo nano /etc/nginx/conf.d/fym-websocket.conf
```

```nginx
map $http_upgrade $connection_upgrade {
    default upgrade;
    '' close;
}
```

Create the site config:

```bash
sudo nano /etc/nginx/sites-available/findyourmatch
```

```nginx
server {
    listen 80;
    listen [::]:80;
    server_name your-domain.com www.your-domain.com;

    client_max_body_size 25m;

    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_cache_bypass $http_upgrade;
        proxy_read_timeout 300s;
        proxy_send_timeout 300s;
    }
}
```

Enable the site and issue HTTPS:

```bash
sudo ln -s /etc/nginx/sites-available/findyourmatch /etc/nginx/sites-enabled/findyourmatch
sudo rm -f /etc/nginx/sites-enabled/default
sudo nginx -t
sudo systemctl reload nginx
sudo certbot --nginx -d your-domain.com -d www.your-domain.com
```

Choose the redirect-to-HTTPS option when prompted.

## 10. Post-deploy checks

Open `https://your-domain.com` and verify:

- `https://your-domain.com/health` returns `OK`.
- `/favicon.ico`, `/logo.png`, `/icon-192.png`, `/icon-512.png`,
  `/manifest.json`, `/sw.js` all load.
- Admin login works with your `ADMIN_EMAIL` / `ADMIN_PASSWORD`.
- Signup/login, email/SMS verification and payment flows work as configured.
- Provider callbacks:
  - NOWPayments IPN: `https://your-domain.com/api/payments/nowpayments-webhook`
  - Google JavaScript origin: `https://your-domain.com`

### Test messages and notification sound

The chime is served from `/sounds/message-notification.wav` and triggered over
Socket.IO when a message or invite arrives. It requires HTTPS and the WebSocket
proxy above.

1. Open `https://your-domain.com` in two windows/devices:
   - Male logged in on one
   - Female or admin on the other
2. **Click/tap once on the male's page after load.** Browsers block audio until
   a user interaction occurs; the app unlocks audio on first click/touch/key.
3. Send a message or admin invite to the male.
4. The male page should show the message and play the chime. On mobile, check
   media volume and silent mode.

If there is no sound:

- `pm2 logs findyourmatch`
- Browser DevTools Console for Socket.IO errors
- Verify the Nginx `Upgrade`/`Connection` headers and WebSocket map
- Open `https://your-domain.com/sounds/message-notification.wav` directly
- Confirm `APP_BASE_URL` matches the live HTTPS domain exactly

## 11. Updates and backups

Update:

```bash
cd /home/ubuntu/findyourmatch
git pull
npm ci --omit=dev
pm2 restart findyourmatch
```

Back up `data/` and `uploads/` regularly:

```bash
tar -czf ~/findyourmatch-backup-$(date +%F).tar.gz \
  /home/ubuntu/findyourmatch/data \
  /home/ubuntu/findyourmatch/uploads
```

The OCI boot volume persists while the instance exists, but **terminating** the
instance can destroy its boot volume. Keep backups or OCI boot-volume backups,
and don't terminate the instance without a snapshot.
