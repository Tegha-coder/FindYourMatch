---
title: FindYourMatch
emoji: 💘
colorFrom: pink
colorTo: red
sdk: gradio
app_file: app.py
pinned: false
short_description: A warmer way to meet someone real.
---

# FindYourMatch

A Node.js + Socket.IO dating site with real-time chat, message notification
sounds, admin-managed recurring chat invites, referral links, phone/email
verification and male anti-fraud checks.

This repository runs as a **Hugging Face Gradio/ZeroGPU Space** using the
Python launcher `app.py` (which starts the Node app on port `7860`). A
`Dockerfile` is also included for Docker-capable hosts. See
`HUGGINGFACE_DEPLOY.md` for full deployment instructions.

## Local run

```bash
npm install
npm start
```

Open <http://localhost:8080>.

Default development accounts:

- Admin: `admin@site.com` / `admin123`
- Female: `sarah@site.com` / `password123`
- Male: `john@site.com` / `password123`

## Environment variables

Copy `.env.example` to `.env` for local use, or add secrets/variables in your
Hugging Face Space settings for deployment.

Key deployment settings used by the Docker image:

- `PORT=7860`
- `DATA_DIR=/data`
- `UPLOADS_DIR=/data/uploads`
- `APP_BASE_URL=https://your-space-url.hf.space`
- `SESSION_SECRET`, `ADMIN_EMAIL`, `ADMIN_PASSWORD`
- `SEED_DEMO_DATA=0` for a clean public site
- `IP_CHECK_API_KEY` for male signup anti-fraud checks
- `SMTP_*`, `TWILIO_*`, `GOOGLE_CLIENT_ID`, `NOWPAYMENTS_*` as needed
