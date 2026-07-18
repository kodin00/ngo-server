# Backend operations

The native macOS app runs outside Docker. Docker Compose runs the API, outbox
worker, one-shot database migration, PostgreSQL, Redis, LiveKit, and Caddy.

## Local development

```sh
cp .env.example .env
docker compose up --build
```

The migration must complete successfully before the API and worker start. The
default local endpoints are:

- API: `http://localhost:3000`
- API through Caddy: `http://localhost:8080`
- LiveKit signaling: `ws://localhost:7880`
- PostgreSQL: `localhost:5432`
- Redis: `localhost:6379`

Local LiveKit advertises `LIVEKIT_NODE_IP=127.0.0.1` so the native app can
reach Docker Desktop's published WebRTC ports. When testing a client on another
device, set it to the Mac's LAN-reachable address before recreating LiveKit.

Useful checks:

```sh
docker compose ps
curl --fail http://localhost:3000/health/ready
docker compose logs -f api worker livekit
```

Redis persistence is intentionally disabled because Redis holds only ephemeral
presence, typing, rate-limit, and fan-out state. PostgreSQL is authoritative and
uses the `postgres_data` volume.

## Linux VM production

Production requires a host with a direct public IPv4 address (a VPS — not a home
connection behind CGNAT, which cannot accept the inbound media traffic). Create
two DNS A records pointing at it: `API_DOMAIN` and `LIVEKIT_DOMAIN`. On
Cloudflare, keep both records grey-cloud (DNS only) — the orange-cloud proxy
cannot carry WebRTC media or LiveKit's WSS the way this stack needs. Caddy
terminates TLS on port 443 and reverse-proxies by hostname:

- `API_DOMAIN` to the Fastify API
- `LIVEKIT_DOMAIN` to LiveKit signaling

Caddy obtains certificates automatically via ACME TLS-ALPN-01 on port 443, so no
port 80 is required. Voice audio uses a single UDP port (7882) via LiveKit's UDP
mux, with `7881/tcp` as an ICE/TCP fallback for clients on networks that block
UDP. There is no self-hosted TURN server; the TCP fallback covers most
restrictive networks. For full coverage behind symmetric NATs, add a managed
relay such as Cloudflare Realtime TURN.

Create a production-only environment file and replace every example credential:

```sh
cp .env.example .env.production
openssl rand -hex 32
openssl rand -hex 32
docker compose --env-file .env.production \
  -f docker-compose.yml -f docker-compose.prod.yml config --quiet
docker compose --env-file .env.production \
  -f docker-compose.yml -f docker-compose.prod.yml up -d --build
```

Use one generated value for `JWT_SECRET` and a different value for
`LIVEKIT_API_SECRET`. Use an alphanumeric LiveKit API key. Restrict the
environment file to the deployment account (`chmod 600 .env.production`) and do
not commit it. Docker Compose interpolation makes these values visible to users
who can inspect containers; protect Docker daemon access accordingly.

Open just these two inbound ports in both the cloud firewall and host firewall:

| Port | Protocol | Purpose |
| --- | --- | --- |
| 443 | TCP | API HTTPS + LiveKit WSS signaling (both via Caddy) |
| 7882 | UDP | LiveKit WebRTC media (UDP mux) |
| 7881 | TCP | LiveKit ICE/TCP fallback (UDP-blocked networks) |

PostgreSQL, Redis, the API's port 3000, and LiveKit signaling port 7880 are not
published in the production override. Do not put the LiveKit media ports behind
an HTTP CDN or HTTP reverse proxy.

On Linux, increase the UDP socket receive/send ceilings before load testing:

```sh
sudo install -m 0644 infra/sysctl/99-livekit.conf /etc/sysctl.d/99-livekit.conf
sudo sysctl --system
```

All voice media multiplexes over the single UDP port 7882. To scale past the
initial ~100-user target, switch LiveKit back to an `rtc.port_range_*` range and
open the matching UDP range in the firewall and Compose port mapping together.

## Operations and recovery

- Back up PostgreSQL regularly with `pg_dump` and test restores. The Caddy data
  volume should also be retained so certificate account state survives restarts.
- Watch `docker compose ps`, API health, PostgreSQL disk space, Redis memory, and
  LiveKit logs. The Compose health checks gate startup but are not monitoring.
- LiveKit webhook delivery targets `/v1/livekit/webhook` on the internal API and
  is signed with `LIVEKIT_API_KEY`. The backend must verify signatures and make
  event processing idempotent.
- Upgrade by changing explicit image tags, reviewing release notes, rendering
  Compose with `config --quiet`, taking a database backup, then recreating the
  affected service. Avoid floating `latest` tags.
- Roll back application containers by restoring the previous image/build. Only
  roll back the database after confirming the migration is not forward-compatible.

Docker's bridge networking is used rather than host networking so this stack can
coexist with PostgreSQL and the application services. `rtc.use_external_ip` lets
LiveKit discover and advertise the VM's public address; the VM therefore must
have direct public port mappings rather than being hidden behind another NAT.
