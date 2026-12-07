// Pruebas de integridad de materia oscura, colas y reembolsos del servidor.
// Usan SQLite en memoria (node:sqlite) con el esquema real de D1 (db/schema.sql y migraciones de tablas).
// Ninguna prueba toca la base de producción.
import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import {
  handleApi,
  processScheduledGameEvents,
  saveLevelBuildSeconds,
  saveBuildingCost,
  darkAuditItems,
  SAVE_SHIP_COSTS,
} from "../api/handle";

// node:sqlite se carga en tiempo de ejecución: Vite (entorno jsdom) no puede empaquetar módulos nativos.
const nodeRequire = createRequire(import.meta.url);
const { DatabaseSync } = nodeRequire("node:sqlite") as { DatabaseSync: new (path: string) => any };
const ROOT = process.cwd();
const LEVEL_KEYS = ["mm","mc","ds","sol","sm","sc","tk","rf","sy","lab","uni","fus","nan","ter","silo","lb","ph","jg","en","cm","bl","es","cp","ap","lz","io","pl","im","hd","hy","gv","pm","pc","hp","ri"];
const UNIT_KEYS = ["nc","ng","cz","ch","cr","bt","ac","bm","de","dr","rc","sp","co","sat","lm","ll","lg","gc","ci","cpl","cs","cg","mi"];

// Regresión: el servidor debe calcular costes y tiempos de edificios igual que el cliente (costOf / buildSeconds).
// Los valores esperados vienen de la fórmula del cliente, no de la función del servidor, para que la prueba
// detecte si los dos divergen (antes el servidor no aplicaba el ×10 y rechazaba cualquier mejora con 409).
describe("coste y tiempo de edificios igual que el cliente", () => {
  it("mina de metal nivel 1: 60 metal, 15 cristal, 108 s", () => {
    expect(saveBuildingCost("mm", 1)).toEqual({ metal: 60, crystal: 15, deut: 0 });
    expect(saveLevelBuildSeconds("mm", 1, {}, false)).toBe(108);
  });
  it("mina de metal nivel 6: 450 metal, 113 cristal, 330 s", () => {
    expect(saveBuildingCost("mm", 6)).toEqual({ metal: 450, crystal: 113, deut: 0 });
    expect(saveLevelBuildSeconds("mm", 6, {}, false)).toBe(330);
  });
  it("mina de cristal nivel 3: 122 metal, 61 cristal, 161 s", () => {
    expect(saveBuildingCost("mc", 3)).toEqual({ metal: 122, crystal: 61, deut: 0 });
    expect(saveLevelBuildSeconds("mc", 3, {}, false)).toBe(161);
  });
  it("laboratorio nivel 4 con Robótica 2: 1600 metal, 3200 cristal, 1600 deut, 563 s", () => {
    expect(saveBuildingCost("lab", 4)).toEqual({ metal: 1600, crystal: 3200, deut: 1600 });
    expect(saveLevelBuildSeconds("lab", 4, { rf: 2 }, false)).toBe(563);
  });
  it("reactor de fusión nivel 2 cobra deuterio ×10 y el tiempo usa solo metal y cristal", () => {
    expect(saveBuildingCost("fus", 2)).toEqual({ metal: 16200, crystal: 6480, deut: 3240 });
    expect(saveLevelBuildSeconds("fus", 2, {}, false)).toBe(32660);
  });
});

// Regresión: el coste de naves y defensas del servidor debe ser el del cliente (SHIPS.cost).
// Antes el servidor aplicaba ×5 dos veces y rechazaba órdenes del astillero con 409.
describe("coste de naves y defensas igual que el cliente", () => {
  const CLIENT_SHIP_COSTS: Record<string, [number, number, number]> = {
    nc:[2000,2000,0], ng:[6000,6000,0], cz:[3000,1000,0], ch:[6000,4000,0], cr:[20000,7000,2000],
    bt:[45000,15000,0], ac:[30000,40000,15000], bm:[50000,25000,15000], de:[60000,50000,15000], dr:[5000000,4000000,1000000],
    rc:[10000,6000,2000], sp:[0,1000,0], co:[10000,20000,10000], sat:[0,2000,500],
    lm:[2000,0,0], ll:[1500,500,0], lg:[6000,2000,0], gc:[20000,15000,2000], ci:[2000,6000,0],
    cpl:[50000,50000,30000], cs:[0,20000,0], cg:[20000,20000,2000], mi:[12500,0,2500],
  };
  it("cada nave y defensa tiene el mismo coste que en el cliente", () => {
    expect(SAVE_SHIP_COSTS).toEqual(CLIENT_SHIP_COSTS);
  });
});

