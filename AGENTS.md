# Repository Agent Notes

This repository is the standalone Borge Labs AI Dev Team product.

- Keep the core product independent of any private homelab or customer-specific infrastructure.
- Treat Pi as the default coding-engine adapter, not as the product's data model.
- Keep local Docker Compose the primary deployment path.
- Keep GitHub App, AI Team bridge, and approval-policy flows generic and provider-configurable.
- Loop Engineering Team is an added ticket/spec-driven mode. Keep it layered on GitHub Issues/Projects and normal AI Dev Team jobs; do not replace the existing chat/session workflow.
- Loop runs must bind to exactly one durable source ticket, must not auto-merge or auto-deploy, and must block high-risk work that lacks an approved spec.
- Do not add paid checkout, deploy automation, or hosted-service-only behavior unless explicitly requested.
- Preserve the public-ready posture: no private endpoints, no internal credentials, no customer data, and no environment-specific assumptions.
- When changing the web UI, follow `PRODUCT.md` and `DESIGN.md`.
