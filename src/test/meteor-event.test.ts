// Pruebas del evento del meteorito: penalización por expiración, ocultar, recoger y validaciones.
// Usan SQLite en memoria con el esquema real de D1 y sus migraciones. Ninguna prueba toca producción.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { handleApi, maybeSpawnMeteorEvent } from "../api/handle";
import { METEOR_EVENT } from "../shared/balance";

const nodeRequire = createRequire(import.meta.url);
const { DatabaseSync } = nodeRequire("node:sqlite") as { DatabaseSync: new (path: string) => any };
const ROOT = process.cwd();
const USER = "33333333-3333-4333-8333-333333333333";
const EVENT = "44444444-4444-4444-8444-444444444444";

function makeEnv() {
  const raw = new DatabaseSync(":memory:");
  for (const file of [
    "db/schema.sql",
    "db/migrations/20261127_premios.sql",
    "db/migrations/20261128_attempt_limits.sql",
    "db/migrations/20261206_meteor_events.sql",
  ]) {
    const sql = readFileSync(resolve(ROOT, file), "utf8").split("\n").filter((l) => !/^\s*DELETE\b/i.test(l)).join("\n");
    raw.exec(sql);
  }
  const stmt = (sql: string, params: any[]) => ({
    first: async () => (raw.prepare(sql).get(...params) as any) ?? null,
    all: async () => ({ results: raw.prepare(sql).all(...params) as any[] }),
    run: async () => ({ meta: { changes: Number(raw.prepare(sql).run(...params).changes) } }),
  });
  const DB = {
    prepare: (sql: string) => ({
      ...stmt(sql, []),
      bind(...args: unknown[]) { return stmt(sql, args.map((a) => (a === undefined ? null : a)) as any[]); },
    }),
    batch: async (stmts: any[]) => {
      raw.exec("BEGIN");
      try {
        const out: any[] = [];
        for (const s of stmts) out.push(await s.run());
        raw.exec("COMMIT");
        return out;
      } catch (error) {
        raw.exec("ROLLBACK");
        throw error;
      }
    },
  };
  return { raw, env: { DB } as any };
}

const sha = (t: string) => createHash("sha256").update(t).digest("hex");

function planet(metal: number, crystal: number, deut: number) {
  return {
    name: "Ceres Prima [1:1:1]", coords: "1:1:1", res: { metal, crystal, deut },
    lvl: { mm: 5, mc: 5, ds: 2, sol: 5, sm: 5, sc: 5, tk: 5, fus: 0, en: 0, cm: 0 },
    fleet: {}, defense: {}, moon: false,
  };
}

