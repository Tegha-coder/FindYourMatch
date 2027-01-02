# Deploying FindYourMatch on Hugging Face Spaces

FindYourMatch is ready for a **Hugging Face Docker Space**. The repository includes
`README.md` (Space metadata), `Dockerfile` (Node 20, port `7860`), and
`.dockerignore`.

## Important limits to know first

- **Free Spaces have ephemeral storage.** Accounts, messages, invites and uploads
  live in `/data`. Without Persistent Storage they are lost whenever the Space
  restarts or rebuilds. For a real site, enable **Persistent Storage** in the
  Space settings (Hugging Face offers paid storage tiers), or use a VPS.
- **Free Spaces may sleep when idle** and cold-start on the next visit. Real-time
  chat/sounds work while the Space is running; sleeping pauses notifications until
  someone visits the Space. Keep that in mind for production chat traffic.
- **Port must be `7860`.** The `Dockerfile` sets `PORT=7860` and the Space README
  declares `app_port: 7860`. Do not add a different `PORT` variable.
- **HTTPS is provided automatically** at `https://<username>-<space-name>.hf.space`.
- **Secrets belong in Space settings**, never in the repository.

## 1. Create the Space

1. Sign in at <https://huggingface.co>.
2. Go to **Spaces → Create new Space**.
3. Choose:
   - **Owner:** your account
   - **Space name:** e.g. `findyourmatch`
   - **License:** your choice
   - **SDK:** **Docker**
   - **Docker template:** blank
   - **Hardware:** CPU Basic is enough to start (choose a paid upgrade and add
     Persistent Storage if you need accounts to survive restarts)
   - **Visibility:** Public (or Private until ready)
4. Create the Space.

## 2. Upload the project files

You can push the code with Git. The Space repository starts with a small README;
overwrite it with this project's files.

### Option A — push from this project (easiest)

In a terminal in this project folder:

```bash
git remote add hf https://huggingface.co/spaces/YOUR_USERNAME/YOUR_SPACE_NAME
git push hf main --force
```

Hugging Face will prompt for your username and an access token with **write**
access. Create one at <https://huggingface.co/settings/tokens> if needed.

> If you later update the code, commit to this project and run
> `git push hf main --force` again (or use `git push hf main` after merging).

### Option B — upload through the web UI

In the Space, open **Files → Add file → Upload files** and upload:

- `app.js`
- `package.json`
- `package-lock.json`
- `Dockerfile`
- `README.md`
- `.dockerignore`
- the `public/` folder and its contents (favicon, icons, logo, manifest, sw, sounds)

**Do not upload** `node_modules/`, `.env`, `data/`, `uploads/`, or `screenshots/`.

The Space will automatically start building once it sees the `Dockerfile` and
`README.md` metadata. Watch the **Logs** tab; the first build takes a few minutes.

## 3. Add Space variables and secrets

In your Space go to **Settings → Variables and secrets → New secret / New variable**.

### Required secrets / variables

Add these as **Secrets** (hidden values):

| Name | Value |
|---|---|
| `SESSION_SECRET` | Output of `openssl rand -hex 32` |
| `ADMIN_EMAIL` | your admin email |
| `ADMIN_PASSWORD` | a strong admin password |
| `APP_BASE_URL` | your exact Space URL, e.g. `https://YOUR_USERNAME-YOUR_SPACE_NAME.hf.space` |
| `IP_CHECK_API_KEY` | your proxycheck.io / IP check key |

Add these as **Variables** (or secrets):

| Name | Value |
|---|---|
| `SEED_DEMO_DATA` | `0` for a real site, `1` to enable demo accounts |
| `ADMIN_NAME` | `Administrator` |
| `SUPPORT_EMAIL` | your support email |

Do **not** set `PORT`, `DATA_DIR`, or `UPLOADS_DIR`; the Dockerfile already sets
`PORT=7860`, `DATA_DIR=/data`, `UPLOADS_DIR=/data/uploads`.

Find the exact Space URL by opening the Space in a browser or using **Embed this
Space** → direct URL. It looks like `https://username-spacename.hf.space` (the
username and space name are joined with a hyphen; underscores in a space name
become hyphens).

### Recommended production features

Add these secrets too if you want real email/SMS/Google/payments instead of
on-screen dev codes:

| Name | Purpose |
|---|---|
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM` | Real email verification/reset |
| `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM_NUMBER` | Real SMS phone verification |
| `GOOGLE_CLIENT_ID` | Google sign-in |
| `NOWPAYMENTS_API_KEY`, `NOWPAYMENTS_IPN_SECRET` | Crypto payments |

After adding or changing Secrets, the Space restarts/rebuilds automatically.
Wait for the **Running** status.

`SEED_DEMO_DATA=0`: log in with your `ADMIN_EMAIL` / `ADMIN_PASSWORD`.
`SEED_DEMO_DATA=1`: the sample accounts are also created
(`admin@site.com` / `admin123`, demo users with `password123`) — only use this
for testing, not a public production site.

## 4. Enable Persistent Storage (strongly recommended)

1. Open your Space → **Settings → Storage** (or Hardware/Storage).
2. Add **Persistent Storage** mounted at **`/data`**.
3. Restart/rebuild the Space.

Because the Dockerfile sets:

```env
DATA_DIR=/data
UPLOADS_DIR=/data/uploads
```

all JSON account/message data and uploaded photos will persist under `/data`.
If you skip persistent storage, everything resets on every rebuild/restart.

## 5. Verify the live Space

Open `https://YOUR_SPACE_URL` and check:

- `/health` returns `OK`
- `/favicon.ico`, `/logo.png`, `/icon-192.png`, `/icon-512.png`, `/manifest.json`, `/sw.js` load
- `/sounds/message-notification.wav` loads
- Admin login works with `ADMIN_EMAIL` / `ADMIN_PASSWORD`
- Signup/login and any configured providers work

### Test messages and notification sound

1. Open the Space URL in two browser windows/devices:
   - Male logged in on one
   - Female or admin on the other
2. **Click/tap once on the male's page after it loads.** Browsers require a user
   interaction before audio can play; the app unlocks sound on first click/touch/key.
3. Send a chat message or an admin chat invite to the male.
4. The male page should show the message and play the chime. On a phone, check
   media volume and silent mode.

If sound or chat does not work:

- Open the Space **Logs** tab and check for errors.
- Open browser DevTools → Console/Network; confirm Socket.IO connects (WebSocket
  or polling).
- Confirm `/sounds/message-notification.wav` returns 200.
- Confirm `APP_BASE_URL` matches the exact Space URL.
- Free Space may be asleep/cold-starting; reload and try again.

## 6. Updating later

Push changes to Git (GitHub) and then to the Space:

```bash
git push origin main
git push hf main --force
```

The Space rebuilds automatically. With Persistent Storage at `/data`, accounts
and uploads should survive rebuilds.

## 7. Custom domain (optional)

Hugging Face Space custom domains depend on your account/plan features. If you
attach one, set `APP_BASE_URL=https://your-domain.com` in Space secrets and
restart the Space so referral links, emails and social share image URLs use it.
