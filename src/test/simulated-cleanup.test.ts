// Prueba que las partidas no devuelven rivales, alianzas ni mensajes simulados.
// Usa SQLite en memoria con el esquema real de D1. Ninguna prueba toca producción.
import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { handleApi } from "../api/handle";

const nodeRequire = createRequire(import.meta.url);
const { DatabaseSync } = nodeRequire("node:sqlite") as { DatabaseSync: new (path: string) => any };
const ROOT = process.cwd();
const USER = "22222222-2222-4222-8222-222222222222";

function makeEnv() {
  const raw = new DatabaseSync(":memory:");
  for (const file of ["db/schema.sql", "db/migrations/20261127_premios.sql", "db/migrations/20261128_attempt_limits.sql"]) {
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
    batch: async (stmts: any[]) => { const out: any[] = []; for (const s of stmts) out.push(await s.run()); return out; },
  };
  return { raw, env: { DB } as any };
}

const sha = (t: string) => createHash("sha256").update(t).digest("hex");

describe("partidas sin datos simulados", () => {
  let raw: any, env: any, token: string;

  beforeEach(() => {
    ({ raw, env } = makeEnv());
    const now = Math.floor(Date.now() / 1000);
    raw.prepare("INSERT INTO users (id,email,password_hash,role,created_at) VALUES (?,?,?,?,?)").run(USER, "p2@x.test", "x", "player", now);
    token = randomBytes(32).toString("hex");
    raw.prepare("INSERT INTO sessions (token_hash,user_id,expires_at,created_at) VALUES (?,?,?,?)").run(sha(token), USER, now + 3600, now);
    raw.prepare("INSERT INTO wallets (user_id,token,dark,updated_at) VALUES (?,0,0,?)").run(USER, now);
    const save = {
      v: 2,
      ranking: { rivals: [{ name: "Orión_77", alli: "", pts: 100, rate: 1 }] },
      alliances: [
        { name: "Falsa", tag: "NXS", members: ["NovaKai", "Sigma-9"] },
        { name: "Propia", tag: "OWN", members: ["Tú", "Otro"] },
      ],
      alliance: { name: "Propia", tag: "OWN", msgs: [{ author: "Otro", text: "hola", t: 1 }, { author: "Tú", text: "yo", t: 2 }] },
    };
    raw.prepare("INSERT INTO saves (user_id,data,version,updated_at) VALUES (?,?,?,?)").run(USER, JSON.stringify(save), 3, now);
  });

  async function get() {
    const req = new Request("https://game.test/api/save", { headers: { cookie: `xn_session=${token}` } });
    const res: any = await handleApi(req, env);
    return JSON.parse(await res.text());
  }

  it("el ranking no devuelve rivales inventados", async () => {
    const r = await get();
    const data = JSON.parse(r.data);
    expect(data.ranking).toEqual({ rivals: [] });
  });

  it("solo quedan las alianzas en las que está el jugador, con sus propios miembros", async () => {
    const data = JSON.parse((await get()).data);
    expect(data.alliances).toEqual([{ name: "Propia", tag: "OWN", members: ["Tú"] }]);
  });

  it("los mensajes de alianza de otros miembros no se devuelven", async () => {
    const data = JSON.parse((await get()).data);
    expect(data.alliance.msgs.map((m: any) => m.author)).toEqual(["Tú"]);
  });
});
