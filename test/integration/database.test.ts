import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import * as schema from "../../src/db/schema.js";
import { reconcileLifecycle, VOICE_RESERVATION_GRACE_MS } from "../../src/services/lifecycle.js";

const enabled = process.env.RUN_INTEGRATION === "1";
const suite = enabled ? describe : describe.skip;

suite("PostgreSQL migration invariants", () => {
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  const db = drizzle(pool, { schema });
  beforeAll(async () => { await pool.query("select 1"); });
  afterAll(async () => { await pool.end(); });

  it("enforces case-insensitive usernames", async () => {
    const email = `${crypto.randomUUID()}@example.test`;
    const username = `User_${crypto.randomUUID().slice(0, 8)}`;
    const first = await pool.query("insert into users(email,username) values ($1,$2) returning id", [email, username]);
    await expect(pool.query("insert into users(email,username) values ($1,$2)", [`other-${email}`, username.toLowerCase()])).rejects.toMatchObject({ code: "23505" });
    await pool.query("delete from users where id=$1", [first.rows[0].id]);
  });

  it("enforces one active voice room per user", async () => {
    const user = await pool.query("insert into users(email,username) values ($1,$2) returning id", [`${crypto.randomUUID()}@example.test`, `u_${crypto.randomUUID().replaceAll("-", "").slice(0, 8)}`]);
    const userId = user.rows[0].id;
    await pool.query("insert into voice_sessions(user_id,target_kind,target_id,room_name) values ($1,'channel',$2,'room-a')", [userId, crypto.randomUUID()]);
    await expect(pool.query("insert into voice_sessions(user_id,target_kind,target_id,room_name) values ($1,'channel',$2,'room-b')", [userId, crypto.randomUUID()])).rejects.toMatchObject({ code: "23505" });
    await pool.query("delete from users where id=$1", [userId]);
  });

  it("marks elapsed calls missed and enqueues their realtime event", async () => {
    const caller = await pool.query("insert into users(email,username) values ($1,$2) returning id", [`${crypto.randomUUID()}@example.test`, `u_${crypto.randomUUID().replaceAll("-", "").slice(0, 8)}`]);
    const callee = await pool.query("insert into users(email,username) values ($1,$2) returning id", [`${crypto.randomUUID()}@example.test`, `u_${crypto.randomUUID().replaceAll("-", "").slice(0, 8)}`]);
    const call = await pool.query("insert into private_calls(caller_id,callee_id,room_name,rings_until) values ($1,$2,$3,$4) returning id", [caller.rows[0].id, callee.rows[0].id, `call_${crypto.randomUUID()}`, new Date(Date.now() - 1_000)]);
    const result = await reconcileLifecycle(db);
    expect(result.missedCalls).toBeGreaterThanOrEqual(1);
    const state = await pool.query("select status from private_calls where id=$1", [call.rows[0].id]);
    const event = await pool.query("select type from outbox_events where payload->'call'->>'id'=$1", [call.rows[0].id]);
    expect(state.rows[0].status).toBe("missed");
    expect(event.rows[0].type).toBe("call.missed");
    await pool.query("delete from users where id = any($1::uuid[])", [[caller.rows[0].id, callee.rows[0].id]]);
  });

  it("releases stale reservations without ending confirmed sessions", async () => {
    const first = await pool.query("insert into users(email,username) values ($1,$2) returning id", [`${crypto.randomUUID()}@example.test`, `u_${crypto.randomUUID().replaceAll("-", "").slice(0, 8)}`]);
    const second = await pool.query("insert into users(email,username) values ($1,$2) returning id", [`${crypto.randomUUID()}@example.test`, `u_${crypto.randomUUID().replaceAll("-", "").slice(0, 8)}`]);
    const old = new Date(Date.now() - VOICE_RESERVATION_GRACE_MS - 1_000);
    await pool.query("insert into voice_sessions(user_id,target_kind,target_id,room_name,joined_at) values ($1,'channel',$2,'stale-room',$3)", [first.rows[0].id, crypto.randomUUID(), old]);
    await pool.query("insert into voice_sessions(user_id,target_kind,target_id,room_name,joined_at,confirmed_at) values ($1,'channel',$2,'confirmed-room',$3,$3)", [second.rows[0].id, crypto.randomUUID(), old]);
    const result = await reconcileLifecycle(db);
    expect(result.releasedVoiceReservations).toBeGreaterThanOrEqual(1);
    const states = await pool.query("select user_id,active from voice_sessions where user_id = any($1::uuid[])", [[first.rows[0].id, second.rows[0].id]]);
    expect(states.rows.find((row) => row.user_id === first.rows[0].id).active).toBe(false);
    expect(states.rows.find((row) => row.user_id === second.rows[0].id).active).toBe(true);
    await pool.query("delete from users where id = any($1::uuid[])", [[first.rows[0].id, second.rows[0].id]]);
  });
});
