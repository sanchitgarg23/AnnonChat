# Deploying AnonChat

AnonChat has two halves that deploy differently:

| Part | Where | Why |
|---|---|---|
| `anonchat_client` (Next.js) | **Vercel** | Static/SSR frontend, a perfect fit |
| `server` + `server/gender-service` + Redis | **Any Docker host** (Render, Railway, Fly.io, a VPS) | The chat server holds long-lived WebSocket connections and the gender service loads ML models. Vercel's serverless functions cannot do either |

## 1. Run everything locally with Docker

```bash
cp .env.example .env        # then fill in the two secrets (openssl rand -hex 32)
docker compose up --build
```

Open http://localhost:3000. Redis and the gender service are internal to the compose network and are not published on host ports.

## 2. Deploy the backend (Docker)

Deploy `server/` and `server/gender-service/` as two Docker services, plus a Redis instance. Each has its own `Dockerfile`.

Environment for the **server**:

| Variable | Value |
|---|---|
| `NODE_ENV` | `production` (the server refuses to start without a secret) |
| `VERIFICATION_TOKEN_SECRET` | `openssl rand -hex 32` |
| `ADMIN_KEY` | `openssl rand -hex 24` (protects `/api/admin/metrics`) |
| `REDIS_URL` | your Redis connection string |
| `GENDER_SERVICE_URL` | internal URL of the gender service, port 8000 |
| `CLIENT_ORIGINS` | your Vercel URL(s), comma separated, e.g. `https://anonchat.vercel.app` |

Note your backend's public HTTPS URL for the next step. WebSockets must be allowed (they are on Render, Railway and Fly).

## 3. Deploy the frontend on Vercel

1. Import the GitHub repo in Vercel.
2. Set **Root Directory** to `anonchat_client`.
3. Add the environment variable `NEXT_PUBLIC_SOCKET_URL` = your backend's public HTTPS URL (no trailing slash).
4. Deploy.

Then add the Vercel URL to the backend's `CLIENT_ORIGINS` and redeploy the backend.

Camera access needs HTTPS, which Vercel provides.

## Checklist

- [ ] `VERIFICATION_TOKEN_SECRET` and `ADMIN_KEY` set on the backend
- [ ] `CLIENT_ORIGINS` contains the exact Vercel URL
- [ ] `NEXT_PUBLIC_SOCKET_URL` points at the backend over HTTPS
- [ ] `ALLOW_SAME_DEVICE` is unset (or `false`) on the backend
