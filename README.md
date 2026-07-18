# Ngo Server

Fastify and TypeScript backend for Ngo chat, realtime messaging, and voice calls.

## Run with Docker

```sh
cp .env.example .env
docker compose up --build
```

The API is available at `http://localhost:3000`.

## Develop locally

```sh
npm install
npm run db:migrate:dev
npm run dev
```

## Test

```sh
npm run typecheck
npm test
```
