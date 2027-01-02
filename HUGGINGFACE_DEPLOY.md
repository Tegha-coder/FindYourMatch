# Deploying FindYourMatch on Hugging Face Spaces

FindYourMatch is deployed on Hugging Face Spaces using the **Gradio SDK with
ZeroGPU** and a small Python launcher, `app.py`.

## Why Gradio/ZeroGPU instead of Docker?

Hugging Face currently requires a **PRO subscription** to create Docker or
Gradio Spaces on free `cpu-basic` hardware. Free accounts can still run Gradio
Spaces using ZeroGPU hardware.

`app.py` bridges this by:

1. Downloading Node.js 20 into `/tmp` if needed (Gradio Spaces also ship Node).
2. Installing npm production dependencies in the app directory.
3. Choosing a writable data directory (`/data` when available, otherwise
   `./data`).
4. Starting `node app.js` on port `7860`.
5. Providing a dummy `@spaces.GPU` function required by the ZeroGPU startup
   validator.
6. Sending the ZeroGPU startup report.

The `Dockerfile` is also included for hosts that support Docker (or a Hugging
Face PRO Space on `cpu-basic`).

## Important limitations

- **Storage persistence:** this Space mounts a private Hub bucket
  (`tegha/findyourmatch-data`) at `/data`, so accounts, messages, invites and
  uploads survive restarts/rebuilds. Without a mounted bucket, `/data` is
  ephemeral on free Spaces and resets on restart/rebuild.
- **Free Spaces may sleep after inactivity**, so real-time chat/sound only runs
  while the Space is awake. The first visit wakes it up.
- **HTTPS is automatic** at `https://<username>-<space-name>.hf.space`.
- **Secrets belong in Space settings**, never in the repo.
- **Binary files via Git:** Hugging Face rejects regular `git push` containing
  binary files (PNG/ICO/WAV) and expects Xet/Hub upload. Use the Hub API or web
  upload instead of a raw Git push.

## Existing Space

The Space is live at:

- Space: https://huggingface.co/spaces/tegha/FindYourMatch
- App: https://tegha-findyourmatch.hf.space

Required Space settings:

### Secrets
- `SESSION_SECRET` — long random string
- `ADMIN_PASSWORD` — strong admin password
- Configured production secrets:
  - `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM`, `SMTP_FROM_NAME`
  - `GOOGLE_CLIENT_ID`
  - `NOWPAYMENTS_API_KEY`, `NOWPAYMENTS_IPN_SECRET`
- Optional:
  - `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM_NUMBER`
  - `IP_CHECK_API_KEY` (optional; ProxyCheck works keyless on its free tier)

### Variables
- `ADMIN_EMAIL` — admin login email
- `APP_BASE_URL` — `https://tegha-findyourmatch.hf.space`
- `IP_CHECK_PROVIDER` — `proxycheck`
- `SEED_DEMO_DATA` — `1` for demo accounts, `0` for a clean public site

### Persistent storage
- Private Hub bucket `tegha/findyourmatch-data` mounted at `/data`.

Do not set `PORT`; `app.py` forces port `7860`.

## Updating the Space

Because Hugging Face rejects binary files in normal Git pushes, upload through
the Hub API. Example Python script:

```python
from huggingface_hub import HfApi

api = HfApi(token="YOUR_HF_TOKEN")
api.upload_folder(
    repo_id="tegha/FindYourMatch",
    repo_type="space",
    folder_path="deploy-folder",
    commit_message="Update FindYourMatch",
)
```

`deploy-folder` should contain only runtime/deployment files:

- `app.py`
- `app.js`
- `package.json`, `package-lock.json`
- `requirements.txt`
- `README.md` (with `sdk: gradio`, `app_file: app.py`)
- `public/` (icons, logo, manifest, service worker, notification sound)
- optionally `.env.example`, `Dockerfile`, `.dockerignore`

Do not upload `.env`, `node_modules`, `data/`, `uploads/`, screenshots or
private files.

## Testing the live Space

1. Check `https://tegha-findyourmatch.hf.space/health` returns `OK`.
2. Open the Space in two browser windows/devices.
3. Log in as a male on one and a female/admin on the other.
4. Click/tap once on the male's page to unlock browser audio.
5. Send a message or admin chat invite to the male.
6. The male page should show the message and play `/sounds/message-notification.wav`.