describe("evento del meteorito", () => {
  let raw: any, env: any, token: string;

  beforeEach(() => {
    ({ raw, env } = makeEnv());
    const now = Math.floor(Date.now() / 1000);
    raw.prepare("INSERT INTO users (id,email,password_hash,role,created_at) VALUES (?,?,?,?,?)").run(USER, "p3@x.test", "x", "player", now);
    token = randomBytes(32).toString("hex");
    raw.prepare("INSERT INTO sessions (token_hash,user_id,expires_at,created_at) VALUES (?,?,?,?)").run(sha(token), USER, now + 3600, now);
    raw.prepare("INSERT INTO wallets (user_id,token,dark,updated_at) VALUES (?,?,0,?)").run(USER, 10, now);
    const save = { v: 2, planets: [planet(10000, 8000, 3000)], officers: {}, simSec: 0, vipUntil: 0 };
    raw.prepare("INSERT INTO saves (user_id,data,version,updated_at) VALUES (?,?,?,?)").run(USER, JSON.stringify(save), 1, now);
  });
  afterEach(() => { vi.restoreAllMocks(); });

  function addEvent(expiresInSeconds: number) {
    const now = Math.floor(Date.now() / 1000);
    raw.prepare("INSERT INTO meteor_events (id,user_id,created_at,expires_at,resolved_at,outcome) VALUES (?,?,?,?,NULL,NULL)")
      .run(EVENT, USER, now, now + expiresInSeconds);
  }
  async function api(method: string, path: string, body?: unknown, withSession = true) {
    const req = new Request("https://game.test" + path, {
      method,
      headers: { "content-type": "application/json", ...(withSession ? { cookie: `xn_session=${token}` } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const res: any = await handleApi(req, env);
    let json: any = null;
    try { json = JSON.parse(await res.text()); } catch { /* sin JSON */ }
    return { status: res.status, json };
  }
  const savedPlanet = () => JSON.parse((raw.prepare("SELECT data FROM saves WHERE user_id = ?").get(USER) as any).data).planets[0];
  const savedVersion = () => (raw.prepare("SELECT version FROM saves WHERE user_id = ?").get(USER) as any).version as number;
  const tokenBalance = () => (raw.prepare("SELECT token FROM wallets WHERE user_id = ?").get(USER) as any).token as number;
  const eventRow = () => raw.prepare("SELECT resolved_at, outcome FROM meteor_events WHERE id = ?").get(EVENT) as any;

  it("un evento vencido aplica la penalización y no da recompensa", async () => {
    addEvent(-60);
    const r = await api("POST", "/api/meteor/resolve", { eventId: EVENT, decision: "collect" });
    expect(r.status).toBe(409);
    expect(r.json.outcome).toBe("expired");
    expect(savedPlanet().res).toEqual({ metal: 9500, crystal: 7600, deut: 2850 });
    expect(eventRow().outcome).toBe("expired");
    expect(tokenBalance()).toBe(10);
  });

  it("ocultar no modifica recursos ni TOKEN", async () => {
    addEvent(600);
    const r = await api("POST", "/api/meteor/resolve", { eventId: EVENT, decision: "hide" });
    expect(r.status).toBe(200);
    expect(r.json.outcome).toBe("safe");
    expect(savedPlanet().res).toEqual({ metal: 10000, crystal: 8000, deut: 3000 });
    expect(tokenBalance()).toBe(10);
    expect(eventRow().outcome).toBe("safe");
  });

  it("recoger con éxito suma metal, cristal y TOKEN calculados por el servidor", async () => {
    addEvent(600);
    vi.spyOn(Math, "random").mockReturnValue(0.99);
    const before = savedPlanet().res;
    const version = savedVersion();
    const r = await api("POST", "/api/meteor/resolve", { eventId: EVENT, decision: "collect" });
    expect(r.status).toBe(200);
    expect(r.json.outcome).toBe("collected");
    const after = savedPlanet().res;
    expect(after.metal).toBeGreaterThan(before.metal);
    expect(after.crystal).toBeGreaterThan(before.crystal);
    expect(r.json.reward.token).toBe(METEOR_EVENT.TOKEN_REWARD);
    expect(tokenBalance()).toBeCloseTo(10 + METEOR_EVENT.TOKEN_REWARD, 6);
    expect(savedVersion()).toBe(version + 1);
  });

  it("recoger con riesgo perdido aplica la penalización", async () => {
    addEvent(600);
    vi.spyOn(Math, "random").mockReturnValue(0.01);
    const r = await api("POST", "/api/meteor/resolve", { eventId: EVENT, decision: "collect" });
    expect(r.json.outcome).toBe("collect_lost");
    expect(savedPlanet().res).toEqual({ metal: 9500, crystal: 7600, deut: 2850 });
    expect(tokenBalance()).toBe(10);
  });

  it("rechaza peticiones sin sesión", async () => {
    addEvent(600);
    const r = await api("POST", "/api/meteor/resolve", { eventId: EVENT, decision: "hide" }, false);
    expect(r.status).toBe(401);
    expect(eventRow().resolved_at).toBeNull();
  });

  it("rechaza un eventId inexistente o vacío", async () => {
    addEvent(600);
    const missing = await api("POST", "/api/meteor/resolve", { eventId: "no-existe", decision: "hide" });
    expect(missing.status).toBe(404);
    const empty = await api("POST", "/api/meteor/resolve", { eventId: "", decision: "hide" });
    expect(empty.status).toBe(400);
    const badDecision = await api("POST", "/api/meteor/resolve", { eventId: EVENT, decision: "otra" });
    expect(badDecision.status).toBe(400);
    expect(eventRow().resolved_at).toBeNull();
  });

  it("el evento no puede resolverse dos veces", async () => {
    addEvent(600);
    await api("POST", "/api/meteor/resolve", { eventId: EVENT, decision: "hide" });
    const again = await api("POST", "/api/meteor/resolve", { eventId: EVENT, decision: "collect" });
    expect(again.status).toBe(409);
  });

  it("el Cron crea un evento cuando la probabilidad lo permite y no crea otro mientras hay uno activo", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    await maybeSpawnMeteorEvent(env.DB, USER);
    const count = () => (raw.prepare("SELECT COUNT(*) AS n FROM meteor_events WHERE user_id = ?").get(USER) as any).n;
    expect(count()).toBe(1);
    await maybeSpawnMeteorEvent(env.DB, USER);
    expect(count()).toBe(1);
  });

  it("el Cron liquida un evento vencido aplicando la penalización", async () => {
    addEvent(-60);
    vi.spyOn(Math, "random").mockReturnValue(0.99);
    await maybeSpawnMeteorEvent(env.DB, USER);
    expect(eventRow().outcome).toBe("expired");
    expect(savedPlanet().res.metal).toBe(9500);
  });

  it("el estado devuelve el evento activo con el tiempo restante del servidor", async () => {
    addEvent(300);
    const r = await api("GET", "/api/meteor/status");
    expect(r.status).toBe(200);
    expect(r.json.active.id).toBe(EVENT);
    expect(r.json.active.remainingSeconds).toBeGreaterThan(290);
    expect(r.json.active.expired).toBe(false);
  });
});
