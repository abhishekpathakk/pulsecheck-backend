# pulsecheck-backend

Backend for PulseCheck, a website uptime monitor.

**Status:** first version runs locally. Containers and CI are not added yet.

## Run locally

Needs Node.js 24 and Docker.

```sh
npm ci
cp .env.example .env
docker compose up -d --wait   # Postgres and Redis
npm run migrate
npm run dev:api               # terminal 1, http://127.0.0.1:3000
npm run dev:worker            # terminal 2
```

| Check | Command |
|---|---|
| Types | `npm run typecheck` |
| Unit tests | `npm test` |
| Integration tests (need Docker services) | `npm run test:integration` |

## API

| Method and path | Purpose |
|---|---|
| `POST /api/checks` | Check a URL now, up to 20 a minute per client |
| `GET /api/monitors` | All monitors with their last 60 checks |
| `POST /api/monitors` | Add a monitor |
| `DELETE /api/monitors/:id` | Remove a monitor and its history |
| `GET /healthz` | The process is running |
| `GET /readyz` | Postgres and Redis are reachable |

There is no login in v1, so do not expose this API publicly without access control in front of it.

## Scope

- **API:** Node.js + TypeScript, manages monitors and serves results
- **Worker:** checks each monitored URL every minute, using jobs from Redis
- **Database:** Postgres, with migrations kept in this repo
- Docker Compose file for running the full stack locally
- Planned: CI with secret scan, lint, tests, SAST, dependency scan, image scan, SBOM, signed image pushed to GHCR

The API and worker share data models, so they live in one repo but run as separate deployments that scale independently.

## Security note

The worker opens URLs supplied by users, which creates a server-side request forgery (SSRF) risk. Private address ranges and cloud metadata endpoints are blocked after DNS resolution and on every redirect, and the connection uses the exact address that was tested. See `src/check/`.

## Not in this repo

Kubernetes manifests, Helm charts and infrastructure code.

## Related repositories

| Repository | Responsibility |
|---|---|
| [pulsecheck-frontend](https://github.com/abhishekpathakk/pulsecheck-frontend) | React dashboard |
| [pulsecheck-backend](https://github.com/abhishekpathakk/pulsecheck-backend) | API, worker, database migrations |
| [pulsecheck-argocd](https://github.com/abhishekpathakk/pulsecheck-argocd) | Helm charts and desired cluster state |
| [pulsecheck-terraform](https://github.com/abhishekpathakk/pulsecheck-terraform) | AWS infrastructure and server setup |
