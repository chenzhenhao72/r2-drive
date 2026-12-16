# R2 Drive

[中文](README.md) · [MIT license](LICENSE) · [Security](SECURITY.md) · [♡ Sponsor](docs/SPONSOR.md)

A self-hosted photo and video drive for families and small teams. Browsers upload directly to a private Cloudflare R2 bucket. Fastify handles authentication, metadata, permissions and short-lived signatures. The Vue 3 interface is in Chinese.

![Desktop view with synthetic artwork](docs/images/desktop.png)

[Mobile preview](docs/images/mobile.png) · [API](docs/API_CONTRACT.md) · [Permissions](docs/PERMISSIONS.md)

- Browse, search and organize media. Multipart uploads default to a 20 GiB per-file limit.
- Delegate access by role, user or folder. Create expiring links and revoke them later. Already signed URLs can remain valid for up to ten minutes.
- Enable private chat to share references to existing files. Optional device transfers require both devices online; clearing browser storage can lose unsent media.

**Retention:** Emptying trash or reaching the 30-day limit archives records rather than deleting objects. Originals and thumbnails remain billable in R2 and can be restored by an administrator.

## Try locally without cloud credentials

Install Node.js 24, npm, Docker, Bash and OpenSSL. From the repository root:

```bash
npm ci
npm run build
bash scripts/demo.sh
```

Open http://127.0.0.1:4179 after the ready message. Sign in as `demo` with `Demo-Fixture-2026!`. This loopback-only demo uses a disposable PostgreSQL 18 container and in-memory objects. Use sample data only. Stop with Ctrl+C. Never expose the fixture server to the internet.

## Use a real bucket

1. Create a private R2 bucket with bucket-scoped credentials. Allow the exact web origin in CORS, allow GET, HEAD and PUT, allow Content-Type and expose ETag.
2. Provide a dedicated PostgreSQL 18 database. For Node development export DATABASE_URL, HOST=127.0.0.1, PUBLIC_ORIGIN=http://localhost:5173 and the R2 and initial password variables in [.env.example](.env.example). The example is not loaded automatically. Use distinct strong passwords for admin and demo.
3. Run `npm run dev`. Vite proxies API requests to port 3000. Initial accounts are seeded once.
4. For production replace the example host, DNS zone and IP in the deployment templates. Configure HTTPS, protected environment files and backups. See the [deployment and rollback guide in Chinese](docs/DEPLOYMENT.md).

For tests, set TEST_DATABASE_URL to a separate local database named self_storage_test. Run `npm test` and, after building, `npm run test:e2e` with Chrome or Playwright Chromium installed. The [Chinese README](README.md) lists the two additional chat modes.

## [Sponsor](docs/SPONSOR.md)

If R2 Drive helps you, you can buy the maintainer a coffee via WeChat Pay or Alipay. Sponsorship is entirely optional and unlocks no extra features.
