# Deploying FindYourMatch on Hostinger

FindYourMatch is a long-running Node.js + Socket.IO app. It keeps sessions and
sockets in memory, writes accounts/messages to JSON files under `DATA_DIR`
(`./data` by default) and stores uploads in `./uploads`.

Use **Hostinger VPS with Ubuntu 24.04 LTS (recommended)**. This gives you Node.js
20+, WebSockets (needed for real-time messages and notification sounds),
persistent files and HTTPS. A shared web-hosting plan is only suitable if it
explicitly supports Node.js, WebSockets and a persistent long-running process;
otherwise it will not run this app reliably.

## 1. Buy a domain

1. In Hostinger hPanel go to **Domains → Get a domain**.
2. Search the name you want and complete checkout.
3. Keep the domain's DNS in Hostinger (default nameservers) if you buy it there.
   If the domain is registered elsewhere, either set its nameservers to
   Hostinger's nameservers or point the `A` records to the VPS IP below.

## 2. Create the VPS and connect the domain

1. In hPanel go to **VPS → Get a VPS** (or order a plan). Choose:
   - **OS:** Ubuntu 24.04 LTS
   - **Size:** at least 2 GB RAM / 1 vCPU (KVM 1 or higher is fine)
   - A region close to your users
2. After provisioning, open **VPS → Overview** and copy:
   - the **IPv4 address**
   - the **SSH username/password or SSH key** details
3. Connect the domain:
   - In **Domains → DNS / Nameservers → DNS Zone Editor**, add/update:
     - `A` record for `@` → your VPS IPv4 address
     - `A` record for `www` → your VPS IPv4 address
   - Remove conflicting parked-domain `A`/`AAAA`/`CNAME` records for `@` or `www`.
4. Wait until DNS resolves (usually 5–30 minutes). Check with:
   ```bash
   nslookup your-domain.com
   nslookup www.your-domain.com
   ```
   Both should return the VPS IPv4 address.

## 3. First server login and software install

SSH into the VPS from your computer:

```bash
ssh root@YOUR_VPS_IP
```

Install system packages, Nginx, Certbot and Node.js 20 LTS:

```bash
apt update && apt upgrade -y
apt install -y git curl nano nginx certbot python3-certbot-nginx build-essential
curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
apt install -y nodejs
node -v   # should be v20.x or newer
npm -v
sudo npm install -g pm2
```

Open only SSH, HTTP and HTTPS in the firewall:

```bash
ufw allow OpenSSH
ufw allow 'Nginx Full'
ufw --force enable
ufw status
```

Do not open port `8080` publicly.

## 4. Upload the code

Choose a persistent path, for example `/home/your-account/domains/your-domain.com`:

```bash
mkdir -p /home/your-account/domains/your-domain.com
cd /home/your-account/domains/your-domain.com
git clone https://github.com/Tegha-coder/FindYourMatch.git app
cd app
npm ci --omit=dev
mkdir -p data uploads
```

## 5. Create `.env`

