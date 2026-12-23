# pulsecheck-backend

Backend for PulseCheck, a website uptime monitor.

**Status:** repository set up, application code not added yet.

## Planned scope

- **API:** Node.js + TypeScript, manages monitors and serves results
- **Worker:** checks each monitored URL every minute, using jobs from Redis
- **Database:** Postgres, with migrations kept in this repo
- Docker Compose file for running the full stack locally
- CI: secret scan, lint, tests, SAST, dependency scan, image scan, SBOM, signed image pushed to GHCR

The API and worker share data models, so they live in one repo but run as separate deployments that scale independently.

## Security note

The worker opens URLs supplied by users, which creates a server-side request forgery (SSRF) risk. Private address ranges and cloud metadata endpoints must be blocked, with tests covering this.

## Not in this repo

Kubernetes manifests, Helm charts and infrastructure code.

## Related repositories

| Repository | Responsibility |
|---|---|
| [pulsecheck-frontend](https://github.com/abhishekpathakk/pulsecheck-frontend) | React dashboard |
| [pulsecheck-backend](https://github.com/abhishekpathakk/pulsecheck-backend) | API, worker, database migrations |
| [pulsecheck-argocd](https://github.com/abhishekpathakk/pulsecheck-argocd) | Helm charts and desired cluster state |
| [pulsecheck-terraform](https://github.com/abhishekpathakk/pulsecheck-terraform) | AWS infrastructure and server setup |
