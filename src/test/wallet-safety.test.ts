// Pruebas de seguridad de la billetera: gastos desactivados y compra VIP sin doble cobro.
// Usan SQLite en memoria (node:sqlite) con el esquema real de D1. Ninguna prueba toca producción.
import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { handleApi } from "../api/handle";

const nodeRequire = createRequire(import.meta.url);
const { DatabaseSync } = nodeRequire("node:sqlite") as { DatabaseSync: new (path: string) => any };
const ROOT = process.cwd();
const USER = "11111111-1111-4111-8111-111111111111";
const VIP_COST = 98684;

function makeEnv() {
  const raw = new DatabaseSync(":memory:");
  for (const file of ["db/schema.sql", "db/migrations/20261127_premios.sql", "db/migrations/20261128_attempt_limits.sql"]) {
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

describe("billetera: seguridad de gastos y VIP", () => {
  let raw: any, env: any, token: string;

  beforeEach(() => {
    ({ raw, env } = makeEnv());
    const now = Math.floor(Date.now() / 1000);
    raw.prepare("INSERT INTO users (id,email,password_hash,role,created_at) VALUES (?,?,?,?,?)").run(USER, "p1@x.test", "x", "player", now);
    token = randomBytes(32).toString("hex");
    raw.prepare("INSERT INTO sessions (token_hash,user_id,expires_at,created_at) VALUES (?,?,?,?)").run(sha(token), USER, now + 3600, now);
    raw.prepare("INSERT INTO wallets (user_id,token,dark,updated_at) VALUES (?,?,0,?)").run(USER, 200000, now);
  });

  async function api(method: string, path: string, body?: unknown) {
    const req = new Request("https://game.test" + path, {
      method,
      headers: { "content-type": "application/json", cookie: `xn_session=${token}` },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const res: any = await handleApi(req, env);
    const text = await res.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch { /* sin JSON */ }
    return { status: res.status, json };
  }
  const tokenBalance = () => (raw.prepare("SELECT token FROM wallets WHERE user_id = ?").get(USER) as any).token as number;

  it("un retiro se rechaza y no descuenta TOKEN", async () => {
    const r = await api("POST", "/api/wallet/spend", { amount: 1000, reason: "Retiro solicitado" });
    expect(r.status).toBe(403);
    expect(tokenBalance()).toBe(200000);
  });

  it("la comisión de publicación en el mercado se rechaza y no descuenta TOKEN", async () => {
    const r = await api("POST", "/api/wallet/spend", { amount: 50, reason: "Comisión P2P" });
    expect(r.status).toBe(403);
    expect(tokenBalance()).toBe(200000);
  });

  it("un gasto normal sigue funcionando", async () => {
    const r = await api("POST", "/api/wallet/spend", { amount: 1000, reason: "Prueba" });
    expect(r.status).toBe(200);
    expect(tokenBalance()).toBe(199000);
  });

  it("comprar VIP cobra una vez y una segunda compra con VIP activo no cobra", async () => {
    const first = await api("POST", "/api/vip/buy");
    expect(first.status).toBe(200);
    expect(tokenBalance()).toBe(200000 - VIP_COST);
    const second = await api("POST", "/api/vip/buy");
    expect(second.status).toBe(409);
    expect(tokenBalance()).toBe(200000 - VIP_COST);
  });

  it("si la concesión falla por un VIP ya activo, el TOKEN se reembolsa", async () => {
    // Simula otra compra que concedió VIP justo después de la revisión inicial.
    const future = Date.now() + 10 * 86400000;
    raw.prepare("INSERT INTO vip (user_id, until_ms) VALUES (?, ?)").run(USER, future);
    const r = await api("POST", "/api/vip/buy");
    expect(r.status).toBe(409);
    expect(tokenBalance()).toBe(200000);
    const row = raw.prepare("SELECT until_ms FROM vip WHERE user_id = ?").get(USER) as any;
    expect(row.until_ms).toBe(future);
  });

  it("un VIP vencido puede renovarse y cobra de nuevo", async () => {
    raw.prepare("INSERT INTO vip (user_id, until_ms) VALUES (?, ?)").run(USER, Date.now() - 1000);
    const r = await api("POST", "/api/vip/buy");
    expect(r.status).toBe(200);
    expect(tokenBalance()).toBe(200000 - VIP_COST);
  });
});
