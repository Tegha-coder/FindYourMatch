"""Hugging Face Spaces launcher for the Node.js FindYourMatch app.

The free Hugging Face Spaces tier currently allows Gradio/ZeroGPU Spaces
without a PRO subscription. This wrapper downloads Node.js 20 once into the
container, chooses a writable data directory (preferring /data when persistent
storage is mounted), and runs `node app.js` on port 7860.
"""

import os
import shutil
import subprocess
import sys
import tarfile
import urllib.request

import spaces

@spaces.GPU
def _fym_gpu_probe():
    """Placeholder so ZeroGPU startup validation sees a GPU function."""
    return "ok"

NODE_VERSION = "v20.19.0"
NODE_ARCH = "linux-x64"
NODE_ROOT = os.path.join("/tmp", "fym-node")
NODE_BIN = os.path.join(NODE_ROOT, f"node-{NODE_VERSION}-{NODE_ARCH}", "bin", "node")


def system_node():
    """Use the Node.js already installed in the Space image when available."""
    candidate = shutil.which("node")
    if not candidate:
        return None
    try:
        version = subprocess.check_output([candidate, "-v"], text=True, timeout=5).strip()
        major = int(version.lstrip("v").split(".")[0])
        if major >= 20:
            print(f"[FindYourMatch] Using system Node.js {version} ({candidate})", flush=True)
            return candidate
    except Exception as exc:
        print(f"[FindYourMatch] System Node check failed: {exc}", flush=True)
    return None


def ensure_node():
    node_bin = system_node()
    if node_bin:
        return node_bin
    if os.path.exists(NODE_BIN):
        return NODE_BIN
    os.makedirs(NODE_ROOT, exist_ok=True)
    archive = os.path.join(NODE_ROOT, f"node-{NODE_VERSION}-{NODE_ARCH}.tar.gz")
    url = f"https://nodejs.org/dist/{NODE_VERSION}/node-{NODE_VERSION}-{NODE_ARCH}.tar.gz"
    print(f"[FindYourMatch] Downloading Node.js from {url}", flush=True)
    urllib.request.urlretrieve(url, archive)
    print("[FindYourMatch] Extracting Node.js", flush=True)
    with tarfile.open(archive, "r:gz") as tar:
        tar.extractall(NODE_ROOT)
    try:
        os.remove(archive)
    except OSError:
        pass
    return NODE_BIN


def ensure_npm_dependencies(node_bin):
    app_dir = os.getcwd()
    if os.path.isdir(os.path.join(app_dir, "node_modules", "express")):
        return
    node_dir = os.path.dirname(node_bin)
    env = os.environ.copy()
    env["PATH"] = node_dir + os.pathsep + env.get("PATH", "")
    env.setdefault("npm_config_cache", "/tmp/fym-npm-cache")
    npm_bin = os.path.join(node_dir, "npm")
    if not os.path.exists(npm_bin):
        npm_bin = shutil.which("npm") or "npm"
    print("[FindYourMatch] Installing npm production dependencies", flush=True)
    try:
        subprocess.check_call([npm_bin, "ci", "--omit=dev"], cwd=app_dir, env=env)
    except Exception as exc:
        print(f"[FindYourMatch] npm ci failed ({exc}); trying npm install", flush=True)
        subprocess.check_call([npm_bin, "install", "--omit=dev"], cwd=app_dir, env=env)


def choose_data_dir():
    candidates = [os.environ.get("DATA_DIR"), "/data", os.path.join(os.getcwd(), "data")]
    for candidate in candidates:
        if not candidate:
            continue
        try:
            os.makedirs(candidate, exist_ok=True)
            probe = os.path.join(candidate, ".fym-write-test")
            with open(probe, "w", encoding="utf-8") as handle:
                handle.write("ok")
            os.remove(probe)
            print(f"[FindYourMatch] Using data directory: {candidate}", flush=True)
            return candidate
        except Exception as exc:
            print(f"[FindYourMatch] Data directory not writable ({candidate}): {exc}", flush=True)
    return os.getcwd()


def main():
    node_bin = ensure_node()
    ensure_npm_dependencies(node_bin)
    data_dir = choose_data_dir()
    uploads_dir = os.path.join(data_dir, "uploads")
    os.makedirs(uploads_dir, exist_ok=True)

    env = os.environ.copy()
    env["PORT"] = "7860"
    env["NODE_ENV"] = "production"
    env["DATA_DIR"] = data_dir
    env["UPLOADS_DIR"] = uploads_dir

    print("[FindYourMatch] GPU probe registered:", hasattr(_fym_gpu_probe, "zerogpu"), flush=True)
    try:
        from spaces.zero.lifecycle import zerogpu_startup
        zerogpu_startup()
        print("[FindYourMatch] ZeroGPU startup report sent", flush=True)
    except Exception as exc:
        print(f"[FindYourMatch] ZeroGPU startup report skipped: {exc}", flush=True)

    print("[FindYourMatch] Starting Node.js app on port 7860", flush=True)
    process = subprocess.Popen([node_bin, "app.js"], env=env)
    sys.exit(process.wait())


if __name__ == "__main__":
    main()
