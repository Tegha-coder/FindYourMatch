# Deploying FindYourMatch on Hostinger

FindYourMatch is a long-running Node.js + Socket.IO app that stores data in JSON files under `data/` and uploads under `uploads/`. On Hostinger, use either:

- **Hostinger VPS (recommended)** — full Node.js, WebSockets, persistent disk and PM2.
- **Hostinger shared Node.js hosting** — only if your plan exposes Node.js in hPanel; choose Node 20+, set `app.js` as the startup file and keep `data/` + `uploads/` persistent across deployments.

## Environment variables

Create `.env` in the project root (never commit it) or add these in hPanel → Environment variables:

```env
NODE_ENV=production
PORT=8080
SESSION_SECRET=replace-with-a-long-random-string
APP_BASE_URL=https://your-domain.com
SUPPORT_EMAIL=you@your-domain.com
DATA_DIR=/home/your-account/domains/your-domain.com/data

# First-run admin (only used when data/users.json does not exist yet)
ADMIN_EMAIL=you@your-domain.com
ADMIN_PASSWORD=replace-with-a-strong-password
ADMIN_NAME=Administrator
SEED_DEMO_DATA=0

# Optional but needed for full production features
SMTP_HOST=smtp-relay.brevo.com
SMTP_PORT=587
SMTP_USER=your-smtp-login@smtp-brevo.com
SMTP_PASS=your-smtp-key
SMTP_FROM=you@your-domain.com
GOOGLE_CLIENT_ID=your-google-client-id.apps.googleusercontent.com
IP_CHECK_API_KEY=your-proxycheck-or-ipinfo-key
IP_CHECK_PROVIDER=proxycheck
TWILIO_ACCOUNT_SID=your-twilio-account-sid
TWILIO_AUTH_TOKEN=your-twilio-auth-token
TWILIO_FROM_NUMBER=+15551234567
NOWPAYMENTS_API_KEY=your-nowpayments-api-key
NOWPAYMENTS_IPN_SECRET=your-nowpayments-ipn-secret
```

Notes:

- `APP_BASE_URL` must be your final HTTPS domain so referral links, emails, Google callbacks and the share/logo image use the right URL.
- Demo profiles and the default admin (`admin@site.com` / `admin123`) seed by default on a fresh install. For a real production site set `SEED_DEMO_DATA=0`, `ADMIN_EMAIL`, and a strong `ADMIN_PASSWORD` in the environment.
- Set `ADMIN_EMAIL`/`ADMIN_PASSWORD` before the first start on a fresh server; they apply when `data/users.json` does not exist yet. Change the admin password after logging in if the default was used.
- `DATA_DIR` is optional, but on a VPS pointing it outside the Git checkout keeps accounts safe during updates. Keep `uploads/` backed up too.
- Configure these provider callbacks after the domain is live:
  - NOWPayments IPN URL: `https://your-domain.com/api/payments/nowpayments-webhook`
  - Google Authorized JavaScript origin: `https://your-domain.com`

## Option A — Hostinger VPS (recommended)

1. In hPanel create a VPS (Ubuntu 22.04/24.04), point your domain's DNS to the VPS IP, and connect over SSH.
2. Install Node.js 20 LTS (or newer), Git, Nginx and Certbot.
3. Clone the repository and install production dependencies:

   ```bash
   cd /home/your-account/domains/your-domain.com
   git clone https://github.com/Tegha-coder/FindYourMatch.git app
   cd app
   npm ci --omit=dev
   cp .env.example .env
   nano .env   # fill in the values above
   ```

4. Make sure persistent folders exist and are writable:

   ```bash
   mkdir -p data uploads
   # If DATA_DIR points elsewhere, create that folder too and chown it to your user.
   ```

5. Start with PM2. Keep **one instance** because sessions, sockets and JSON data live in memory:

   ```bash
   sudo npm install -g pm2
   pm2 start ecosystem.config.cjs
   pm2 save
   pm2 startup
   ```

6. Put Nginx in front of the app on `127.0.0.1:8080`:

   ```nginx
   server {
       listen 80;
       server_name your-domain.com www.your-domain.com;

       client_max_body_size 25m;

       location / {
           proxy_pass http://127.0.0.1:8080;
           proxy_http_version 1.1;
           proxy_set_header Upgrade $http_upgrade;
           proxy_set_header Connection "upgrade";
           proxy_set_header Host $host;
           proxy_set_header X-Real-IP $remote_addr;
           proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
           proxy_set_header X-Forwarded-Proto $scheme;
           proxy_read_timeout 300s;
       }
   }
   ```

7. Enable HTTPS:

   ```bash
   sudo ln -s /etc/nginx/sites-available/findyourmatch /etc/nginx/sites-enabled/findyourmatch
   sudo nginx -t && sudo systemctl reload nginx
   sudo certbot --nginx -d your-domain.com -d www.your-domain.com
   ```

8. Open ports `80` and `443` in the Hostinger firewall. Do not expose port `8080` publicly.

## Option B — Hostinger shared Node.js hosting

Use this only if your Hostinger plan includes **Node.js** in hPanel:

1. Upload or Git-deploy the repository so `app.js` and `package.json` are in the application root.
2. Set the Node.js version to **20 or newer**, the startup file to `app.js`, and install dependencies (`npm install --omit=dev`).
3. Add all environment variables in hPanel, with `APP_BASE_URL=https://your-domain.com`, `NODE_ENV=production`, `SEED_DEMO_DATA=0`, `ADMIN_EMAIL` and `ADMIN_PASSWORD`.
4. Keep `data/` and `uploads/` writable and persistent. Redeploying code must not delete them; take backups before updates.
5. Start/restart the app and check `https://your-domain.com/health` returns `OK`.

If your shared plan does not support Node.js or WebSockets reliably, use a VPS instead.

## Post-deploy checks

- `https://your-domain.com/health` returns `OK`.
- Browser tab icon loads at `/favicon.ico`, header/social logo loads at `/logo.png`, PWA icons load at `/icon-192.png`, `/icon-512.png`, `/manifest.json`, and `/sw.js`.
- Admin login works with `ADMIN_EMAIL` / `ADMIN_PASSWORD`; change the password and delete demo accounts if any exist.
- Register a test female account and a test male account; check Google/SMTP/SMS/IP checks and NOWPayments as configured.
- On VPS check logs with `pm2 logs findyourmatch`.

## Updating later (VPS)

```bash
cd /home/your-account/domains/your-domain.com/app
git pull
npm ci --omit=dev
pm2 restart findyourmatch
```

Back up `data/` and `uploads/` regularly.