// ---------- Adaptador D1 sobre node:sqlite ----------
function makeEnv() {
  const raw = new DatabaseSync(":memory:");
  for (const file of ["db/schema.sql", "db/migrations/20261127_premios.sql", "db/migrations/20261128_attempt_limits.sql"]) {
    // Se omiten las sentencias DELETE de las migraciones: esta base de pruebas empieza vacía.
    const sql = readFileSync(resolve(ROOT, file), "utf8").split("\n").filter((l) => !/^\s*DELETE\b/i.test(l)).join("\n");
    raw.exec(sql);
  }
  const stmt = (sql: string, params: any[]) => ({
    first: async () => (raw.prepare(sql).get(...params) as any) ?? null,
    all: async () => ({ results: raw.prepare(sql).all(...params) as any[] }),
    run: async () => {
      const r = raw.prepare(sql).run(...params);
      return { meta: { changes: Number(r.changes) } };
    },
  });
  const bind = (sql: string) => ({
    ...stmt(sql, []),
    bind(...args: unknown[]) {
      return stmt(sql, args.map((a) => (a === undefined ? null : a)) as any[]);
    },
  });
  const DB = {
    prepare: (sql: string) => bind(sql),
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

// ---------- Estado de juego válido ----------
function levels(over: Record<string, number> = {}) {
  const o: Record<string, number> = Object.fromEntries(LEVEL_KEYS.map((k) => [k, 0]));
  Object.assign(o, { mm: 1, mc: 1, ds: 1, sol: 1, sm: 10, sc: 10, tk: 10 }, over);
  return o;
}
function baseState(over: Record<string, number> = {}) {
  const fleet = Object.fromEntries(UNIT_KEYS.map((k) => [k, 0]));
  return {
    v: 2, active: 0, speed: 1, simSec: 0, token: 0, resQueue: [],
    planets: [{ name: "Principal", coords: "1:1:1", moon: false, res: { metal: 900000, crystal: 900000, deut: 900000 },
      lvl: levels(over), fleet, queue: null, queueExtra: [], shipQueue: [] }],
  };
}
const clone = (x: any) => JSON.parse(JSON.stringify(x));

// Añade una construcción con su recibo, con el tiempo y el coste que calcula el servidor.
function withBuild(state: any, id: string, target: number, darkSpendId: number | null) {
  const s = clone(state);
  const p = s.planets[0];
  const total = saveLevelBuildSeconds(id, target, p.lvl, false);
  const c = saveBuildingCost(id, target);
  p.res.metal -= c.metal; p.res.crystal -= c.crystal; p.res.deut -= c.deut;
  const item: any = { id, total, end: Math.floor(Date.now() / 1000) + total };
  if (darkSpendId !== null) item.darkSpendId = darkSpendId;
  p.queue = item;
  return s;
}

// ---------- Escenario ----------
let raw: any;
let env: any;
const USER = "player-1";
let token = "";

function seedAccount(dark = 100) {
  const now = Math.floor(Date.now() / 1000);
  raw.prepare("INSERT INTO users (id,email,password_hash,role,created_at) VALUES (?,?,?,?,?)").run(USER, "p1@x.test", "x", "player", now);
  token = randomBytes(32).toString("hex");
  raw.prepare("INSERT INTO sessions (token_hash,user_id,expires_at,created_at) VALUES (?,?,?,?)").run(sha(token), USER, now + 3600, now);
  raw.prepare("INSERT INTO wallets (user_id,token,dark,updated_at) VALUES (?,0,?,?)").run(USER, dark, now);
}
function seedSave(state: any, version = 1) {
  const now = Math.floor(Date.now() / 1000);
  raw.prepare("INSERT INTO saves (user_id,data,version,updated_at) VALUES (?,?,?,?)").run(USER, JSON.stringify(state), version, now);
  const p = state.planets[0];
  raw.prepare("INSERT INTO save_checks (user_id,planet_id,metal,crystal,deuterium,max_ships,checked_at) VALUES (?,?,?,?,?,?,?)")
    .run(USER, "1:1:1|planet", p.res.metal, p.res.crystal, p.res.deut, "{}", now);
  raw.prepare("INSERT INTO save_queue_checks (user_id,queue_key,started_at) VALUES (?,'clock',?)").run(USER, now);
}
async function api(method: string, path: string, body?: unknown) {
  const req = new Request("https://game.test" + path, {
    method,
    headers: { "content-type": "application/json", cookie: `xn_session=${token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const res = await handleApi(req, env);
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* sin cuerpo JSON */ }
  return { status: res.status, json };
}
const save = (data: any, version: number) => api("POST", "/api/save", { data: JSON.stringify(data), version });
const spend = (amount: number, reason: string) => api("POST", "/api/wallet/dark/spend", { amount, reason });
const dark = () => (raw.prepare("SELECT dark FROM wallets WHERE user_id = ?").get(USER) as any).dark as number;
const savedRow = () => raw.prepare("SELECT data, version FROM saves WHERE user_id = ?").get(USER) as any;
const savedState = () => JSON.parse(savedRow().data);
const darkMoves = () => raw.prepare("SELECT id, delta, reason, refund_of FROM dark_moves WHERE user_id = ? ORDER BY id").all(USER) as any[];
const noServerError = (r: { status: number }) => expect(r.status).not.toBe(500);

beforeEach(() => {
  ({ raw, env } = makeEnv());
  seedAccount(100);
});

describe("construcciones: niveles 5, 6 y superiores", () => {
  it("nivel 5 se encola sin materia oscura", async () => {
    seedSave(baseState({ mm: 4 }));
    const s = withBuild(baseState({ mm: 4 }), "mm", 5, null);
    const r = await save(s, 1);
    noServerError(r);
    expect(r.status).toBe(200);
    expect(dark()).toBe(100);
  });

  it("nivel 6 con recibo válido se acepta y cobra 10 materia oscura una sola vez", async () => {
    seedSave(baseState({ mm: 5 }));
    const sp = await spend(10, "Mejora · mm nivel 6 · planeta 0");
    expect(sp.status).toBe(200);
    const r = await save(withBuild(baseState({ mm: 5 }), "mm", 6, sp.json.spendId), 1);
    noServerError(r);
    expect(r.status).toBe(200);
    expect(dark()).toBe(90);
    expect(savedState().planets[0].queue.darkSpendId).toBe(sp.json.spendId);
  });

  it("nivel superior (8) cobra 30 y exige recibo de ese nivel exacto", async () => {
    seedSave(baseState({ mm: 7 }));
    const wrong = await spend(20, "Mejora · mm nivel 8 · planeta 0");
    expect(wrong.status).toBe(400); // importe que no coincide con el coste del servidor
    const sp = await spend(30, "Mejora · mm nivel 8 · planeta 0");
    const r = await save(withBuild(baseState({ mm: 7 }), "mm", 8, sp.json.spendId), 1);
    noServerError(r);
    expect(r.status).toBe(200);
    expect(dark()).toBe(70);
  });

  it("nivel 6 sin recibo se rechaza con 409, nunca con 500", async () => {
    seedSave(baseState({ mm: 5 }));
    const r = await save(withBuild(baseState({ mm: 5 }), "mm", 6, null), 1);
    noServerError(r);
    expect(r.status).toBe(409);
    expect(dark()).toBe(100);
  });

  it("sin saldo suficiente no se crea recibo y la cola no se acepta", async () => {
    raw.prepare("UPDATE wallets SET dark = 5 WHERE user_id = ?").run(USER);
    seedSave(baseState({ mm: 5 }));
    const sp = await spend(10, "Mejora · mm nivel 6 · planeta 0");
    expect(sp.status).toBe(409);
    expect(darkMoves().length).toBe(0);
    expect(dark()).toBe(5);
  });
});

describe("aceleración", () => {
  it("acelerar con 1 materia oscura completa la construcción y descuenta exactamente 1", async () => {
    seedSave(baseState({ mm: 5 }));
    const sp = await spend(10, "Mejora · mm nivel 6 · planeta 0");
    expect((await save(withBuild(baseState({ mm: 5 }), "mm", 6, sp.json.spendId), 1)).status).toBe(200);
    const row = savedRow();
    const r = await api("POST", "/api/build/accelerate", { id: "mm", planetIndex: 0 });
    noServerError(r);
    expect(r.status).toBe(200);
    expect(dark()).toBe(89);
    expect(savedState().planets[0].lvl.mm).toBe(6);
    expect(row.version).toBe(2);
  });

  it("acelerar sin materia oscura devuelve 409 y no cambia la partida", async () => {
    seedSave(baseState({ mm: 5 }));
    const sp = await spend(10, "Mejora · mm nivel 6 · planeta 0");
    await save(withBuild(baseState({ mm: 5 }), "mm", 6, sp.json.spendId), 1);
    raw.prepare("UPDATE wallets SET dark = 0 WHERE user_id = ?").run(USER);
    const before = savedRow().data;
    const r = await api("POST", "/api/build/accelerate", { id: "mm", planetIndex: 0 });
    noServerError(r);
    expect(r.status).toBe(409);
    expect(savedRow().data).toBe(before);
  });

  it("no acelera una construcción cuyo recibo ya fue reembolsado", async () => {
    seedSave(baseState({ mm: 5 }));
    const sp = await spend(10, "Mejora · mm nivel 6 · planeta 0");
    await save(withBuild(baseState({ mm: 5 }), "mm", 6, sp.json.spendId), 1);
    // Estado heredado inválido: reembolso ya hecho pero la cola sigue en la partida.
    raw.prepare("INSERT INTO dark_moves (user_id,delta,reason,balance_after,created_at,refund_of) VALUES (?,?,?,?,?,?)")
      .run(USER, 10, "Reembolso heredado", 100, 1, sp.json.spendId);
    const before = dark();
    const r = await api("POST", "/api/build/accelerate", { id: "mm", planetIndex: 0 });
    expect(r.status).toBe(409);
    expect(dark()).toBe(before);
  });
});

describe("guardado fallido, reembolsos y cancelaciones", () => {
  it("fallo de guardado por versión devuelve el recibo exactamente una vez", async () => {
    seedSave(baseState({ mm: 5 }));
    const sp = await spend(10, "Mejora · mm nivel 6 · planeta 0");
    expect(dark()).toBe(90);
    const r = await save(withBuild(baseState({ mm: 5 }), "mm", 6, sp.json.spendId), 0); // versión vieja
    noServerError(r);
    expect(r.status).toBe(409);
    expect(dark()).toBe(100);
    expect(darkMoves().filter((m) => m.refund_of === sp.json.spendId).length).toBe(1);
  });

  it("guardado rechazado por validación también devuelve el recibo", async () => {
    seedSave(baseState({ mm: 5 }));
    const sp = await spend(10, "Mejora · mm nivel 6 · planeta 0");
    const bad = withBuild(baseState({ mm: 5 }), "mm", 6, sp.json.spendId);
    bad.planets[0].queue.total = 1; // tiempo que no coincide con el del servidor
    const r = await save(bad, 1);
    noServerError(r);
    expect(r.status).toBe(409);
    expect(dark()).toBe(100);
  });

  it("reembolso correcto por cancelación: guardar sin el elemento devuelve la materia oscura una vez", async () => {
    seedSave(baseState({ mm: 5 }));
    const sp = await spend(10, "Mejora · mm nivel 6 · planeta 0");
    expect((await save(withBuild(baseState({ mm: 5 }), "mm", 6, sp.json.spendId), 1)).status).toBe(200);
    expect(dark()).toBe(90);
    const cancelled = clone(savedState());
    cancelled.planets[0].queue = null;
    const r = await save(cancelled, savedRow().version);
    noServerError(r);
    expect(r.status).toBe(200);
    expect(dark()).toBe(100);
    expect(darkMoves().filter((m) => m.refund_of === sp.json.spendId).length).toBe(1);
  });

  it("no se puede reembolsar por petición una construcción que sigue en cola", async () => {
    seedSave(baseState({ mm: 5 }));
    const sp = await spend(10, "Mejora · mm nivel 6 · planeta 0");
    await save(withBuild(baseState({ mm: 5 }), "mm", 6, sp.json.spendId), 1);
    const r = await api("POST", "/api/wallet/dark/refund", { spendId: sp.json.spendId });
    noServerError(r);
    expect(r.status).toBe(409);
    expect(dark()).toBe(90);
  });

  it("reembolso duplicado se rechaza y no devuelve nada más", async () => {
    seedSave(baseState({ mm: 5 }));
    const sp = await spend(10, "Mejora · mm nivel 6 · planeta 0");
    await save(withBuild(baseState({ mm: 5 }), "mm", 6, sp.json.spendId), 1);
    const cancelled = clone(savedState());
    cancelled.planets[0].queue = null;
    await save(cancelled, savedRow().version);
    expect(dark()).toBe(100);
    const again = await api("POST", "/api/wallet/dark/refund", { spendId: sp.json.spendId });
    noServerError(again);
    expect(again.status).toBe(409);
    expect(dark()).toBe(100);
  });

  it("reembolso con construcción ya terminada se rechaza", async () => {
    seedSave(baseState({ mm: 5 }));
    const sp = await spend(10, "Mejora · mm nivel 6 · planeta 0");
    // Partida donde mm ya está en nivel 6 y el recibo quedó consumido.
    const done = baseState({ mm: 6 });
    raw.prepare("UPDATE saves SET data = ? WHERE user_id = ?").run(JSON.stringify(done), USER);
    const r = await api("POST", "/api/wallet/dark/refund", { spendId: sp.json.spendId });
    noServerError(r);
    expect(r.status).toBe(409);
    expect(dark()).toBe(90);
  });

  it("solicitudes concurrentes de reembolso devuelven la materia oscura una sola vez", async () => {
    seedSave(baseState({ mm: 5 }));
    const sp = await spend(10, "Mejora · mm nivel 6 · planeta 0");
    const stale = clone(baseState({ mm: 5 })); // partida sin la cola: el recibo está huérfano
    const [a, b] = await Promise.all([
      api("POST", "/api/wallet/dark/refund", { spendId: sp.json.spendId }),
      api("POST", "/api/wallet/dark/refund", { spendId: sp.json.spendId }),
    ]);
    noServerError(a); noServerError(b);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect(dark()).toBe(100);
    expect(stale).toBeTruthy();
  });

  it("conflicto de versiones: dos guardados con la misma versión, solo uno gana y no gasta dos veces", async () => {
    seedSave(baseState({ mm: 5 }));
    const sp = await spend(10, "Mejora · mm nivel 6 · planeta 0");
    const s = withBuild(baseState({ mm: 5 }), "mm", 6, sp.json.spendId);
    const [a, b] = await Promise.all([save(s, 1), save(clone(s), 1)]);
    noServerError(a); noServerError(b);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect(dark()).toBe(90);
  });
});

describe("cron, colas y recarga", () => {
  it("el cron completa una construcción vencida con recibo válido, sin cobrar de nuevo", async () => {
    seedSave(baseState({ mm: 5 }));
    const sp = await spend(10, "Mejora · mm nivel 6 · planeta 0");
    const s = withBuild(baseState({ mm: 5 }), "mm", 6, sp.json.spendId);
    s.planets[0].queue.total = 60;
    seedSaveQueue(s, Math.floor(Date.now() / 1000) - 600);
    await processScheduledGameEvents(env);
    expect(savedState().planets[0].lvl.mm).toBe(6);
    expect(savedState().planets[0].queue).toBeFalsy();
    expect(dark()).toBe(90);
  });

  it("el cron NO completa una construcción cuyo recibo fue reembolsado; la retira", async () => {
    seedSave(baseState({ mm: 5 }));
    const sp = await spend(10, "Mejora · mm nivel 6 · planeta 0");
    const s = withBuild(baseState({ mm: 5 }), "mm", 6, sp.json.spendId);
    s.planets[0].queue.total = 60;
    seedSaveQueue(s, Math.floor(Date.now() / 1000) - 600);
    raw.prepare("INSERT INTO dark_moves (user_id,delta,reason,balance_after,created_at,refund_of) VALUES (?,?,?,?,?,?)")
      .run(USER, 10, "Reembolso heredado", 100, 1, sp.json.spendId);
    await processScheduledGameEvents(env);
    expect(savedState().planets[0].lvl.mm).toBe(5);
    expect(savedState().planets[0].queue).toBeFalsy();
  });

  it("el cron NO completa una construcción sin recibo existente", async () => {
    seedSave(baseState({ mm: 5 }));
    const s = withBuild(baseState({ mm: 5 }), "mm", 6, 999999);
    s.planets[0].queue.total = 60;
    seedSaveQueue(s, Math.floor(Date.now() / 1000) - 600);
    await processScheduledGameEvents(env);
    expect(savedState().planets[0].lvl.mm).toBe(5);
    expect(savedState().planets[0].queue).toBeFalsy();
  });

  it("la partida recargada coincide con lo guardado por el servidor", async () => {
    seedSave(baseState({ mm: 5 }));
    const sp = await spend(10, "Mejora · mm nivel 6 · planeta 0");
    const s = withBuild(baseState({ mm: 5 }), "mm", 6, sp.json.spendId);
    expect((await save(s, 1)).status).toBe(200);
    const reloaded = await api("GET", "/api/save");
    noServerError(reloaded);
    expect(reloaded.status).toBe(200);
    const data = JSON.parse(reloaded.json.data);
    expect(data.planets[0].queue.darkSpendId).toBe(sp.json.spendId);
    expect(reloaded.json.version).toBe(2);
  });
});

describe("investigación con materia oscura", () => {
  it("investigación de nivel 6 con recibo válido se encola y cobra 10", async () => {
    seedSave(baseState({ lz: 5 }));
    const sp = await spend(10, "Mejora · lz nivel 6");
    expect(sp.status).toBe(200);
    const s = clone(baseState({ lz: 5 }));
    s.resQueue = [{ id: "lz", target: 6, total: 6834, start: Math.floor(Date.now() / 1000), end: Math.floor(Date.now() / 1000) + 6834, darkSpendId: sp.json.spendId, planetIndex: 0 }];
    const r = await save(s, 1);
    noServerError(r);
    expect(r.status).toBe(200);
    expect(dark()).toBe(90);
  });

  it("investigación de nivel 6 con recibo de construcción se rechaza", async () => {
    seedSave(baseState({ lz: 5 }));
    const sp = await spend(10, "Mejora · mm nivel 6 · planeta 0");
    const s = clone(baseState({ lz: 5 }));
    s.resQueue = [{ id: "lz", target: 6, total: 6834, start: 1, end: 6835, darkSpendId: sp.json.spendId }];
    const r = await save(s, 1);
    noServerError(r);
    expect(r.status).toBe(409);
    // El guardado rechazado devuelve el recibo de construcción exactamente una vez.
    expect(dark()).toBe(100);
    expect(darkMoves().filter((m) => m.refund_of === sp.json.spendId).length).toBe(1);
  });
});

// Guarda una partida con su cola y el reloj de la cola en el pasado (para que el cron la complete).
function seedSaveQueue(state: any, startedAt: number) {
  seedSaveSecond(state);
  raw.prepare("UPDATE save_queue_checks SET started_at = ? WHERE user_id = ? AND queue_key = 'clock'").run(startedAt, USER);
  raw.prepare("INSERT INTO save_queue_checks (user_id,queue_key,started_at) VALUES (?,'b:0',?)").run(USER, startedAt);
}
function seedSaveSecond(state: any) {
  raw.prepare("UPDATE saves SET data = ? WHERE user_id = ?").run(JSON.stringify(state), USER);
}

describe("auditoría de materia oscura (solo lectura)", () => {
  it("clasifica cobros normales frente a los que requieren revisión, sin escribir nada", async () => {
    const now = Math.floor(Date.now() / 1000);
    const insertMove = (delta: number, reason: string, balance: number) =>
      Number(raw.prepare("INSERT INTO dark_moves (user_id,delta,reason,balance_after,created_at,refund_of) VALUES (?,?,?,?,?,NULL)")
        .run(USER, delta, reason, balance, now).lastInsertRowid);
    const enCola = insertMove(-10, "Mejora · mc nivel 6 · planeta 0", 90);
    const completado = insertMove(-10, "Mejora · ds nivel 6 · planeta 0", 80);
    const sinCola = insertMove(-10, "Mejora · mm nivel 6 · planeta 0", 70);
    const invalido = insertMove(-60, "Mejora · mm nivel 11", 10);

    const state: any = baseState();
    state.planets[0].lvl.ds = 6;
    state.planets[0].queue = { id: "mc", total: 100000, end: now + 100000, darkSpendId: enCola };
    seedSave(state);

    const darkBefore = dark();
    const movesBefore = (raw.prepare("SELECT COUNT(*) AS n FROM dark_moves").get() as any).n;
    const items = await darkAuditItems(env.DB);
    const status = Object.fromEntries(items.map((i) => [i.spendId, i.status]));

    expect(status[enCola]).toBe("normal_en_cola");
    expect(status[completado]).toBe("normal_completado");
    expect(status[sinCola]).toBe("revisar_sin_cola");
    expect(status[invalido]).toBe("revisar_recibo_invalido");
    expect(dark()).toBe(darkBefore);
    expect((raw.prepare("SELECT COUNT(*) AS n FROM dark_moves").get() as any).n).toBe(movesBefore);
  });
});