Copy the example and fill in real values. **Never commit `.env`.**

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
DATA_DIR=/home/your-account/domains/your-domain.com/data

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
NOWPAYMENTS_API_KEY=your-nowpayments-api-key
NOWPAYMENTS_IPN_SECRET=your-nowpayments-ipn-secret
```

Notes:

- Generate a strong session secret with `openssl rand -hex 32`.
- `APP_BASE_URL` must be your final HTTPS domain (no trailing slash). It is used
  for referral links, email links, Google callbacks and the social share image.
- For a fresh public site use `SEED_DEMO_DATA=0` and your own `ADMIN_EMAIL` /
  `ADMIN_PASSWORD`. If you want the sample demo accounts on this server, set
  `SEED_DEMO_DATA=1`; defaults are `admin@site.com` / `admin123` and demo
  accounts with `password123`.
- If you omit `SMTP_*`, verification/reset codes are shown on-screen instead of
  emailed. If you omit Twilio/SMS, phone verification uses the dev on-screen
  code. Configure these before public launch.
- If you have data from another deployment (for example Render with a persistent
  disk), copy its `data/` and `uploads/` folders to this server before first
  start. Otherwise this server starts with a fresh database.

## 6. Start the app with PM2

Keep **one instance** because sessions, Socket.IO connections and JSON data live
in memory.

```bash
cd /home/your-account/domains/your-domain.com/app
pm2 start ecosystem.config.cjs
pm2 save
pm2 startup
# Run the command that pm2 startup prints, if it asks you to.
pm2 logs findyourmatch --lines 50
```

Confirm the app responds locally:

```bash
curl http://127.0.0.1:8080/health
# expected: OK
```

## 7. Configure Nginx and WebSocket proxy

Create the WebSocket upgrade map:

```bash
nano /etc/nginx/conf.d/fym-websocket.conf
```

Put this inside that file:

```nginx
map $http_upgrade $connection_upgrade {
    default upgrade;
    '' close;
}
```

Create the site config:

```bash
nano /etc/nginx/sites-available/findyourmatch
```

Put this inside:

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

Enable it and enable HTTPS:

```bash
ln -s /etc/nginx/sites-available/findyourmatch /etc/nginx/sites-enabled/findyourmatch
rm -f /etc/nginx/sites-enabled/default
nginx -t
systemctl reload nginx
certbot --nginx -d your-domain.com -d www.your-domain.com
```

Certbot will obtain a free Let's Encrypt certificate and redirect HTTP to HTTPS.
Choose the redirect option when asked.

## 8. Post-deploy checks

Open `https://your-domain.com` in a browser and verify:

- `https://your-domain.com/health` returns `OK`.
- Tab icon loads at `/favicon.ico`; logo loads at `/logo.png`; PWA icons load at
  `/icon-192.png`, `/icon-512.png`, `/manifest.json`, and `/sw.js`.
- Admin login works with your `ADMIN_EMAIL` / `ADMIN_PASSWORD` (or the default
  if you left seeding defaults on). On a fresh site, change the admin password
  after logging in and delete demo accounts if you don't want them.
- Sign up/login flows work; check Google/SMTP/SMS/IP checks and NOWPayments as
  configured.
- Configure provider callbacks after the domain is live:
  - NOWPayments IPN URL: `https://your-domain.com/api/payments/nowpayments-webhook`
  - Google Authorized JavaScript origin: `https://your-domain.com`

### Test real-time messages and notification sound

The notification sound is served from `/sounds/message-notification.wav` and is
triggered over Socket.IO when a message or chat invite arrives. It needs HTTPS
and the WebSocket proxy above.

1. Open `https://your-domain.com` in two browser windows/devices:
   - Window A: log in as a male user.
   - Window B: log in as the female user (or admin on `/admin/invites`).
2. In Window A, **click/tap once anywhere on the page** after loading. Browsers
   block audio until the user interacts with the page; the app unlocks audio on
   the first click/touch/keypress.
3. From Window B, send a chat message or admin invite to the male in Window A.
4. Window A should show the message and play the chime. If you're testing on a
   phone, make sure the phone is not on silent, media volume is up, and the
   browser tab is open.
5. If there is no sound:
   - Check `pm2 logs findyourmatch` and the browser DevTools Console for socket errors.
   - Confirm the Nginx `Upgrade` / `Connection` headers and `map` are present.
   - Confirm `https://your-domain.com/sounds/message-notification.wav` loads.
   - Confirm `APP_BASE_URL` matches the exact live HTTPS domain.

## 9. Updating the site later

```bash
cd /home/your-account/domains/your-domain.com/app
git pull
npm ci --omit=dev
pm2 restart findyourmatch
```

Back up `DATA_DIR` (`data/`) and `uploads/` regularly, for example:

```bash
tar -czf ~/fym-backup-$(date +%F).tar.gz \
  /home/your-account/domains/your-domain.com/data \
  /home/your-account/domains/your-domain.com/app/uploads
```
