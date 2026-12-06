import { BUILDING_COSTS, RESEARCH_COSTS, SHIP_COSTS, levelCost, METEOR_EVENT } from "../shared/balance";
// Rutas /api de cuentas y sesiones (fase 5, parte 1). Usa la base D1 con el nombre "DB".

const ITER = 100000; // máximo permitido por Cloudflare para PBKDF2
const SESSION_DAYS = 30;
const COOKIE = "xn_session";
const PANEL_COOKIE = "xn_panel";
const PANEL_HOURS = 8;
const enc = new TextEncoder();

type BoundStmt = {
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  run(): Promise<{ meta?: { changes?: number } }>;
};
type Stmt = { bind(...args: unknown[]): BoundStmt };
export type ApiEnv = {
  DB?: {
    prepare(sql: string): Stmt;
    batch(statements: BoundStmt[]): Promise<Array<{ meta?: { changes?: number } }>>;
  };
  PANEL_PASSWORD?: string;
};
type DB = NonNullable<ApiEnv["DB"]>;
type User = { id: string; email: string; role: string };
type Route = (request: Request, db: DB, env: ApiEnv) => Promise<Response>;

const now = () => Math.floor(Date.now() / 1000);

const LOGIN_IP_WINDOW = 10 * 60;
const LOGIN_ACCOUNT_LOCK = 15 * 60;
const REGISTER_IP_WINDOW = 24 * 60 * 60;
const PANEL_UNLOCK_WINDOW = 15 * 60;

function requestIp(request: Request): string {
  return (request.headers.get("CF-Connecting-IP") || "unknown").trim().slice(0, 128);
}

// Secciones del panel. El administrador las tiene todas; el ayudante solo las que se le den.
export const SECTIONS = ["retiros", "trazabilidad", "saldos", "precio", "temporadas", "jugadores", "premios", "movimientos", "mercado", "limites", "multicuentas", "materia", "registro"];

function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...headers },
  });
}

async function readJson(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const body = await request.json();
    return body && typeof body === "object" ? (body as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function normEmail(v: unknown): string {
  const s = String(v ?? "").trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) && s.length <= 254 ? s : "";
}

function toB64(buf: ArrayBuffer | Uint8Array): string {
  const a = new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < a.length; i++) s += String.fromCharCode(a[i]);
  return btoa(s);
}

function fromB64(s: string): Uint8Array {
  const bin = atob(s);
  const a = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) a[i] = bin.charCodeAt(i);
  return a;
}

function toHex(buf: ArrayBuffer | Uint8Array): string {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function derive(password: string, salt: Uint8Array, iterations: number): Promise<ArrayBuffer> {
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  return crypto.subtle.deriveBits({ name: "PBKDF2", salt, iterations, hash: "SHA-256" }, key, 256);
}

async function hashPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await derive(password, salt, ITER);
  return `pbkdf2$${ITER}$${toB64(salt)}$${toB64(hash)}`;
}

async function checkPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2") return false;
  const hash = toB64(await derive(password, fromB64(parts[2]), parseInt(parts[1], 10)));
  const expected = parts[3];
  if (hash.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < hash.length; i++) diff |= hash.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

async function sha256Hex(text: string): Promise<string> {
  return toHex(await crypto.subtle.digest("SHA-256", enc.encode(text)));
}

async function createSession(db: DB, userId: string): Promise<string> {
  const token = toHex(crypto.getRandomValues(new Uint8Array(32)));
  await db
    .prepare("INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)")
    .bind(await sha256Hex(token), userId, now() + SESSION_DAYS * 86400, now())
    .run();
  return token;
}

function sessionCookie(token: string): string {
  return `${COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}`;
}

function clearCookie(): string {
  return `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
}

function panelCookie(value: string): string {
  return `${PANEL_COOKIE}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${PANEL_HOURS * 3600}`;
}

function clearPanelCookie(): string {
  return `${PANEL_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`;
}

// El acceso al panel se liga a la sesión actual y a la contraseña: si cambia cualquiera, deja de valer.
async function panelToken(request: Request, secret: string): Promise<string> {
  return sha256Hex(`panel:${readCookie(request, COOKIE)}:${secret}`);
}

async function panelUnlocked(request: Request, env: ApiEnv): Promise<boolean> {
  if (!env.PANEL_PASSWORD) return false;
  return readCookie(request, PANEL_COOKIE) === (await panelToken(request, env.PANEL_PASSWORD));
}

function readCookie(request: Request, name: string): string {
  const header = request.headers.get("Cookie") || "";
  for (const part of header.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return "";
}

async function currentUser(request: Request, db: DB): Promise<User | null> {
  const token = readCookie(request, COOKIE);
  if (!/^[0-9a-f]{64}$/.test(token)) return null;
  return db
    .prepare(
      "SELECT u.id, u.email, u.role FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ?",
    )
    .bind(await sha256Hex(token), now())
    .first<User>();
}

async function sectionsFor(db: DB, user: User): Promise<string[]> {
  if (user.role === "admin") return SECTIONS;
  const rows = await db
    .prepare("SELECT section FROM assistant_permissions WHERE user_id = ?")
    .bind(user.id)
    .all<{ section: string }>();
  return rows.results.map((r) => r.section).filter((x) => SECTIONS.includes(x) || x === 'edificios');
}

// Solo el administrador con el panel desbloqueado puede usar estas rutas.
async function adminGate(request: Request, db: DB, env: ApiEnv): Promise<{ user: User } | { res: Response }> {
  const user = await currentUser(request, db);
  if (!user || user.role !== "admin") return { res: json({ error: "No autorizado" }, 403) };
  if (!(await panelUnlocked(request, env))) return { res: json({ error: "Panel bloqueado" }, 403) };
  return { user };
}

const register: Route = async (request, db) => {
  const body = await readJson(request);
  if (!body) return json({ error: "Datos no válidos" }, 400);
  const email = normEmail(body.email);
  const password = String(body.password ?? "");
  if (!email) return json({ error: "Correo no válido" }, 400);
  if (password.length < 8) return json({ error: "La contraseña debe tener al menos 8 caracteres" }, 400);
  const current = now();
  const ip = requestIp(request);
  const ipCount = await db.prepare(
    "SELECT COUNT(*) AS total FROM register_attempts WHERE ip = ? AND created_at > ?",
  ).bind(ip, current - REGISTER_IP_WINDOW).first<{ total: number }>();
  if ((ipCount?.total ?? 0) >= 3) {
    return json({ error: "Has alcanzado el límite de 3 registros por día desde esta IP. Inténtalo mañana." }, 429);
  }

  const existing = await db.prepare("SELECT id FROM users WHERE email = ?").bind(email).first();
  if (existing) return json({ error: "Ese correo ya está registrado" }, 409);

  const reservationId = crypto.randomUUID();
  const reservation = await db.prepare(`
    INSERT INTO register_attempts (id, ip, created_at)
    SELECT ?, ?, ?
    WHERE (SELECT COUNT(*) FROM register_attempts WHERE ip = ? AND created_at > ?) < 3
  `).bind(reservationId, ip, current, ip, current - REGISTER_IP_WINDOW).run();

  if (!reservation.meta?.changes) {
    return json({ error: "Has alcanzado el límite de 3 registros por día desde esta IP. Inténtalo mañana." }, 429);
  }

  const id = crypto.randomUUID();
  try {
    await db.prepare(
      "INSERT INTO users (id, email, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?)",
    ).bind(id, email, await hashPassword(password), "player", current).run();
  } catch {
    await db.prepare("DELETE FROM register_attempts WHERE id = ?").bind(reservationId).run();
    return json({ error: "No se pudo completar el registro." }, 409);
  }

  const token = await createSession(db, id);
  return json({ user: { email, role: "player" } }, 201, { "Set-Cookie": sessionCookie(token) });
};

const login: Route = async (request, db) => {
  const activeUser = await currentUser(request, db);
  if (activeUser) {
    return json({ user: { email: activeUser.email, role: activeUser.role } });
  }

  const body = await readJson(request);
  if (!body) return json({ error: "Datos no válidos" }, 400);
  const email = normEmail(body.email);
  const attemptEmail = (email || String(body.email ?? "").trim().toLowerCase()).slice(0, 254);
  const password = String(body.password ?? "");
  const ip = requestIp(request);
  const current = now();

  await db.prepare("DELETE FROM login_attempts WHERE created_at < ?")
    .bind(current - 30 * 24 * 60 * 60).run();
  await db.prepare("DELETE FROM register_attempts WHERE created_at < ?")
    .bind(current - 30 * 24 * 60 * 60).run();

  const ipFailures = await db.prepare(
    "SELECT COUNT(*) AS total FROM login_attempts WHERE ip = ? AND created_at > ? AND ok = 0",
  ).bind(ip, current - LOGIN_IP_WINDOW).first<{ total: number }>();
  if ((ipFailures?.total ?? 0) >= 10) {
    return json({ error: "Demasiados intentos. Espera 10 minutos antes de volver a intentarlo." }, 429);
  }

  const lastTen = await db.prepare(
    "SELECT created_at, ok FROM login_attempts WHERE email = ? ORDER BY created_at DESC, id DESC LIMIT 10",
  ).bind(attemptEmail).all<{ created_at: number; ok: number }>();
  const recent = lastTen.results || [];
  if (recent.length === 10 && recent.every((attempt) => attempt.ok === 0)
    && recent[0].created_at > current - LOGIN_ACCOUNT_LOCK) {
    return json({ error: "Demasiados intentos. Inténtalo de nuevo dentro de 15 minutos." }, 429);
  }

  const user = email ? await db.prepare(
    "SELECT id, email, password_hash, role FROM users WHERE email = ?",
  ).bind(email).first<{ id: string; email: string; password_hash: string; role: string }>() : null;
  const valid = !!user && await checkPassword(password, user.password_hash);

  await db.prepare(
    "INSERT INTO login_attempts (ip, email, created_at, ok) VALUES (?, ?, ?, ?)",
  ).bind(ip, attemptEmail, current, valid ? 1 : 0).run();

  if (!valid || !user) {
    const latest = await db.prepare(
      "SELECT created_at, ok FROM login_attempts WHERE email = ? ORDER BY created_at DESC, id DESC LIMIT 10",
    ).bind(attemptEmail).all<{ created_at: number; ok: number }>();
    const attempts = latest.results || [];
    if (attempts.length === 10 && attempts.every((attempt) => attempt.ok === 0)) {
      return json({ error: "Demasiados intentos. Inténtalo de nuevo dentro de 15 minutos." }, 429);
    }
    return json({ error: "Correo o contraseña incorrectos" }, 401);
  }

  const token = await createSession(db, user.id);
  return json({ user: { email: user.email, role: user.role } }, 200, { "Set-Cookie": sessionCookie(token) });
};

const logout: Route = async (request, db) => {
  const token = readCookie(request, COOKIE);
  if (/^[0-9a-f]{64}$/.test(token)) {
    await db.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(await sha256Hex(token)).run();
  }
  const res = json({ ok: true }, 200, { "Set-Cookie": clearCookie() });
  res.headers.append("Set-Cookie", clearPanelCookie());
  return res;
};

const panelStatus: Route = async (request, db, env) => {
  const user = await currentUser(request, db);
  if (!user || (user.role !== "admin" && user.role !== "assistant")) return json({ error: "No autorizado" }, 403);
  return json({
    unlocked: await panelUnlocked(request, env),
    role: user.role,
    sections: await sectionsFor(db, user),
  });
};

const panelUnlock: Route = async (request, db, env) => {
  const user = await currentUser(request, db);
  if (!user || (user.role !== "admin" && user.role !== "assistant")) return json({ error: "No autorizado" }, 403);
  if (!env.PANEL_PASSWORD) return json({ error: "El panel todavía no tiene contraseña configurada" }, 503);
  if (await panelUnlocked(request, env)) return json({ ok: true });

  const current = now();
  const attempts = await db.prepare(
    "SELECT COUNT(*) AS total FROM panel_unlock_attempts WHERE user_id = ? AND created_at > ?",
  ).bind(user.id, current - PANEL_UNLOCK_WINDOW).first<{ total: number }>();
  if ((attempts?.total ?? 0) >= 5) {
    return json({ error: "Has alcanzado 5 intentos. Espera 15 minutos antes de volver a intentarlo." }, 429);
  }

  const body = await readJson(request);
  const given = await sha256Hex(String(body?.password ?? ""));
  const expected = await sha256Hex(env.PANEL_PASSWORD);
  const valid = given === expected;
  await db.prepare(
    "INSERT INTO panel_unlock_attempts (user_id, created_at, ok) VALUES (?, ?, ?)",
  ).bind(user.id, current, valid ? 1 : 0).run();

  if (!valid) return json({ error: "Contraseña incorrecta" }, 401);
  return json({ ok: true }, 200, { "Set-Cookie": panelCookie(await panelToken(request, env.PANEL_PASSWORD)) });
};

const panelLock: Route = async () => json({ ok: true }, 200, { "Set-Cookie": clearPanelCookie() });

const me: Route = async (request, db) => {
  const user = await currentUser(request, db);
  return json({ user: user ? { email: user.email, role: user.role } : null });
};

// Solo el administrador asigna el rol de ayudante (o lo quita). Al quitarlo, se borran sus permisos.
const setRole: Route = async (request, db, env) => {
  const gate = await adminGate(request, db, env);
  if ("res" in gate) return gate.res;
  const body = await readJson(request);
  const email = normEmail(body?.email);
  const role = body?.role;
  if (!email) return json({ error: "Correo no válido" }, 400);
  if (role !== "assistant" && role !== "player") return json({ error: "Rol no válido" }, 400);
  const target = await db.prepare("SELECT id, role FROM users WHERE email = ?").bind(email).first<{ id: string; role: string }>();
  if (!target) return json({ error: "Cuenta no encontrada" }, 404);
  if (target.role === "admin") return json({ error: "La cuenta de administración no cambia de rol aquí" }, 400);
  await db.prepare("UPDATE users SET role = ? WHERE id = ?").bind(role, target.id).run();
  if (role !== "assistant") {
    await db.prepare("DELETE FROM assistant_permissions WHERE user_id = ?").bind(target.id).run();
  }
  return json({ ok: true, email, role });
};

// Lista de ayudantes con sus secciones.
const assistantsList: Route = async (request, db, env) => {
  const gate = await adminGate(request, db, env);
  if ("res" in gate) return gate.res;
  const rows = await db
    .prepare(`SELECT u.id AS id, u.email AS email, p.section AS section FROM users u
      LEFT JOIN assistant_permissions p ON p.user_id = u.id
      WHERE u.role = 'assistant' ORDER BY u.email, p.section`)
    .bind()
    .all<{ id: string; email: string; section: string | null }>();
  const map = new Map<string, { id: string; sections: string[] }>();
  for (const r of rows.results) {
    if (!map.has(r.email)) map.set(r.email, { id: r.id, sections: [] });
    if (r.section && SECTIONS.includes(r.section)) map.get(r.email)!.sections.push(r.section);
  }
  const assistants = await Promise.all([...map.entries()].map(async ([email, a]) => {
    const permission = await db.prepare("SELECT 1 AS ok FROM assistant_permissions WHERE user_id = ? AND section = 'edificios'")
      .bind(a.id).first();
    return { email, sections: a.sections, buildingPermission: !!permission };
  }));
  return json({ assistants });
};

// Da o quita un permiso de sección a un ayudante.
const permissionSet: Route = async (request, db, env) => {
  const gate = await adminGate(request, db, env);
  if ("res" in gate) return gate.res;
  const body = await readJson(request);
  const email = normEmail(body?.email);
  const section = String(body?.section ?? "");
  const granted = body?.granted === true;
  if (!email) return json({ error: "Correo no válido" }, 400);
  if (!SECTIONS.includes(section) && section !== "edificios") return json({ error: "Sección no válida" }, 400);
  const target = await db.prepare("SELECT id, role FROM users WHERE email = ?").bind(email).first<{ id: string; role: string }>();
  if (!target || target.role !== "assistant") return json({ error: "La cuenta no es ayudante" }, 404);
  if (granted) {
    await db.prepare("INSERT OR IGNORE INTO assistant_permissions (user_id, section) VALUES (?, ?)").bind(target.id, section).run();
  } else {
    await db.prepare("DELETE FROM assistant_permissions WHERE user_id = ? AND section = ?").bind(target.id, section).run();
  }
  return json({ ok: true, email, section, granted });
};

// Partida de la cuenta. Control de versión: si otra pestaña guardó antes, responde 409 con la copia actual.
const MAX_SAVE_CHARS = 1_500_000;
const SAVE_TOP_KEYS = ["v","expFlights","resQueue","token","planets","active","moves","inbox","market","galaxy","debris","speed","navCollapsed","vipUntil","dark","dmShips","animOff","accountLevel","seasonMax","seasonStart","levelPts","levelSince","simSec","spent","daily","expLog","alliance","alliances","ranking","profile","wallet","txs","officers","empireClass","vacation","prod","stats","referrals"];
const SAVE_LEVEL_KEYS = ["mm","mc","ds","sol","sm","sc","tk","rf","sy","lab","fus","nan","ter","silo","lb","ph","jg","en","cm","bl","es","cp","ap","lz","io","pl","im","hd","hy","gv"];
const SAVE_UNIT_KEYS = ["nc","ng","cz","ch","cr","bt","ac","bm","de","dr","rc","sp","co","sat","lm","ll","lg","gc","ci","cpl","cs","cg","mi"];
const SAVE_BUILD_KEYS = ["mm","mc","ds","sol","sm","sc","tk","rf","sy","lab","fus","nan","ter","silo","lb","ph","jg"];
const SAVE_PLANET_KEYS = ["name","coords","parent","moon","queue","queueExtra","shipQueue","res","lvl","fleet"];
// "spent" es un contador neto: al cancelar una construcción se resta el coste reembolsado.
const SAVE_SIGNED_KEYS = new Set(["amount","delta","spent"]);
const SAVE_NUMERIC_CAPS: Record<string, number> = {
  metal: 1e15, crystal: 1e15, deut: 1e15, token: 1e15, dark: 1e15,
  mm: 1e6, mc: 1e6, ds: 1e6, sol: 1e6, sm: 1e6, sc: 1e6, tk: 1e6,
  rf: 1e6, sy: 1e6, lab: 1e6, fus: 1e6, nan: 1e6, ter: 1e6, silo: 1e6,
  lb: 1e6, ph: 1e6, jg: 1e6, en: 1e6, cm: 1e6, bl: 1e6, es: 1e6,
  cp: 1e6, ap: 1e6, lz: 1e6, io: 1e6, pl: 1e6, im: 1e6, hd: 1e6, hy: 1e6, gv: 1e6,
  n: 1e12, wins: 1e12, mined: 1e15, spent: 1e15, pts: 1e15, rate: 1e12,
  start: 1e15, end: 1e15, total: 1e15, t: 1e15, endAt: 1e15, startAt: 1e15,
  g: 1e6, s: 1e6, active: 100, version: 1e9, day: 1e9, level: 1e6,
};
function saveRecord(v: unknown): v is Record<string, any> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}
function validateSaveTree(v: unknown, key = "", depth = 0): boolean {
  if (depth > 18) return false;
  const numericKeys = new Set(["v","token","dark","active","speed","vipUntil","accountLevel","seasonMax","seasonStart","levelPts","levelSince","simSec","spent","metal","crystal","deut","wins","mined","amount","delta","pts","rate","t","start","end","total","n","day","fortressNext","checked_at","price","qty","count","level"]);
  if (numericKeys.has(key) && v !== undefined && v !== null && typeof v !== "number") return false;
  if (typeof v === "number") {
    const cap = SAVE_NUMERIC_CAPS[key] ?? 1e15;
    return Number.isFinite(v) && Math.abs(v) <= cap && (v >= 0 || SAVE_SIGNED_KEYS.has(key));
  }
  if (v === null || typeof v === "string" || typeof v === "boolean") return typeof v !== "string" || v.length <= 20000;
  if (Array.isArray(v)) return v.length <= 10000 && v.every(x => validateSaveTree(x, key, depth + 1));
  if (!saveRecord(v)) return false;
  return Object.entries(v).every(([k, x]) => k.length <= 100 && validateSaveTree(x, k, depth + 1));
}
function capOfSave(level: number): number {
  const cap = 100000 + 50000 * Math.floor(Math.pow(1.6, level));
  return Number.isFinite(cap) ? Math.min(cap, 1e15) : 1e15;
}
function clipSaveResources(data: any): boolean {
  let normalized = false;
  for (const p of data.planets || []) {
    for (const k of ["metal","crystal","deut"]) {
      const storageKey = k === "metal" ? "sm" : k === "crystal" ? "sc" : "tk";
      const capacity = capOfSave(Number(p.lvl?.[storageKey] || 0));
      const current = Math.max(0, Number(p.res?.[k]) || 0);
      const clipped = Math.min(current, capacity);
      if (clipped !== p.res[k]) normalized = true;
      p.res[k] = clipped;
    }
  }
  return normalized;
}
export function saveBuildingCost(id: string, level: number): {metal:number; crystal:number; deut:number} {
  const c = BUILDING_COSTS[id];
  if (!c) return {metal:0, crystal:0, deut:0};
  // Igual que el cliente (costOf): cada coste se redondea por nivel y después se multiplica por 10 (edificios ×10).
  const f = Math.pow(c[3], level - 1);
  return {metal:Math.floor(c[0]*f)*10, crystal:Math.floor(c[1]*f)*10, deut:Math.floor(c[2]*f)*10};
}
export function saveLevelBuildSeconds(id: string, targetLevel: number, levels: any, vip = false): number {
  const c = BUILDING_COSTS[id];
  if (!c) return 0;
  const metal = levelCost(c[0], c[3], targetLevel);
  const crystal = levelCost(c[1], c[3], targetLevel);
  const base = (metal + crystal) / (2500 * (1 + (levels.rf || 0))) * 3600;
  return Math.max(5, Math.ceil(base * Math.pow(0.5, levels.nan || 0) * (1 - 0.02 * (levels.gv || 0)) / (vip ? 1.5 : 1)));
}
function saveResources(data: any): { metal: number; crystal: number; deuterium: number } {
  return (data.planets || []).reduce((sum: any, p: any) => ({
    metal: sum.metal + p.res.metal, crystal: sum.crystal + p.res.crystal, deuterium: sum.deuterium + p.res.deut,
  }), { metal: 0, crystal: 0, deuterium: 0 });
}
// Multiplicador de producción de minas (×3, decidido). Debe coincidir con el juego.
const MINE_PRODUCTION_MULTIPLIER = 3;
function maxSaveProduction(data: any): { metal: number; crystal: number; deuterium: number } {
  const pw = (n: number) => n * Math.pow(1.1, n);
  return (data.planets || []).reduce((sum: any, p: any) => {
    if (p.moon) return sum;
    const l = p.lvl;
    const bonus = 2.025 * MINE_PRODUCTION_MULTIPLIER; // alianza + clase + geólogo (35 %) y VIP (50 %), ×3 producción de minas
    return {
      metal: sum.metal + (30 + 30 * pw(l.mm)) * bonus,
      crystal: sum.crystal + (15 + 20 * pw(l.mc)) * bonus,
      // El consumo del reactor de fusión se descuenta del deuterio producido.
      deuterium: sum.deuterium + (12 * pw(l.ds)) * (1 + 0.05 * l.cm) * bonus - (10 * pw(l.fus)),
    };
  }, { metal: 0, crystal: 0, deuterium: 0 });
}
function stripAuthoritativeSaveFields(data: any): any {
  delete data.dark;
  delete data.token;
  delete data.dmShips;
  // Las ofertas de rivales eran simuladas: no se guardan ni se aceptan.
  if (data.market && typeof data.market === "object") data.market = { own: Array.isArray(data.market.own) ? data.market.own : [], rivals: [], lastUnit: data.market.lastUnit || {} };
  for (const p of data.planets || []) if (p.res) delete p.res.token;
  // Rivales, alianzas ajenas y mensajes de otros eran simulados: no se guardan ni se devuelven.
  data.ranking = { rivals: [] };
  if (Array.isArray(data.alliances)) {
    data.alliances = data.alliances
      .filter((a: any) => a && Array.isArray(a.members) && a.members.includes("Tú"))
      .map((a: any) => ({ ...a, members: ["Tú"] }));
  }
  if (data.alliance && typeof data.alliance === "object" && Array.isArray(data.alliance.msgs)) {
    data.alliance.msgs = data.alliance.msgs.filter((m: any) => m && m.author === "Tú");
  }
  return data;
}
function validateSaveStructure(data: any): string {
  if (!saveRecord(data)) return "La partida debe ser un objeto JSON.";
  const unknown = Object.keys(data).find(k => !SAVE_TOP_KEYS.includes(k));
  if (unknown) return "Campo de partida desconocido: " + unknown;
  if (data.v !== 2 || !Array.isArray(data.planets) || data.planets.length < 1 || data.planets.length > 20) return "Estructura de planetas no válida.";
  if (!Number.isInteger(data.active) || data.active < 0 || data.active >= data.planets.length) return "Planeta activo no válido.";
  if (data.speed !== 1) return "Velocidad de partida no válida.";
  if (data.expFlights !== undefined && (!Array.isArray(data.expFlights) || data.expFlights.length > 5)) return "Expediciones en camino no válidas.";
  if (data.resQueue !== undefined && (!Array.isArray(data.resQueue) || data.resQueue.length > 4)) return "Cola de investigación no válida.";
  const numericTopLevel = ["token","vipUntil","accountLevel","seasonMax","seasonStart","levelPts","levelSince","simSec","spent","active","speed"];
  for (const k of numericTopLevel) if (data[k] !== undefined && typeof data[k] !== "number") return "Tipo numérico incorrecto en " + k + ".";
  for (const p of data.planets) {
    if (!saveRecord(p) || Object.keys(p).some(k => !SAVE_PLANET_KEYS.includes(k))) return "Estructura de planeta no válida.";
    if (typeof p.coords !== "string" || !p.coords.trim()) return "Coordenadas de planeta no válidas.";
    if (!saveRecord(p.res) || !saveRecord(p.lvl) || !saveRecord(p.fleet)) return "Recursos, niveles o flota no válidos.";
    if (p.queue !== undefined && p.queue !== null && !saveRecord(p.queue)) return "Cola de construcción no válida.";
    if (p.queueExtra !== undefined && !Array.isArray(p.queueExtra)) return "Cola adicional no válida.";
    if (p.shipQueue !== undefined && !Array.isArray(p.shipQueue)) return "Cola de naves no válida.";
    if (p.parent !== undefined && typeof p.parent !== "string") return "Planeta padre no válido.";
    const buildingQueue = [p.queue, ...(p.queueExtra || [])].filter(Boolean);
    if (buildingQueue.length > 4 || (p.queueExtra || []).length > 3) return "Cola de construcción demasiado larga.";
    for (const q of buildingQueue) {
      if (!saveRecord(q) || typeof q.id !== "string" || !SAVE_BUILD_KEYS.includes(q.id)
        || typeof q.end !== "number" || typeof q.total !== "number"
        || (q.darkSpendId !== undefined && q.darkSpendId !== null && (!Number.isInteger(q.darkSpendId) || q.darkSpendId <= 0))) return "Elemento de cola no válido.";
    }
    if (p.shipQueue && (p.shipQueue.length > 1000 || p.shipQueue.some((q: any) => !saveRecord(q)
      || typeof q.id !== "string" || !SAVE_UNIT_KEYS.includes(q.id) || !Number.isInteger(q.n) || q.n < 1
      || typeof q.start !== "number" || typeof q.end !== "number" || typeof q.total !== "number"))) return "Orden de astillero no válida.";
    if (Object.keys(p.res).some(k => !["metal","crystal","deut","token"].includes(k))) return "Recurso desconocido.";
    if (Object.keys(p.lvl).some(k => !SAVE_LEVEL_KEYS.includes(k))) return "Nivel desconocido.";
    if (Object.keys(p.fleet).some(k => !SAVE_UNIT_KEYS.includes(k))) return "Unidad desconocida.";
    if (typeof p.moon !== "boolean" || typeof p.name !== "string" || typeof p.coords !== "string") return "Identidad del planeta no válida.";
    for (const k of ["metal","crystal","deut"]) if (typeof p.res[k] !== "number") return "Recurso con tipo incorrecto: " + k;
    for (const k of SAVE_LEVEL_KEYS) if (typeof p.lvl[k] !== "number") return "Falta un nivel o su tipo no es numérico: " + k + ".";
    for (const k of SAVE_UNIT_KEYS) if (typeof p.fleet[k] !== "number") return "Falta una unidad o su tipo no es numérico: " + k + ".";
  }
  const expectedTypes: Record<string,string[]> = {
    planets:["array"], moves:["array"], inbox:["array"], market:["object"], galaxy:["object"],
    debris:["object"], dmShips:["object"], daily:["object"], expLog:["array"], alliances:["array"],
    wallet:["object"], txs:["array"], officers:["object"], prod:["object"], stats:["object"], referrals:["array"],
    alliance:["object","null"], ranking:["object","null"], profile:["object","null"], empireClass:["string","null"],
    navCollapsed:["boolean"], animOff:["boolean"], vacation:["boolean"],
  };
  for (const [k, types] of Object.entries(expectedTypes)) {
    if (data[k] === undefined) continue;
    const type = data[k] === null ? "null" : Array.isArray(data[k]) ? "array" : typeof data[k];
    if (!types.includes(type)) return "Tipo de dato incorrecto en " + k + ".";
  }
  if (data.prod !== undefined && Object.entries(data.prod).some(([k,v]) => !["mm","mc","ds","sol","fus"].includes(k) || typeof v !== "number" || v < 0 || v > 100)) return "Porcentajes de producción no válidos.";
  if (data.officers !== undefined) {
    if (Object.keys(data.officers).some(k => !["geo","eng","adm","tec"].includes(k))) return "Oficial desconocido.";
    for (const [k,v] of Object.entries(data.officers)) if ((k === "adm" || k === "tec") ? typeof v !== "boolean" : typeof v !== "number") return "Estado de oficial no válido.";
  }
  if (data.wallet !== undefined && (Object.keys(data.wallet).some(k => k !== "address") || typeof data.wallet.address !== "string")) return "Wallet no válida.";
  if (data.stats !== undefined && (Object.keys(data.stats).some(k => !["wins","mined"].includes(k)) || typeof data.stats.wins !== "number" || typeof data.stats.mined !== "number")) return "Estadísticas no válidas.";
  for (const p of data.planets) {
    for (const k of SAVE_LEVEL_KEYS) if (!Number.isInteger(p.lvl[k]) || p.lvl[k] < 0) return "Los niveles deben ser enteros no negativos.";
    for (const k of SAVE_UNIT_KEYS) if (!Number.isInteger(p.fleet[k]) || p.fleet[k] < 0) return "Las unidades deben ser enteros no negativos.";
  }
  if (!validateSaveTree(data)) return "La partida contiene valores numéricos o estructuras no válidos.";
  for (const p of data.planets) {
    const keys = p.moon ? ["lb","rf","sy","ph","jg"] : ["mm","mc","ds","sol","sm","sc","tk","rf","sy","lab","fus","nan","ter","silo"];
    const used = keys.reduce((n: number, k: string) => n + p.lvl[k], 0);
    const fields = p.moon ? 1 + 3 * p.lvl.lb : 163 + 5 * p.lvl.ter;
    if (used > fields) return "El planeta supera sus campos de construcción.";
  }
  const planetIds = data.planets.map((p: any) => saveCheckPlanetId(p));
  if (planetIds.some((id: string) => id.startsWith("|")) || new Set(planetIds).size !== planetIds.length) return "Identificadores de planeta no válidos o duplicados.";
  return "";
}
async function rejectSave(db: DB, userId: string, reason: string, status = 409): Promise<Response> {
  await db.prepare("INSERT INTO save_rejects (user_id, reason, created_at) VALUES (?, ?, ?)")
    .bind(userId, reason.slice(0, 240), now()).run();
  return json({ error: reason, rejected: true }, status);
}
function firstSaveIsFresh(data: any): boolean {
  if (data.planets.length !== 1) return false;
  const p = data.planets[0];
  if (p.moon || p.queue || (p.queueExtra && p.queueExtra.length) || (p.shipQueue && p.shipQueue.length)) return false;
  const expected = { mm: 1, mc: 1, sol: 1 };
  if (Object.entries(expected).some(([k,v]) => p.lvl[k] !== v)) return false;
  if (SAVE_LEVEL_KEYS.some(k => !(k in expected) && p.lvl[k] !== 0)) return false;
  if (SAVE_UNIT_KEYS.some(k => p.fleet[k] !== 0)) return false;
  return p.res.metal === 500 && p.res.crystal === 300 && p.res.deut === 0;
}
// Investigación del imperio: tiempo fijo en nivel 1 (minutos); cada nivel nuevo tarda 1,5 veces más (decidido).
const RESEARCH_IDS = ["en","cm","bl","es","cp","ap","lz","io","pl","im","hd","hy","gv"];
const RESEARCH_BASE_MIN: Record<string, number> = { en:10, cm:10, bl:15, es:10, cp:12, ap:60, lz:15, io:25, pl:60, im:30, hd:45, hy:90, gv:120 };
// Coste de investigación de un nivel, igual que costOf() del cliente (×10).
export function researchCostFor(id: string, target: number): {metal:number; crystal:number; deut:number} | null {
  const c = RESEARCH_COSTS[id];
  if (!c) return null;
  return {metal: levelCost(c[0], c[3], target), crystal: levelCost(c[1], c[3], target), deut: levelCost(c[2], c[3], target)};
}
const RESEARCH_TOLERANCE_SECONDS = 60;
export function researchSeconds(id: string, target: number): number {
  return Math.round(RESEARCH_BASE_MIN[id] * 60 * Math.pow(1.5, target - 1));
}
function researchQueueKey(id: string, target: number): string {
  return `r:${id}:${target}`;
}

// ===== Integridad de materia oscura =====
// Un gasto de materia oscura es el recibo de UNA mejora concreta:
//   edificio:      "Mejora · <id> nivel <N> · planeta <índice>"
//   investigación: "Mejora · <id> nivel <N>"
// Importe: 10 × (N − 5) desde el nivel 6. Un recibo sirve a una sola cola y solo una vez.
// Reglas de servidor:
//  1. Un recibo válido es el único que permite encolar, completar o acelerar una mejora de nivel ≥ 6.
//  2. Solo el servidor reembolsa, y siempre en la misma escritura D1 que deja sin uso el recibo:
//     al quitar el elemento de la cola sin completarlo, al rechazarse un guardado que lo contenía,
//     o por petición del propio jugador si el recibo ya no está en su partida guardada.
//  3. Un recibo reembolsado no vuelve a aceptarse; UNIQUE(refund_of) impide un segundo reembolso.
//  4. Un elemento de cola cuyo recibo no sea válido nunca se completa: el cron lo retira.
const DARK_RECEIPT_REASON = /^Mejora · ([a-z]{2,3}) nivel (\d+)(?: · planeta (\d+))?$/;
const DARK_FREE_LEVELS = 5;
function darkCostForTarget(target: number): number {
  return target > DARK_FREE_LEVELS ? 10 * (target - DARK_FREE_LEVELS) : 0;
}
function darkReasonFor(id: string, target: number, planet?: number): string {
  return `Mejora · ${id} nivel ${target}` + (planet === undefined ? "" : ` · planeta ${planet}`);
}
type DarkReceipt = { state: "valid" | "refunded" | "missing" | "mismatch"; id?: string | undefined; target?: number | undefined; planet?: number | undefined };
type DarkRefund = { spendId: number; amount: number; reason: string };

async function darkReceipt(db: DB, userId: string, spendId: number): Promise<DarkReceipt> {
  if (!Number.isInteger(spendId) || spendId <= 0) return { state: "missing" };
  const row = await db.prepare(
    "SELECT m.delta, m.reason, (SELECT r.id FROM dark_moves r WHERE r.refund_of = m.id) AS refund_id FROM dark_moves m WHERE m.id = ? AND m.user_id = ? AND m.delta < 0",
  ).bind(spendId, userId).first<{ delta: number; reason: string; refund_id: number | null }>();
  if (!row) return { state: "missing" };
  const match = DARK_RECEIPT_REASON.exec(String(row.reason));
  if (!match) return { state: "mismatch" };
  const id = String(match[1]);
  const target = Number(match[2]);
  const planet = match[3] === undefined ? undefined : Number(match[3]);
  const isBuild = SAVE_BUILD_KEYS.includes(id);
  const isResearch = RESEARCH_IDS.includes(id);
  const cost = darkCostForTarget(target);
  const shapeOk = (isBuild && planet !== undefined && planet < 20) || (isResearch && planet === undefined);
  if (!shapeOk || cost <= 0 || Math.abs(Number(row.delta) + cost) > 1e-6) return { state: "mismatch", id, target, planet };
  return { state: row.refund_id != null ? "refunded" : "valid", id, target, planet };
}

// Gastos de materia oscura que referencian las colas de una partida.
function queueDarkSpendIds(game: any): number[] {
  const ids: number[] = [];
  for (const p of game?.planets || []) {
    for (const q of [p?.queue, ...(p?.queueExtra || [])]) if (q && Number.isInteger(q.darkSpendId)) ids.push(q.darkSpendId);
  }
  for (const q of game?.resQueue || []) if (q && Number.isInteger(q.darkSpendId)) ids.push(q.darkSpendId);
  return ids;
}
function newDarkSpendIds(previous: any, next: any): number[] {
  const before = new Set(queueDarkSpendIds(previous));
  return queueDarkSpendIds(next).filter((id) => !before.has(id));
}
// ¿La mejora del recibo ya se completó en esa partida?
function darkConsumed(game: any, r: DarkReceipt): boolean {
  if (r.planet !== undefined) return (Number(game?.planets?.[r.planet]?.lvl?.[r.id as string]) || 0) >= Number(r.target);
  return maxResearchLevel(game?.planets || [], r.id as string) >= Number(r.target);
}

// Sentencias D1 de reembolso. Van en la misma batch que la escritura de partida que las motiva:
// solo se aplican si la partida sigue en la versión esperada (guard), y el UNIQUE de refund_of
// hace fallar la batch entera si el recibo ya se reembolsó.
function darkRefundStatements(db: DB, userId: string, refunds: DarkRefund[], guard: { version: number; data?: string }): BoundStmt[] {
  const guardSql = guard.data === undefined
    ? "EXISTS (SELECT 1 FROM saves WHERE user_id = ? AND version = ?)"
    : "EXISTS (SELECT 1 FROM saves WHERE user_id = ? AND version = ? AND data = ?)";
  const guardArgs = guard.data === undefined ? [userId, guard.version] : [userId, guard.version, guard.data];
  const at = now();
  const stmts: BoundStmt[] = [];
  for (const r of refunds) {
    stmts.push(db.prepare(`INSERT INTO dark_moves (user_id, delta, reason, balance_after, created_at, refund_of) SELECT ?, ?, ?, 0, ?, ? WHERE ${guardSql}`)
      .bind(userId, r.amount, r.reason, at, r.spendId, ...guardArgs));
    stmts.push(db.prepare(`UPDATE wallets SET dark = ROUND(dark + ?, 6), updated_at = ? WHERE user_id = ? AND ${guardSql}`)
      .bind(r.amount, at, userId, ...guardArgs));
    stmts.push(db.prepare("UPDATE dark_moves SET balance_after = (SELECT dark FROM wallets WHERE user_id = ?) WHERE refund_of = ? AND user_id = ?")
      .bind(userId, r.spendId, userId));
  }
  return stmts;
}

// Reembolsa los gastos indicados si siguen sin uso en la partida guardada.
// strict = true: devuelve el motivo del primer gasto que no se puede reembolsar (petición del jugador).
// strict = false: omite los que no proceden (recuperación tras un guardado rechazado).
async function releaseDarkSpends(db: DB, userId: string, spendIds: number[], strict: boolean): Promise<{ status: number; error?: string; refunded: number; dark: number }> {
  const balance = async () => (await db.prepare("SELECT dark FROM wallets WHERE user_id = ?").bind(userId).first<{ dark: number }>())?.dark ?? 0;
  const saved = await db.prepare("SELECT data, version FROM saves WHERE user_id = ?").bind(userId).first<{ data: string; version: number }>();
  if (!saved) return { status: 409, error: "No hay partida guardada.", refunded: 0, dark: await balance() };
  let game: any;
  try { game = JSON.parse(saved.data); } catch { return { status: 409, error: "La partida guardada no es válida.", refunded: 0, dark: await balance() }; }
  const inQueue = new Set(queueDarkSpendIds(game));
  const refunds: DarkRefund[] = [];
  for (const spendId of spendIds) {
    const r = await darkReceipt(db, userId, spendId);
    let problem = "";
    let status = 409;
    if (r.state === "missing") { problem = "Gasto no encontrado"; status = 404; }
    else if (r.state === "mismatch") { problem = "Este gasto no admite reembolso"; status = 403; }
    else if (inQueue.has(spendId)) problem = "La construcción sigue en cola en el servidor. Cancélala desde la partida.";
    else if (r.state === "refunded") problem = "Este gasto ya fue reembolsado";
    else if (darkConsumed(game, r)) problem = "La construcción ya se completó; no hay nada que reembolsar.";
    if (problem) {
      if (strict) return { status, error: problem, refunded: 0, dark: await balance() };
      continue;
    }
    refunds.push({ spendId, amount: darkCostForTarget(r.target as number), reason: "Reembolso · " + darkReasonFor(r.id as string, r.target as number, r.planet) });
  }
  if (!refunds.length) return { status: 200, refunded: 0, dark: await balance() };
  await ensureWallet(db, userId);
  let results: Array<{ meta?: { changes?: number } }>;
  try {
    results = await db.batch(darkRefundStatements(db, userId, refunds, { version: saved.version }));
  } catch (error) {
    console.error("releaseDarkSpends", error);
    return { status: 409, error: "Conflicto al reembolsar la materia oscura. Inténtalo de nuevo.", refunded: 0, dark: await balance() };
  }
  const inserted = results.filter((_, idx) => idx % 3 === 0).reduce((sum, x) => sum + (x.meta?.changes || 0), 0);
  if (inserted !== refunds.length) {
    return { status: 409, error: "La partida cambió mientras se reembolsaba. Actualiza e inténtalo de nuevo.", refunded: 0, dark: await balance() };
  }
  return { status: 200, refunded: refunds.length, dark: await balance() };
}

// Tras un guardado rechazado, los recibos nuevos que no llegaron a la partida guardada se devuelven.
async function releaseRejectedDarkSpends(request: Request, db: DB): Promise<void> {
  const user = await currentUser(request, db);
  if (!user) return;
  const body = await readJson(request);
  const data = typeof body?.["data"] === "string" ? String(body["data"]) : "";
  if (!data || data.length > MAX_SAVE_CHARS) return;
  let parsed: any;
  try { parsed = JSON.parse(data); } catch { return; }
  const ids = queueDarkSpendIds(parsed);
  if (ids.length) await releaseDarkSpends(db, user.id, ids, false);
}

// Acelerar exige que el elemento activo tenga su recibo válido, antes de cobrar 1 materia oscura.
async function activeQueueReceiptError(db: DB, userId: string, item: any, target: number, planet: number | null): Promise<string> {
  const cost = darkCostForTarget(target);
  const invalid = "La construcción no tiene un gasto de materia oscura válido; no se aceleró.";
  if (item?.darkSpendId == null) return cost > 0 ? invalid : "";
  if (cost <= 0) return invalid;
  const r = await darkReceipt(db, userId, item.darkSpendId);
  if (r.state !== "valid" || r.id !== item.id || r.target !== target || r.planet !== (planet === null ? undefined : planet)) return invalid;
  return "";
}

// El cron nunca completa una mejora sin recibo válido. Retira los elementos inválidos y devuelve
// sus recursos al planeta (la materia oscura ya se devolvió con su recibo, o nunca se gastó).
async function purgeInvalidDarkQueue(db: DB, userId: string, data: any, clocks: Map<string, number>, at: number): Promise<boolean> {
  let changed = false;
  const credit = (p: any, cost: { metal: number; crystal: number; deut: number }) => {
    p.res = p.res || { metal: 0, crystal: 0, deut: 0 };
    p.res.metal = Math.min(capOfSave(Number(p.lvl?.sm) || 0), (Number(p.res.metal) || 0) + cost.metal);
    p.res.crystal = Math.min(capOfSave(Number(p.lvl?.sc) || 0), (Number(p.res.crystal) || 0) + cost.crystal);
    p.res.deut = Math.min(capOfSave(Number(p.lvl?.tk) || 0), (Number(p.res.deut) || 0) + cost.deut);
  };
  for (let i = 0; i < (data.planets || []).length; i++) {
    const p = data.planets[i];
    const items: any[] = [p.queue, ...(p.queueExtra || [])].filter(Boolean);
    if (!items.length) continue;
    const levels: Record<string, number> = { ...(p.lvl || {}) };
    const kept: any[] = [];
    let dropped = false;
    for (const q of items) {
      const target = (levels[q.id] || 0) + 1;
      const cost = darkCostForTarget(target);
      let ok: boolean;
      if (q.darkSpendId == null) ok = cost === 0 && SAVE_BUILD_KEYS.includes(q.id);
      else {
        const r = await darkReceipt(db, userId, q.darkSpendId);
        ok = cost > 0 && r.state === "valid" && r.id === q.id && r.target === target && r.planet === i;
      }
      if (ok) { kept.push(q); levels[q.id] = target; continue; }
      dropped = true;
      if (SAVE_BUILD_KEYS.includes(q.id)) credit(p, saveBuildingCost(q.id, target));
    }
    if (!dropped) continue;
    const oldHead = p.queue;
    p.queue = kept[0] || null;
    if (kept.length > 1) p.queueExtra = kept.slice(1); else delete p.queueExtra;
    if (p.queue !== oldHead) {
      if (p.queue) clocks.set("b:" + i, at); else clocks.delete("b:" + i);
    }
    changed = true;
  }
  const rq: any[] = Array.isArray(data.resQueue) ? data.resQueue : [];
  const keptR: any[] = [];
  let researchDropped = false;
  for (const q of rq) {
    if (!q) continue;
    const target = Number(q.target);
    const cost = darkCostForTarget(target);
    let ok: boolean;
    if (q.darkSpendId == null) ok = cost === 0 && RESEARCH_IDS.includes(q.id);
    else {
      const r = await darkReceipt(db, userId, q.darkSpendId);
      ok = cost > 0 && r.state === "valid" && r.id === q.id && r.target === target && r.planet === undefined;
    }
    if (ok) { keptR.push(q); continue; }
    researchDropped = true;
    clocks.delete(researchQueueKey(q.id, target));
    const rc = researchCostFor(q.id, target);
    const planet = data.planets?.[Math.max(0, Math.min((data.planets?.length || 1) - 1, Number(data.active) || 0))];
    if (rc && planet) credit(planet, rc);
  }
  if (researchDropped) {
    if (keptR[0] && keptR[0] !== rq[0]) clocks.set(researchQueueKey(keptR[0].id, Number(keptR[0].target)), at);
    data.resQueue = keptR;
    changed = true;
  }
  return changed;
}
export const SAVE_SHIP_COSTS = SHIP_COSTS;
function validateGrowth(previous: any, next: any, elapsed: number): string {
  const oldPlanets = previous.planets || [];
  if (next.planets.length < oldPlanets.length) return "No se permite eliminar planetas desde el guardado.";
  const newColonies = next.planets.slice(oldPlanets.length).filter((p: any) => !p.moon);
  const oldColonizers = oldPlanets.reduce((n: number, p: any) => n + (p.fleet.co || 0), 0);
  const newColonizers = next.planets.reduce((n: number, p: any) => n + (p.fleet.co || 0), 0);
  if (newColonies.length > oldColonizers - newColonizers) return "Colonia nueva sin consumir una nave colonizadora.";
  const moonParents = next.planets.filter((p: any) => p.moon).map((p: any) => p.parent);
  if (new Set(moonParents).size !== moonParents.length) return "Solo puede existir una luna por planeta.";
  for (const p of next.planets.slice(oldPlanets.length)) {
    if (Object.values(p.fleet).some((n: any) => n > 0)) return "Un planeta nuevo no puede traer flota.";
    if (p.moon) {
      if (p.res.metal !== 0 || p.res.crystal !== 0 || p.res.deut !== 0) return "Una luna nueva debe comenzar sin recursos.";
      if (["lb","rf","sy","ph","jg"].some(k => p.lvl[k] !== 0)) return "Una luna nueva no puede traer edificios.";
      const parent = oldPlanets.find((x: any) => x.coords === p.parent && !x.moon);
      if (!parent || ["en","cm","bl","es","cp","ap","lz","io","pl","im","hd","hy","gv"].some(k => p.lvl[k] > (parent.lvl[k] || 0))) return "Investigación de luna no válida.";
    } else {
      if (p.res.metal !== 500 || p.res.crystal !== 300 || p.res.deut !== 0) return "Los recursos iniciales de la colonia no son válidos.";
      if (SAVE_LEVEL_KEYS.some(k => !["mm","mc","sol"].includes(k) && !["en","cm","bl","es","cp","ap","lz","io","pl","im","hd","hy","gv"].includes(k) && p.lvl[k] !== 0)) return "Edificios iniciales de colonia no válidos.";
      if (p.lvl.mm !== 1 || p.lvl.mc !== 1 || p.lvl.sol !== 1) return "Edificios iniciales de colonia no válidos.";
      for (const k of ["en","cm","bl","es","cp","ap","lz","io","pl","im","hd","hy","gv"]) {
        const maxResearch = oldPlanets.reduce((m: number, x: any) => Math.max(m, x.lvl[k] || 0), 0);
        if (p.lvl[k] > maxResearch) return "Investigación heredada de colonia no válida.";
      }
    }
  }
  const shipCosts = SAVE_SHIP_COSTS;
  const resources = ["metal","crystal","deut"] as const;
  const spend = next.planets.map(() => ({metal:0, crystal:0, deut:0}));
  const refunds = next.planets.map(() => ({metal:0, crystal:0, deut:0}));
  const add = (target: any, cost: {metal:number; crystal:number; deut:number}, qty = 1) => {
    target.metal += cost.metal * qty; target.crystal += cost.crystal * qty; target.deut += cost.deut * qty;
  };
  // Las investigaciones son del imperio, pero su coste se descuenta del planeta activo que las encola.
  const queuedBefore = new Set((previous.resQueue || []).map((x: any) => `${x.id}:${x.target}`));
  const researchPlanet = Math.max(0, Math.min(next.planets.length - 1, Number.isInteger(next.active) ? next.active : 0));
  for (const item of (next.resQueue || [])) {
    if (queuedBefore.has(`${item.id}:${item.target}`)) continue;
    const rc = researchCostFor(item.id, Number(item.target));
    if (!rc) continue;
    add(spend[researchPlanet], rc);
  }
  for (let i = 0; i < next.planets.length; i++) {
    const p = next.planets[i], old = oldPlanets[i];
    if (!old || p.moon) continue;
    const oldBuild = [old.queue, ...(old.queueExtra || [])].filter(Boolean);
    const newBuild = [p.queue, ...(p.queueExtra || [])].filter(Boolean);
    const buildKey = (q: any) => q.id + "|" + (q.darkSpendId ?? "");
    const oldBuildKeys = oldBuild.map(buildKey), newBuildKeys = newBuild.map(buildKey);
    for (const q of newBuild) if (!oldBuildKeys.includes(buildKey(q))) add(spend[i], saveBuildingCost(q.id, (p.lvl[q.id] || 0) + 1));
    for (const q of oldBuild) {
      if (newBuildKeys.includes(buildKey(q)) || (p.lvl[q.id] || 0) > (old.lvl[q.id] || 0)) continue;
      add(refunds[i], saveBuildingCost(q.id, (old.lvl[q.id] || 0) + 1));
    }
    const oldShips = old.shipQueue || [], newShips = p.shipQueue || [];
    const shipKey = (q: any) => q.id + "|" + q.n + "|" + q.total;
    const oldShipCounts = new Map<string,number>(), newShipCounts = new Map<string,number>();
    for (const q of oldShips) oldShipCounts.set(shipKey(q), (oldShipCounts.get(shipKey(q)) || 0) + 1);
    for (const q of newShips) newShipCounts.set(shipKey(q), (newShipCounts.get(shipKey(q)) || 0) + 1);
    const shipKeys = new Set([...oldShipCounts.keys(), ...newShipCounts.keys()]);
    for (const key of shipKeys) {
      const delta = (newShipCounts.get(key) || 0) - (oldShipCounts.get(key) || 0);
      const sample = newShips.find((q: any) => shipKey(q) === key) || oldShips.find((q: any) => shipKey(q) === key);
      if (!sample || delta === 0) continue;
      const c = shipCosts[sample.id] || [0,0,0];
      if (delta > 0) add(spend[i], {metal:c[0], crystal:c[1], deut:c[2]}, sample.n * delta);
    }
    const fleetIncrease: Record<string,number> = {};
    for (const id of SAVE_UNIT_KEYS) fleetIncrease[id] = Math.max(0, (p.fleet[id] || 0) - (old.fleet[id] || 0));
    for (const key of shipKeys) {
      const removed = (oldShipCounts.get(key) || 0) - (newShipCounts.get(key) || 0);
      if (removed <= 0) continue;
      const sample = oldShips.find((q: any) => shipKey(q) === key);
      if (!sample) continue;
      const c = shipCosts[sample.id] || [0,0,0];
      for (let n = 0; n < removed; n++) {
        if ((fleetIncrease[sample.id] || 0) >= sample.n) fleetIncrease[sample.id] -= sample.n;
        else add(refunds[i], {metal:c[0], crystal:c[1], deut:c[2]}, sample.n);
      }
    }
  }
  const pw = (n: number) => n * Math.pow(1.1, n);
  for (let i = 0; i < next.planets.length; i++) {
    const p = next.planets[i], old = oldPlanets[i];
    if (!old || p.moon) continue;
    const l = p.lvl;
    const bonus = 2.025 * MINE_PRODUCTION_MULTIPLIER;
    const production = {
      metal:(30 + 30 * pw(l.mm)) * bonus,
      crystal:(15 + 20 * pw(l.mc)) * bonus,
      deut:(12 * pw(l.ds)) * (1 + 0.05 * l.cm) * bonus - (10 * pw(l.fus)),
    };
    const oldStock = {metal:old.res.metal, crystal:old.res.crystal, deut:old.res.deut};
    for (const resource of resources) {
      const allowed = oldStock[resource] + Math.max(0, production[resource]) * elapsed / 3600 * 3 + refunds[i][resource];
      if (!Number.isFinite(spend[i][resource]) || spend[i][resource] > allowed + 1) {
        return "El gasto supera los recursos disponibles en el planeta donde se realiza la construcción.";
      }
    }
  }
  return "";
}
export const SHIP_MIN_UNIT_SECONDS=900;   // 15 min por unidad, como mínimo
export const SHIP_MAX_UNIT_SECONDS=3600;  // 1 h por unidad, como máximo
export function serverShipBuildSeconds(id:string,quantity:number,levels:any,vip:boolean):number{
 const cost=SHIP_COSTS[id];if(!cost)return 0;
 const unit=(cost[0]+cost[1])/(.7*(1+.5*(Math.max(1,Number(levels?.sy)||1)-1)));
 return Math.min(SHIP_MAX_UNIT_SECONDS,Math.max(SHIP_MIN_UNIT_SECONDS,Math.round(unit/(vip?1.5:1))))*quantity;
}
async function validateBuildQueue(db:DB,userId:string,previous:any,next:any):Promise<string>{
 const vip=(await vipUntilFor(db,userId))>Date.now();
 for(let i=0;i<(next.planets||[]).length;i++){
  const prior=previous.planets?.[i],old=prior||{queue:null,queueExtra:[]},p=next.planets[i];
  if(!prior&&(p.queue||(p.queueExtra||[]).length))return "Guarda la nueva colonia antes de iniciar construcciones.";
  const oldItems=[old.queue,...(old.queueExtra||[])].filter(Boolean),newItems=[p.queue,...(p.queueExtra||[])].filter(Boolean);
  const same=(a:any,b:any)=>String(a.id)+"|"+String(a.total)+"|"+String(a.darkSpendId||"")===String(b.id)+"|"+String(b.total)+"|"+String(b.darkSpendId||"");
  const levels={...(p.lvl||{})};let oldCursor=0,appending=false;
  for(const q of newItems){
   let found=-1;for(let j=oldCursor;j<oldItems.length;j++)if(same(oldItems[j],q)){found=j;break;}
   if(found>=0&&!appending)oldCursor=found+1;
   else{
    if(oldItems.some((item:any)=>same(item,q)))return "No se permite reordenar construcciones que ya están en cola.";
    appending=true;const expected=saveLevelBuildSeconds(q.id,(Number(levels[q.id])||0)+1,levels,vip);
    if(!expected||!Number.isFinite(Number(q.total))||Math.abs(Number(q.total)-expected)>1)return "El tiempo de construcción no coincide con el cálculo del servidor.";
   }
   levels[q.id]=(Number(levels[q.id])||0)+1;
  }
 }
 return "";
}
async function validateShipQueue(db:DB,userId:string,previous:any,next:any):Promise<string>{
 const vip=(await vipUntilFor(db,userId))>Date.now();
 for(let i=0;i<(next.planets||[]).length;i++){
  const prior=previous.planets?.[i],old=prior||{shipQueue:[]},p=next.planets[i];
  if(!prior&&(p.shipQueue||[]).length)return "Guarda la nueva colonia antes de iniciar fabricación.";
  const oldQueue=old.shipQueue||[],newQueue=p.shipQueue||[],same=(a:any,b:any)=>String(a.id)+"|"+String(a.n)+"|"+String(a.total)===String(b.id)+"|"+String(b.n)+"|"+String(b.total);
  let oldCursor=0,appending=false;
  for(const q of newQueue){
   let found=-1;for(let j=oldCursor;j<oldQueue.length;j++)if(same(oldQueue[j],q)){found=j;break;}
   if(found>=0&&!appending)oldCursor=found+1;
   else{
    if(oldQueue.some((item:any)=>same(item,q)))return "No se permite reordenar órdenes de fabricación que ya están en cola.";
    appending=true;const expected=serverShipBuildSeconds(q.id,q.n,p.lvl,vip);
    if(!expected||!Number.isFinite(Number(q.total))||Math.abs(Number(q.total)-expected)>1)return "El tiempo de fabricación de naves o defensas no coincide con el cálculo del servidor.";
   }
  }
 }
 return "";
}
async function validateTimedGrowth(db: DB, userId: string, previous: any, next: any, currentTime: number): Promise<string> {
  for (let i = 0; i < next.planets.length; i++) {
    const p = next.planets[i], old = previous.planets[i];
    if (!old) continue;
    const buildKeys = p.moon ? ["lb","rf","sy","ph","jg"] : ["mm","mc","ds","sol","sm","sc","tk","rf","sy","lab","fus","nan","ter","silo"];
    const changedBuildings = buildKeys.filter(id => p.lvl[id] > (old.lvl[id] || 0));
    if (changedBuildings.length) {
      if (changedBuildings.length !== 1 || !old.queue || old.queue.id !== changedBuildings[0]
        || p.lvl[changedBuildings[0]] !== (old.lvl[changedBuildings[0]] || 0) + 1) return "Aumento de edificios sin una cola de construcción válida.";
      const row = await db.prepare("SELECT started_at FROM save_queue_checks WHERE user_id = ? AND queue_key = ?")
        .bind(userId, "b:" + i).first<{started_at:number}>();
      if (!row) return "No existe reloj de servidor para la construcción.";
      const seconds = Math.max(1,Number(old.queue.total)||saveLevelBuildSeconds(changedBuildings[0],p.lvl[changedBuildings[0]],old.lvl));
      if (seconds > Math.max(0, currentTime - row.started_at)) return "Construcción completada antes del tiempo permitido por el servidor.";
    }

  }
  return "";
}
function saveCheckPlanetId(p: any): string {
  return String(p.coords || "") + "|" + (p.moon ? "moon" : "planet");
}
async function syncSaveCheckMaxShips(db:DB,userId:string,data:any,at:number):Promise<void>{
 for(const p of data.planets||[]){
  const pid=saveCheckPlanetId(p),row=await db.prepare("SELECT max_ships FROM save_checks WHERE user_id=? AND planet_id=?").bind(userId,pid).first<{max_ships:string}>();
  let historical:Record<string,number>={};try{historical=JSON.parse(row?.max_ships||"{}");}catch{}
  for(const id of SAVE_UNIT_KEYS)historical[id]=Math.max(Number(historical[id])||0,Number(p.fleet?.[id])||0);
  await db.prepare("INSERT INTO save_checks(user_id,planet_id,metal,crystal,deuterium,max_ships,checked_at) VALUES(?,?,?,?,?,?,?) ON CONFLICT(user_id,planet_id) DO UPDATE SET metal=excluded.metal,crystal=excluded.crystal,deuterium=excluded.deuterium,max_ships=excluded.max_ships,checked_at=excluded.checked_at").bind(userId,pid,p.res.metal,p.res.crystal,p.res.deut,JSON.stringify(historical),at).run();
 }
}
// Cola de investigación del imperio. Valida que cada nivel nuevo tenga su reloj cumplido.
async function validateResearch(db: DB, userId: string, previous: any, next: any, currentTime: number): Promise<string> {
  const prevQ: any[] = Array.isArray(previous.resQueue) ? previous.resQueue : [];
  const nextQ: any[] = Array.isArray(next.resQueue) ? next.resQueue : [];
  const vipOn = (await vipUntilFor(db, userId)) > Date.now();
  if (nextQ.length > (vipOn ? 4 : 1)) return "La cola de investigación está llena.";
  for (const item of nextQ) {
    if (!item || typeof item.id !== "string" || !RESEARCH_IDS.includes(item.id) || !Number.isInteger(item.target) || item.target < 1 || item.target > 100) {
      return "Investigación en cola no válida.";
    }
  }
  // La materia oscura de las investigaciones se valida en validateDarkProgression.
  for (const item of nextQ) {
    if (prevQ.some((x: any) => x && x.id === item.id && x.target === item.target)) continue;
    const base = maxResearchLevel(previous.planets || [], item.id);
    const queuedBefore = nextQ.filter((x: any) => x && x.id === item.id && x.target < item.target).length;
    if (item.target !== base + queuedBefore + 1) return "Orden de la cola de investigación no válido.";
  }
  for (const id of RESEARCH_IDS) {
    const before = maxResearchLevel(previous.planets || [], id);
    const after = maxResearchLevel(next.planets || [], id);
    if (after < before) return "Los niveles no pueden disminuir.";
    for (let level = before + 1; level <= after; level++) {
      if (!prevQ.some((x: any) => x && x.id === id && x.target === level)) return "Investigación sin cola válida.";
      const row = await db.prepare("SELECT started_at FROM save_queue_checks WHERE user_id = ? AND queue_key = ?")
        .bind(userId, researchQueueKey(id, level)).first<{ started_at: number }>();
      if (!row) return "No existe reloj de servidor para la investigación.";
      if (researchSeconds(id, level) > Math.max(0, currentTime - row.started_at) + RESEARCH_TOLERANCE_SECONDS) {
        return "Investigación completada antes del tiempo permitido por el servidor.";
      }
    }
  }
  return "";
}

// Guarda el reloj de cada investigación nueva (empieza cuando termina la anterior) y borra los que ya no están.
async function syncResearchQueue(db: DB, userId: string, previous: any, next: any, currentTime: number): Promise<void> {
  const prevQ: any[] = Array.isArray(previous.resQueue) ? previous.resQueue : [];
  const nextQ: any[] = Array.isArray(next.resQueue) ? next.resQueue : [];
  const keep = new Set(nextQ.map((x: any) => researchQueueKey(x.id, x.target)));
  for (const item of prevQ) {
    const key = researchQueueKey(item.id, item.target);
    if (!keep.has(key)) await db.prepare("DELETE FROM save_queue_checks WHERE user_id = ? AND queue_key = ?").bind(userId, key).run();
  }
  let lastEnd = 0;
  for (const item of nextQ) {
    const key = researchQueueKey(item.id, item.target);
    const row = await db.prepare("SELECT started_at FROM save_queue_checks WHERE user_id = ? AND queue_key = ?")
      .bind(userId, key).first<{ started_at: number }>();
    let start: number;
    if (row) start = row.started_at;
    else {
      start = Math.max(currentTime, lastEnd);
      await db.prepare("INSERT INTO save_queue_checks (user_id, queue_key, started_at) VALUES (?, ?, ?)")
        .bind(userId, key, start).run();
    }
    lastEnd = start + researchSeconds(item.id, item.target);
  }
}
async function validateHistoricalFleetGrowth(db: DB, userId: string, previous: any, next: any, checks: Map<string, any>, currentTime: number, fallbackElapsed: number): Promise<string> {
  const shipCosts = SAVE_SHIP_COSTS;
  for (let i = 0; i < next.planets.length; i++) {
    const p = next.planets[i], old = previous.planets[i];
    const row = checks.get(saveCheckPlanetId(p));
    let historical: Record<string,number> = {};
    if (row) {
      try { historical = JSON.parse(row.max_ships || "{}"); } catch { return "Historial de flota corrupto."; }
    }
    const elapsed = row ? Math.max(0, currentTime - row.checked_at) : Math.max(0, fallbackElapsed);
    const yard = old?.lvl?.sy || 0;
    let totalBuildSeconds = 0;
    for (const id of SAVE_UNIT_KEYS) {
      const [metal, crystal] = shipCosts[id] || [0,0];
      const unitSeconds = Math.max(10, Math.round(((metal + crystal) / (0.7 * (1 + 0.5 * Math.max(0, yard - 1)))) / 1.5));
      const previousMaximum = row ? Math.max(historical[id] || 0, old?.fleet?.[id] || 0) : 0;
      const newUnits = Math.max(0, (p.fleet[id] || 0) - previousMaximum);
      totalBuildSeconds += newUnits * unitSeconds;
    }
    const availableBuildSeconds = yard >= 1 ? elapsed * 3 : 0;
    if (totalBuildSeconds > availableBuildSeconds) {
      return "Flota o defensas superiores al máximo histórico y al tiempo total disponible del astillero.";
    }
  }
  return "";
}
async function syncQueueChecks(db: DB, userId: string, previous: any, next: any, currentTime: number): Promise<void> {
  for (let i = 0; i < next.planets.length; i++) {
    const p = next.planets[i], old = previous?.planets?.[i];
    const oldBuild = old?.queue, newBuild = p.queue;
    if (newBuild) {
      if (!oldBuild || oldBuild.id !== newBuild.id || oldBuild.darkSpendId !== newBuild.darkSpendId) {
        await db.prepare("INSERT INTO save_queue_checks (user_id, queue_key, started_at) VALUES (?, ?, ?) ON CONFLICT(user_id, queue_key) DO UPDATE SET started_at=excluded.started_at")
          .bind(userId, "b:" + i, currentTime).run();
      } else {
        await db.prepare("INSERT OR IGNORE INTO save_queue_checks (user_id, queue_key, started_at) VALUES (?, ?, ?)")
          .bind(userId, "b:" + i, currentTime).run();
      }
    } else {
      await db.prepare("DELETE FROM save_queue_checks WHERE user_id = ? AND queue_key = ?").bind(userId, "b:" + i).run();
    }
    const oldShip = old?.shipQueue?.[0], newShip = p.shipQueue?.[0];
    const sameShip = oldShip && newShip && oldShip.id === newShip.id && oldShip.n === newShip.n
      && oldShip.total === newShip.total;
    if (newShip) {
      if (!sameShip) {
        await db.prepare("INSERT INTO save_queue_checks (user_id, queue_key, started_at) VALUES (?, ?, ?) ON CONFLICT(user_id, queue_key) DO UPDATE SET started_at=excluded.started_at")
          .bind(userId, "s:" + i, currentTime).run();
      } else {
        await db.prepare("INSERT OR IGNORE INTO save_queue_checks (user_id, queue_key, started_at) VALUES (?, ?, ?)")
          .bind(userId, "s:" + i, currentTime).run();
      }
    } else {
      await db.prepare("DELETE FROM save_queue_checks WHERE user_id = ? AND queue_key = ?").bind(userId, "s:" + i).run();
    }
  }
}
function maxResearchLevel(planets: any[], id: string): number {
  return planets.reduce((m: number, x: any) => Math.max(m, (x && x.lvl && x.lvl[id]) || 0), 0);
}
// Reglas de materia oscura de las colas de construcción e investigación, en un único punto.
// Devuelve el error (vacío si la escritura es válida) y los gastos que el servidor reembolsa
// en esa misma escritura: elementos que salen de la cola sin completarse con recibo válido.
async function validateDarkProgression(db: DB, userId: string, previous: any, next: any): Promise<{ error: string; refunds: DarkRefund[] }> {
  const refunds: DarkRefund[] = [];
  const claimed = new Set<number>();
  const fail = (error: string) => ({ error, refunds: [] as DarkRefund[] });
  for (let i = 0; i < next.planets.length; i++) {
    const p = next.planets[i], old = previous.planets[i];
    if (!old) continue;
    for (const k of SAVE_LEVEL_KEYS) if (p.lvl[k] < (old.lvl[k] || 0)) return fail("Los niveles no pueden disminuir.");
    const dmShipIds = ["bt","ac","bm","de","dr","gc","cpl","cg"];
    for (const id of dmShipIds) {
      if ((p.fleet[id] || 0) <= (old.fleet[id] || 0)) continue;
      const unlocked = await db.prepare("SELECT ship_id FROM dm_ship_unlocks WHERE user_id = ? AND ship_id = ?")
        .bind(userId, id).first();
      if (!unlocked) return fail("Nave especial sin desbloqueo autoritativo.");
    }
    const oldItems = [old.queue, ...(old.queueExtra || [])].filter(Boolean);
    const newItems = [p.queue, ...(p.queueExtra || [])].filter(Boolean);
    const oldSpends = new Set(queueDarkSpendIds({ planets: [old] }));
    const newSpends = new Set(queueDarkSpendIds({ planets: [p] }));
    // Elementos nuevos: el nivel de destino sale de la cola en orden, como en validateBuildQueue.
    const levels: Record<string, number> = { ...(p.lvl || {}) };
    for (const q of newItems) {
      const target = (levels[q.id] || 0) + 1;
      levels[q.id] = target;
      if (q.darkSpendId != null && oldSpends.has(q.darkSpendId)) continue;
      const cost = darkCostForTarget(target);
      if (q.darkSpendId == null) {
        if (cost > 0) return fail("Cola de construcción sin gasto autoritativo de materia oscura.");
        continue;
      }
      if (cost <= 0) return fail("La construcción no debe incluir un gasto de materia oscura para este nivel.");
      const r = await darkReceipt(db, userId, q.darkSpendId);
      if (r.state === "refunded") return fail("El gasto de materia oscura de esta construcción ya fue reembolsado.");
      if (r.state !== "valid" || r.id !== q.id || r.target !== target || r.planet !== i) {
        return fail("No se pudo verificar el gasto de materia oscura de la construcción.");
      }
      if (claimed.has(q.darkSpendId)) return fail("Un mismo gasto de materia oscura no puede usarse dos veces.");
      claimed.add(q.darkSpendId);
    }
    // Elementos que salen de la cola: completados (recibo consumido) o retirados (se reembolsan).
    for (const q of oldItems) {
      if (q.darkSpendId == null || newSpends.has(q.darkSpendId)) continue;
      const r = await darkReceipt(db, userId, q.darkSpendId);
      if (r.state === "missing" || r.state === "mismatch" || r.planet !== i) {
        return fail("Gasto de materia oscura no válido en una cola eliminada.");
      }
      if (darkConsumed(next, r)) {
        if (r.state !== "valid") return fail("Construcción completada tras reembolsar su materia oscura.");
        continue;
      }
      if (r.state === "valid") {
        refunds.push({ spendId: q.darkSpendId, amount: darkCostForTarget(r.target as number), reason: "Reembolso · " + darkReasonFor(r.id as string, r.target as number, r.planet) });
      }
    }
  }
  // Investigaciones (imperiales, sin planeta en el recibo).
  const prevQ: any[] = Array.isArray(previous.resQueue) ? previous.resQueue : [];
  const nextQ: any[] = Array.isArray(next.resQueue) ? next.resQueue : [];
  for (const q of nextQ) {
    if (!q || prevQ.some((x: any) => x && x.id === q.id && x.target === q.target)) continue;
    const cost = darkCostForTarget(Number(q.target));
    if (cost <= 0) {
      if (q.darkSpendId != null) return fail("La investigación no debe incluir un gasto de materia oscura para este nivel.");
      continue;
    }
    if (!Number.isInteger(q.darkSpendId) || q.darkSpendId <= 0) return fail("La investigación requiere un gasto válido de materia oscura.");
    const r = await darkReceipt(db, userId, q.darkSpendId);
    if (r.state === "refunded") return fail("El gasto de materia oscura de esta investigación ya fue reembolsado.");
    if (r.state !== "valid" || r.id !== q.id || r.target !== Number(q.target)) {
      return fail("No se pudo verificar el gasto obligatorio de materia oscura de la investigación.");
    }
    if (claimed.has(q.darkSpendId)) return fail("Un mismo gasto de materia oscura no puede usarse dos veces.");
    claimed.add(q.darkSpendId);
  }
  for (const q of prevQ) {
    if (!q || q.darkSpendId == null || nextQ.some((x: any) => x && x.id === q.id && x.target === q.target)) continue;
    const r = await darkReceipt(db, userId, q.darkSpendId);
    if (r.state === "missing" || r.state === "mismatch") return fail("Gasto de materia oscura no válido en una investigación eliminada.");
    if (darkConsumed(next, r)) {
      if (r.state !== "valid") return fail("Investigación completada tras reembolsar su materia oscura.");
      continue;
    }
    if (r.state === "valid") {
      refunds.push({ spendId: q.darkSpendId, amount: darkCostForTarget(r.target as number), reason: "Reembolso · " + darkReasonFor(r.id as string, r.target as number) });
    }
  }
  return { error: "", refunds };
}

const saveGet: Route = async (request, db) => {
  const sessionUser = await currentUser(request, db);
  if (sessionUser) {
    const current = now();
    await processUserTimedState(db, sessionUser.id, current, true);
    // Recuperación al volver al juego: aunque un Cron anterior haya fallado,
    // los ataques, expediciones, misiones y retornos vencidos se resuelven aquí.
    if (await dueTimedWork(db, sessionUser.id, now())) await runDueRoutes(db, sessionUser.id);
    await processUserTimedState(db, sessionUser.id, now(), true);
  }
  const user = await currentUser(request, db);
  if (!user) return json({ error: "No autorizado" }, 401);
  const row = await db.prepare("SELECT data, version FROM saves WHERE user_id = ?").bind(user.id)
    .first<{ data: string; version: number }>();
  if (!row) return json({ data: null, version: 0 });
  try {
    const clean = stripAuthoritativeSaveFields(JSON.parse(row.data));
    return json({ data: JSON.stringify(clean), version: row.version });
  } catch { return json({ data: null, version: row.version }); }
};
function validateServerOwnedActions(previous:any,next:any):string|null{
 const managed=["attack","recycle","transport","deploy","spy"],fuel:Record<string,number>={nc:10,ng:50,cz:20,ch:50,cr:100,bt:250,ac:300,bm:500,de:1000,dr:10000,rc:50,sp:1,co:100},oldMoves=Array.isArray(previous.moves)?previous.moves:[],newMoves=Array.isArray(next.moves)?next.moves:[];
 const newById=new Map(newMoves.filter((m:any)=>m&&typeof m.id==="string").map((m:any)=>[m.id,m]));
 if(JSON.stringify(previous.expFlights||[])!==JSON.stringify(next.expFlights||[]))return "Las expediciones activas solo pueden iniciarse, acelerar, cancelar o reclamar desde el servidor.";
 for(const old of oldMoves){
  if(old?.owner==="enemy"||old?.owner==="own"&&managed.includes(String(old?.mission))){
   const current=newById.get(old.id);
   if(!current||JSON.stringify(current)!==JSON.stringify(old))return "Los movimientos de flota activos solo pueden resolverse, acelerar o cancelar desde el servidor.";
  }
 }
 const oldIds=new Set(oldMoves.map((m:any)=>m?.id)),spent:Record<number,Record<string,number>>={},resourceSpend:Record<number,{metal:number;crystal:number;deut:number}>={};
 for(const move of newMoves){
  if(move?.owner==="enemy"&&!oldIds.has(move.id))return "Las flotas hostiles solo pueden crearse desde el servidor.";
  if(move?.owner==="own"&&!oldIds.has(move.id)&&!managed.includes(String(move.mission)))return "Tipo de misión no admitido por el servidor.";
  if(!move||move.owner!=="own"||!managed.includes(String(move.mission))||oldIds.has(move.id))continue;
  const nowMs=Date.now();
  if(move.phase!=="out"||!Number.isInteger(move.planet)||move.planet<0||move.planet>=next.planets.length||!Number.isFinite(move.startAt)||!Number.isFinite(move.endAt)||move.endAt<=nowMs||move.startAt>nowMs+30000)return "Orden de flota no válida.";
  const local=["attack","recycle","spy"].includes(move.mission),origin=previous.planets?.[move.planet];
  const from=parseCoords(origin?.coords),to=local?parseCoords(move.target):parseCoords(next.planets?.[move.targetIdx]?.coords);
  if(!from||!to)return "Coordenadas de misión no válidas.";
  if(!local&&(!Number.isInteger(move.targetIdx)||move.targetIdx<0||move.targetIdx>=next.planets.length||move.targetIdx===move.planet))return "Destino propio de misión no válido.";
  if(!move.fleet||typeof move.fleet!=="object")return "Composición de flota no válida.";
  let total=0,capacity=0,sumFuel=0;spent[move.planet]=spent[move.planet]||{};
  for(const [key,value] of Object.entries(move.fleet)){
   if(!SERVER_COMBAT[key]||!(key in fuel)||!Number.isInteger(value)||Number(value)<0||Number(value)>1e9)return "Composición de flota no válida.";
   total+=Number(value);capacity+=Number(value)*Number(SERVER_COMBAT[key].cargo||0);sumFuel+=Number(value)*(fuel[key]||0);spent[move.planet][key]=(spent[move.planet][key]||0)+Number(value);
  }
  if(total<1)return "No puedes enviar una flota vacía.";
  if(move.mission==="attack"&&!Object.entries(move.fleet).some(([k,n])=>Number(n)>0&&(SERVER_COMBAT[k]?.a||0)>0))return "Un ataque necesita naves de combate.";
  if(move.mission==="recycle"&&Number(move.fleet.rc||0)<1)return "El reciclaje requiere al menos un reciclador.";
  if(move.mission==="spy"&&Number(move.fleet.sp||0)<1)return "El espionaje requiere al menos una sonda.";
  const distance=Math.abs(from.g-to.g)*15+Math.abs(from.s-to.s)*.5+Math.abs(from.p-to.p)*2,expected=Math.round(20+distance),duration=(Number(move.endAt)-Number(move.startAt))/1000;
  if(Math.abs(duration-expected)>5||Math.abs(Number(move.back)-expected)>5)return "El tiempo de vuelo no coincide con la distancia calculada por el servidor.";
  if(!move.cargo||typeof move.cargo!=="object")return "Carga de flota no válida.";
  const cargo={metal:0,crystal:0,deut:0};for(const k of ["metal","crystal","deut"]){const n=Number(move.cargo[k]||0);if(!Number.isFinite(n)||n<0)return "Carga de flota no válida.";cargo[k as keyof typeof cargo]=n;}
  if(cargo.metal+cargo.crystal+cargo.deut>capacity)return "La carga supera la capacidad real de la flota.";
  const worlds=(previous.planets||[]).filter((p:any)=>!p.moon),im=Math.max(0,...worlds.map((p:any)=>Number(p.lvl?.im)||0)),hd=Math.max(0,...worlds.map((p:any)=>Number(p.lvl?.hd)||0)),red=Math.max(.2,1-.05*(im+hd)),burn=Math.ceil(sumFuel*red*(1+distance/100));
  resourceSpend[move.planet]=resourceSpend[move.planet]||{metal:0,crystal:0,deut:0};
  resourceSpend[move.planet].metal+=cargo.metal;resourceSpend[move.planet].crystal+=cargo.crystal;resourceSpend[move.planet].deut+=cargo.deut+burn;
 }
 for(const [index,ships] of Object.entries(spent)){
  const oldPlanet=previous.planets?.[Number(index)],newPlanet=next.planets?.[Number(index)];if(!oldPlanet||!newPlanet)return "Planeta de origen no válido.";
  for(const [key,amount] of Object.entries(ships)){const removed=(Number(oldPlanet.fleet?.[key])||0)-(Number(newPlanet.fleet?.[key])||0);if(removed<Number(amount))return "El servidor no confirma las naves enviadas en la misión.";}
  const costs=resourceSpend[Number(index)]||{metal:0,crystal:0,deut:0};
  for(const k of ["metal","crystal","deut"]){const removed=(Number(oldPlanet.res?.[k])||0)-(Number(newPlanet.res?.[k])||0);if(removed+1<costs[k as keyof typeof costs])return "El servidor no confirma la carga y el combustible descontados de la flota.";}
 }
 return null;
}

const savePutCore: Route = async (request, db) => {
  const user = await currentUser(request, db);
  if (!user) return json({ error: "No autorizado" }, 401);
  await processUserTimedState(db, user.id, now(), false);
  const body = await readJson(request);
  const data = typeof body?.data === "string" ? body.data : "";
  const version = body?.version;
  if (!data || data.length > MAX_SAVE_CHARS) return rejectSave(db, user.id, "Partida vacía o demasiado grande.", 400);
  if (typeof version !== "number" || !Number.isInteger(version) || version < 0) return rejectSave(db, user.id, "Versión no válida.", 400);
  let parsed: any;
  try { parsed = JSON.parse(data); } catch { return rejectSave(db, user.id, "JSON de partida no válido.", 400); }
  const structuralError = validateSaveStructure(parsed);
  if (structuralError) return rejectSave(db, user.id, structuralError, 400);
  stripAuthoritativeSaveFields(parsed);
  const cleanData = JSON.stringify(parsed);
  if (cleanData.length > MAX_SAVE_CHARS) return rejectSave(db, user.id, "Partida demasiado grande después de normalizar.", 400);
  const current = await db.prepare("SELECT data, version, updated_at FROM saves WHERE user_id = ?").bind(user.id)
    .first<{ data: string; version: number; updated_at: number }>();
  const checkRows = await db.prepare("SELECT planet_id, metal, crystal, deuterium, max_ships, checked_at FROM save_checks WHERE user_id = ?")
    .bind(user.id).all<{ planet_id: string; metal: number; crystal: number; deuterium: number; max_ships: string; checked_at: number }>();
  const checks = new Map((checkRows.results || []).map((row: any) => [row.planet_id, row]));
  if (!current) {
    if (version !== 0) return json({ error: "Conflicto", data: null, version: 0 }, 409);
    if (!firstSaveIsFresh(parsed)) return rejectSave(db, user.id, "La primera partida debe partir del estado inicial.", 409);
    try {
      await db.prepare("INSERT INTO saves (user_id, data, version, updated_at) VALUES (?, ?, 1, ?)")
        .bind(user.id, cleanData, now()).run();
      for (const p of parsed.planets) {
        const maxShips = JSON.stringify(Object.fromEntries(SAVE_UNIT_KEYS.map((id: string) => [id, p.fleet[id] || 0])));
        await db.prepare("INSERT INTO save_checks (user_id, planet_id, metal, crystal, deuterium, max_ships, checked_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(user_id, planet_id) DO UPDATE SET metal=excluded.metal, crystal=excluded.crystal, deuterium=excluded.deuterium, max_ships=excluded.max_ships, checked_at=excluded.checked_at")
          .bind(user.id, saveCheckPlanetId(p), p.res.metal, p.res.crystal, p.res.deut, maxShips, now()).run();
      }
      await db.prepare("DELETE FROM save_queue_checks WHERE user_id = ?").bind(user.id).run();
      await syncQueueChecks(db, user.id, null, parsed, now());
      await db.prepare("INSERT INTO save_queue_checks(user_id,queue_key,started_at) VALUES(?,'clock',?) ON CONFLICT(user_id,queue_key) DO UPDATE SET started_at=excluded.started_at").bind(user.id,now()).run();
    } catch { return rejectSave(db, user.id, "No se pudo crear la partida inicial.", 409); }
    return json({ ok: true, version: 1 });
  }
  if (current.version !== version) return json({ error: "Conflicto", data: current.data, version: current.version }, 409);
  let previous: any;
  try { previous = JSON.parse(current.data); } catch { return rejectSave(db, user.id, "La copia guardada del servidor no es válida."); }
  const actionError=validateServerOwnedActions(previous,parsed);
  if(actionError)return rejectSave(db,user.id,actionError);
  const serverProgressChanged=
    Number(previous.accountLevel||0)!==Number(parsed.accountLevel||0)||
    Number(previous.seasonMax||0)!==Number(parsed.seasonMax||0)||
    Number(previous.levelPts||0)!==Number(parsed.levelPts||0)||
    Number(previous.levelSince||0)!==Number(parsed.levelSince||0)||
    Number(previous.stats?.wins||0)!==Number(parsed.stats?.wins||0)||
    JSON.stringify(previous.galaxy?.dmg||{})!==JSON.stringify(parsed.galaxy?.dmg||{})||
    JSON.stringify(previous.galaxy?.looted||{})!==JSON.stringify(parsed.galaxy?.looted||{})||
    JSON.stringify(previous.debris||{})!==JSON.stringify(parsed.debris||{});
  if(serverProgressChanged)return rejectSave(db,user.id,"El resultado de combates, puntos y escombros solo puede actualizarlo el servidor.");
  const dark = await validateDarkProgression(db, user.id, previous, parsed);
  if (dark.error) return rejectSave(db, user.id, dark.error);
  const darkRefunds = dark.refunds;
  const currentTime = now();
  const serverClock = await db.prepare("SELECT started_at FROM save_queue_checks WHERE user_id=? AND queue_key='clock'").bind(user.id).first<{started_at:number}>();
  const clockBase = Number(serverClock?.started_at || current.updated_at || currentTime);
  parsed.simSec = (Number(previous.simSec)||0) + Math.max(0,currentTime-clockBase);
  const elapsed = checkRows.results?.length ? Math.max(0, currentTime - Math.min(...checkRows.results.map((r: any) => r.checked_at))) : 0;
  const buildQueueError = await validateBuildQueue(db, user.id, previous, parsed);
  if (buildQueueError) return rejectSave(db, user.id, buildQueueError);
  const shipQueueError = await validateShipQueue(db, user.id, previous, parsed);
  if (shipQueueError) return rejectSave(db, user.id, shipQueueError);
  const timedError = await validateTimedGrowth(db, user.id, previous, parsed, currentTime);
  if (timedError) return rejectSave(db, user.id, timedError);
  const researchError = await validateResearch(db, user.id, previous, parsed, currentTime);
  if (researchError) return rejectSave(db, user.id, researchError);
  const growthError = validateGrowth(previous, parsed, elapsed);
  if (growthError) return rejectSave(db, user.id, growthError);
  const fleetError = await validateHistoricalFleetGrowth(db, user.id, previous, parsed, checks, currentTime, elapsed);
  if (fleetError) return rejectSave(db, user.id, fleetError);
  const clipped = clipSaveResources(parsed);
  const vipUntilMs = await vipUntilFor(db,user.id);
  await normalizeTimedQueueDisplay(db,user.id,parsed,currentTime,undefined,vipUntilMs);
  const cleanAfterClip = JSON.stringify(parsed);
  // Recibos nuevos en colas: si alguno se reembolsó entretanto, la escritura entera no se aplica.
  const claimed = newDarkSpendIds(previous, parsed);
  const claimGuard = claimed.map(() => " AND NOT EXISTS (SELECT 1 FROM dark_moves WHERE refund_of = ?)").join("");
  if (darkRefunds.length) await ensureWallet(db, user.id);
  const statements: BoundStmt[] = [
    db.prepare("UPDATE saves SET data = ?, version = version + 1, updated_at = ? WHERE user_id = ? AND version = ?" + claimGuard)
      .bind(cleanAfterClip, currentTime, user.id, version, ...claimed),
    db.prepare("INSERT INTO save_queue_checks(user_id,queue_key,started_at) SELECT ?,'clock',? WHERE EXISTS (SELECT 1 FROM saves WHERE user_id=? AND version=? AND data=?) ON CONFLICT(user_id,queue_key) DO UPDATE SET started_at=excluded.started_at")
      .bind(user.id,currentTime,user.id,version+1,cleanAfterClip),
    ...darkRefundStatements(db, user.id, darkRefunds, { version: version + 1, data: cleanAfterClip }),
  ];
  for (const p of parsed.planets) {
    const planetId = saveCheckPlanetId(p);
    const oldCheck = checks.get(planetId);
    let historical: Record<string,number> = {};
    try { historical = oldCheck ? JSON.parse(oldCheck.max_ships || "{}") : {}; } catch { historical = {}; }
    for (const id of SAVE_UNIT_KEYS) historical[id] = Math.max(historical[id] || 0, p.fleet[id] || 0);
    statements.push(db.prepare(`INSERT INTO save_checks (user_id, planet_id, metal, crystal, deuterium, max_ships, checked_at)
      SELECT ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (
        SELECT 1 FROM saves WHERE user_id = ? AND version = ?
      )
      ON CONFLICT(user_id,planet_id) DO UPDATE SET metal=excluded.metal, crystal=excluded.crystal,
        deuterium=excluded.deuterium, max_ships=excluded.max_ships, checked_at=excluded.checked_at`)
      .bind(user.id, planetId, p.res.metal, p.res.crystal, p.res.deut, JSON.stringify(historical),
        currentTime, user.id, version + 1));
  }
  let batch: Array<{ meta?: { changes?: number } }> = [];
  try { batch = await db.batch(statements); } catch (error) { console.error("save batch", error); }
  if (!batch[0]?.meta?.changes) {
    const latest = await db.prepare("SELECT data, version FROM saves WHERE user_id = ?").bind(user.id)
      .first<{ data: string; version: number }>();
    return json({ error: "Conflicto", data: latest?.data ?? null, version: latest?.version ?? 0 }, 409);
  }
  await syncResearchQueue(db, user.id, previous, parsed, currentTime);
  await syncQueueChecks(db, user.id, previous, parsed, currentTime);
  return json({ ok: true, version: version + 1, clipped, resources: parsed.planets.map((p: any) => ({metal:p.res.metal, crystal:p.res.crystal, deut:p.res.deut})) });
};

// Si el guardado se rechaza, los recibos de materia oscura que traía y que no están en la partida
// guardada se devuelven aquí mismo: el servidor resuelve el fallo, no el cliente.
const savePut: Route = async (request, db, env) => {
  const copy = request.clone();
  const response = await savePutCore(request, db, env);
  if (!response.ok) {
    try { await releaseRejectedDarkSpends(copy, db); } catch (error) { console.error("releaseRejectedDarkSpends", error); }
  }
  return response;
};

// Saldo de TOKEN de cada cuenta (etapa B1). Solo el servidor lo cambia.
// WALLET_START es el saldo inicial de una cuenta nueva: 0 (decisión aprobada).
const WALLET_START = 0;
const MAX_REASON = 80;

async function ensureWallet(db: DB, userId: string): Promise<number> {
  await db.prepare("INSERT OR IGNORE INTO wallets (user_id, token, updated_at) VALUES (?, ?, ?)")
    .bind(userId, WALLET_START, now()).run();
  const row = await db.prepare("SELECT token FROM wallets WHERE user_id = ?").bind(userId).first<{ token: number }>();
  return row ? row.token : 0;
}

// Gasta TOKEN de la cuenta. Devuelve el saldo nuevo, o null si no alcanza.
async function spendToken(db: DB, userId: string, amount: number, reason: string): Promise<number | null> {
  await ensureWallet(db, userId);
  const upd = await db
    .prepare("UPDATE wallets SET token = ROUND(token - ?, 6), updated_at = ? WHERE user_id = ? AND token >= ?")
    .bind(amount, now(), userId, amount)
    .run();
  if (!upd.meta || !upd.meta.changes) return null;
  const balance = await ensureWallet(db, userId);
  await db.prepare("INSERT INTO wallet_moves (user_id, delta, reason, balance_after, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind(userId, -amount, reason, balance, now()).run();
  return balance;
}

// Suma TOKEN a la cuenta (hallazgos de expedición).
async function creditToken(db: DB, userId: string, amount: number, reason: string): Promise<number> {
  await ensureWallet(db, userId);
  await db.prepare("UPDATE wallets SET token = ROUND(token + ?, 6), updated_at = ? WHERE user_id = ?")
    .bind(amount, now(), userId).run();
  const balance = await ensureWallet(db, userId);
  await db.prepare("INSERT INTO wallet_moves (user_id, delta, reason, balance_after, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind(userId, amount, reason, balance, now()).run();
  return balance;
}

const walletGet: Route = async (request, db) => {
  const user = await currentUser(request, db);
  if (!user) return json({ error: "No autorizado" }, 401);
  const token = await ensureWallet(db, user.id);
  const darkRow = await db.prepare("SELECT dark FROM wallets WHERE user_id = ?").bind(user.id)
    .first<{ dark: number }>();
  const unlockRows = await db.prepare("SELECT ship_id FROM dm_ship_unlocks WHERE user_id = ?").bind(user.id).all<{ship_id:string}>();
  const dmShips = Object.fromEntries(unlockRows.results.map(r => [r.ship_id, true]));
  return json({ token, dark: darkRow?.dark ?? 0, dmShips, vipUntil: await vipUntilFor(db, user.id) });
};

export type DarkAuditItem = {
  spendId: number;
  userRef: string;
  amount: number;
  reason: string;
  createdAt: number;
  status: "normal_en_cola" | "normal_completado" | "revisar_sin_cola" | "revisar_recibo_invalido";
};
// Solo lectura: cobros de materia oscura de mejoras sin reembolso. "normal_*" no requieren acción;
// "revisar_*" necesitan decisión manual. No escribe nada en la base.
export async function darkAuditItems(db: DB): Promise<DarkAuditItem[]> {
  const pending = await db.prepare(
    "SELECT m.id, m.user_id, m.delta, m.reason, m.created_at FROM dark_moves m WHERE m.delta < 0 AND m.reason LIKE 'Mejora · %' AND NOT EXISTS (SELECT 1 FROM dark_moves r WHERE r.refund_of = m.id) ORDER BY m.id",
  ).bind().all<{ id: number; user_id: string; delta: number; reason: string; created_at: number }>();
  const items: DarkAuditItem[] = [];
  for (const row of pending.results) {
    const receipt = await darkReceipt(db, row.user_id, row.id);
    const save = await db.prepare("SELECT data FROM saves WHERE user_id = ?").bind(row.user_id).first<{ data: string }>();
    let game: any = null;
    try { game = save ? JSON.parse(save.data) : null; } catch { game = null; }
    let status: DarkAuditItem["status"];
    if (receipt.state !== "valid") status = "revisar_recibo_invalido";
    else if (game && queueDarkSpendIds(game).includes(row.id)) status = "normal_en_cola";
    else if (game && darkConsumed(game, receipt)) status = "normal_completado";
    else status = "revisar_sin_cola";
    items.push({ spendId: row.id, userRef: String(row.user_id).slice(0, 8), amount: -Number(row.delta), reason: String(row.reason), createdAt: Number(row.created_at), status });
  }
  return items;
}
const darkAudit: Route = async (request, db, env) => {
  const gate = await adminGate(request, db, env);
  if ("res" in gate) return gate.res;
  const items = await darkAuditItems(db);
  const summary: Record<string, number> = {};
  for (const i of items) summary[i.status] = (summary[i.status] || 0) + 1;
  return json({ readOnly: true, summary, items });
};

// Gastos desactivados temporalmente: retiros y comisiones del mercado P2P (sin libro de órdenes en el servidor).
const DISABLED_SPEND_REASONS = ["Retiro solicitado", "Comisión P2P"];
const walletSpend: Route = async (request, db) => {
  const user = await currentUser(request, db);
  if (!user) return json({ error: "No autorizado" }, 401);
  const body = await readJson(request);
  const amount = Math.round(Number(body?.amount) * 1000000) / 1000000;
  const reason = String(body?.reason ?? "").slice(0, MAX_REASON);
  if (!Number.isFinite(amount) || amount <= 0 || amount > 1e12) return json({ error: "Cantidad no válida" }, 400);
  if (!reason) return json({ error: "Motivo no válido" }, 400);
  if (DISABLED_SPEND_REASONS.includes(reason)) return json({ error: "Esta función está desactivada temporalmente." }, 403);
  const balance = await spendToken(db, user.id, amount, reason);
  if (balance === null) {
    return json({ error: "Saldo de TOKEN insuficiente", token: await ensureWallet(db, user.id) }, 409);
  }
  return json({ ok: true, token: balance });
};
const walletDarkSpend: Route = async (request, db) => {
  const user = await currentUser(request, db);
  if (!user) return json({ error: "No autorizado" }, 401);
  const body = await readJson(request);
  const amount = Math.round(Number(body?.amount) * 1000000) / 1000000;
  const reason = String(body?.reason ?? "").slice(0, MAX_REASON);
  if (!Number.isFinite(amount) || amount <= 0 || amount > 1e12 || !reason) return json({ error: "Cantidad o motivo no válido" }, 400);
  const receipt = DARK_RECEIPT_REASON.exec(reason);
  if (!receipt) return json({ error: "Motivo de materia oscura no válido" }, 400);
  const receiptId = String(receipt[1]), receiptTarget = Number(receipt[2]);
  const receiptPlanet = receipt[3] === undefined ? undefined : Number(receipt[3]);
  const isBuild = SAVE_BUILD_KEYS.includes(receiptId), isResearch = RESEARCH_IDS.includes(receiptId);
  if (!(isBuild || isResearch) || Math.abs(darkCostForTarget(receiptTarget) - amount) > 1e-6) {
    return json({ error: "El gasto de materia oscura no coincide con el coste del servidor" }, 400);
  }
  if (isBuild !== (receiptPlanet !== undefined) || (receiptPlanet !== undefined && receiptPlanet >= 20)) {
    return json({ error: "Planeta de la mejora no válido" }, 400);
  }
  await ensureWallet(db, user.id);
  const upd = await db.prepare("UPDATE wallets SET dark = ROUND(dark - ?, 6), updated_at = ? WHERE user_id = ? AND dark >= ?")
    .bind(amount, now(), user.id, amount).run();
  const row = await db.prepare("SELECT dark FROM wallets WHERE user_id = ?").bind(user.id).first<{dark:number}>();
  if (!upd.meta || !upd.meta.changes) return json({ error: "Materia oscura insuficiente", dark: row?.dark ?? 0 }, 409);
  const move = await db.prepare("INSERT INTO dark_moves (user_id, delta, reason, balance_after, created_at) VALUES (?, ?, ?, ?, ?) RETURNING id")
    .bind(user.id, -amount, reason, row?.dark ?? 0, now()).first<{id:number}>();
  return json({ ok: true, dark: row?.dark ?? 0, spendId: move?.id ?? null });
};
const walletDarkBuy: Route = async (request, db) => {
  const user = await currentUser(request, db);
  if (!user) return json({ error: "No autorizado" }, 401);
  const body = await readJson(request);
  const usd = Number(body?.usd);
  const boxes: Record<number, number> = {1:10, 5:55, 10:120, 25:325, 50:700, 100:1500};
  if (!Number.isFinite(usd) || boxes[usd] === undefined) return json({ error: "Caja no válida" }, 400);
  const cost = Math.round(usd / 0.000152);
  const token = await spendToken(db, user.id, cost, "Caja de materia oscura");
  if (token === null) return json({ error: "Saldo de TOKEN insuficiente", token: await ensureWallet(db, user.id) }, 409);
  const dark = await creditDark(db, user.id, boxes[usd]);
  return json({ ok: true, token, dark });
};
// Devolución explícita de un recibo: solo si la construcción no está en la partida guardada
// y todavía no se completó. Cancelar una cola se hace guardando la partida sin ese elemento.
const walletDarkRefund: Route = async (request, db) => {
  const user = await currentUser(request, db);
  if (!user) return json({ error: "No autorizado" }, 401);
  const body = await readJson(request);
  const spendId = Number(body?.spendId);
  if (!Number.isInteger(spendId) || spendId <= 0) return json({ error: "Reembolso no válido" }, 400);
  const result = await releaseDarkSpends(db, user.id, [spendId], true);
  if (result.status !== 200) return json({ error: result.error, dark: result.dark }, result.status);
  return json({ ok: true, dark: result.dark, refunded: result.refunded });
};

const walletDarkUnlock: Route = async (request, db) => {
  const user = await currentUser(request, db);
  if (!user) return json({ error: "No autorizado" }, 401);
  const body = await readJson(request);
  const costs: Record<string,number> = {bt:5, ac:12, bm:7, de:30, dr:150, gc:10, cpl:40, cg:25};
  const shipId = String(body?.shipId ?? "");
  const cost = costs[shipId];
  if (!cost) return json({ error: "Desbloqueo no válido" }, 400);
  const existing = await db.prepare("SELECT ship_id FROM dm_ship_unlocks WHERE user_id = ? AND ship_id = ?")
    .bind(user.id, shipId).first();
  if (existing) {
    const row = await db.prepare("SELECT dark FROM wallets WHERE user_id = ?").bind(user.id).first<{dark:number}>();
    return json({ ok: true, dark: row?.dark ?? 0, unlocked: true });
  }
  await ensureWallet(db, user.id);
  const inserted = await db.prepare("INSERT OR IGNORE INTO dm_ship_unlocks (user_id, ship_id, unlocked_at) VALUES (?, ?, ?)")
    .bind(user.id, shipId, now()).run();
  if (!inserted.meta || !inserted.meta.changes) {
    const balance = await db.prepare("SELECT dark FROM wallets WHERE user_id = ?").bind(user.id).first<{dark:number}>();
    return json({ ok: true, dark: balance?.dark ?? 0, unlocked: true });
  }
  const upd = await db.prepare("UPDATE wallets SET dark = ROUND(dark - ?, 6), updated_at = ? WHERE user_id = ? AND dark >= ?")
    .bind(cost, now(), user.id, cost).run();
  const row = await db.prepare("SELECT dark FROM wallets WHERE user_id = ?").bind(user.id).first<{dark:number}>();
  if (!upd.meta || !upd.meta.changes) {
    await db.prepare("DELETE FROM dm_ship_unlocks WHERE user_id = ? AND ship_id = ?").bind(user.id, shipId).run();
    return json({ error: "Materia oscura insuficiente", dark: row?.dark ?? 0 }, 409);
  }
  await db.prepare("INSERT INTO dark_moves (user_id, delta, reason, balance_after, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind(user.id, -cost, "Desbloqueo de nave · " + shipId, row?.dark ?? 0, now()).run();
  return json({ ok: true, dark: row?.dark ?? 0, unlocked: true });
};
// Pase VIP en el servidor. Mismo precio y duración que el juego: 98.684 TOKEN por 30 días.
const VIP_COST = 98684;
const VIP_MS = 30 * 86400000;

async function vipUntilFor(db: DB, userId: string): Promise<number> {
  const row = await db.prepare("SELECT until_ms FROM vip WHERE user_id = ?").bind(userId).first<{ until_ms: number }>();
  return row ? row.until_ms : 0;
}

const vipBuy: Route = async (request, db) => {
  const user = await currentUser(request, db);
  if (!user) return json({ error: "No autorizado" }, 401);
  if ((await vipUntilFor(db, user.id)) > Date.now()) return json({ error: "El VIP ya está activo" }, 409);
  const balance = await spendToken(db, user.id, VIP_COST, "Pase VIP");
  if (balance === null) {
    return json({ error: "Saldo de TOKEN insuficiente", token: await ensureWallet(db, user.id) }, 409);
  }
  // La concesión solo ocurre si no hay un VIP activo en este instante. Si otra compra llegó a la vez,
  // esta se reembolsa: dos compras simultáneas nunca cobran dos meses por uno solo.
  const until = Date.now() + VIP_MS;
  const grant = await db.prepare("INSERT INTO vip (user_id, until_ms) VALUES (?, ?) ON CONFLICT(user_id) DO UPDATE SET until_ms = excluded.until_ms WHERE vip.until_ms <= ?")
    .bind(user.id, until, Date.now()).run();
  if (!grant.meta || !grant.meta.changes) {
    const refunded = await creditToken(db, user.id, VIP_COST, "Reembolso Pase VIP (ya activo)");
    return json({ error: "El VIP ya está activo", token: refunded }, 409);
  }
  return json({ ok: true, token: balance, vipUntil: until });
};

// Hallazgos de TOKEN y materia oscura en expediciones. Salen de reservas que carga el administrador.
const EXP_CHANCE = { token: 0.03, dark: 0.01 }; // probabilidad base por expedición
const VIP_CHANCE_MUL = 1.5;                      // VIP: +50 %
// Duración de la expedición: ida y vuelta según la distancia al destino (posición 16).
const EXPEDITION_MIN_LEG_SECONDS = 3600;   // mínimo 1 hora de ida y 1 de vuelta (decidido)
const EXPEDITION_GALAXY_DISTANCE = 20000;  // distancia entre galaxias (decidido)
const EXPEDITION_GALAXIES = 9;
const EXPEDITION_SYSTEMS = 499;
const EXPEDITION_SPEED_SCALE = 35000;      // fórmula clásica de OGame, velocidad al 100 %, universo a velocidad 1

function parseCoords(text: unknown): { g: number; s: number; p: number } | null {
  const m = /^(\d+):(\d+):(\d+)/.exec(String(text ?? "").trim());
  return m ? { g: Number(m[1]), s: Number(m[2]), p: Number(m[3]) } : null;
}

function expeditionDistance(from: { g: number; s: number; p: number }, to: { g: number; s: number; p: number }): number {
  if (from.g !== to.g) return Math.abs(from.g - to.g) * EXPEDITION_GALAXY_DISTANCE;
  if (from.s !== to.s) return Math.abs(from.s - to.s) * 5 * 19 + 2700;
  if (from.p !== to.p) return Math.abs(from.p - to.p) * 5 + 1000;
  return 5;
}

function expeditionLegSeconds(distance: number, speed: number): number {
  const classic = EXPEDITION_SPEED_SCALE / 100 * Math.sqrt((10 * distance) / speed) + 10;
  return Math.max(EXPEDITION_MIN_LEG_SECONDS, Math.round(classic));
}
const EXPEDITION_EXPIRY_SECONDS = 10 * 60;
const EXPEDITION_CLAIM_COOLDOWN_SECONDS = 30;

async function takeFromReserve(db: DB, kind: "token" | "dark"): Promise<number> {
  const row = await db.prepare("SELECT amount, min_amt, max_amt FROM reserves WHERE kind = ?")
    .bind(kind).first<{ amount: number; min_amt: number; max_amt: number }>();
  if (!row || row.amount <= 0 || row.max_amt <= 0) return 0;
  const lo = Math.min(row.min_amt, row.max_amt);
  const want = lo + Math.random() * (row.max_amt - lo);
  const amount = Math.round(Math.min(want, row.amount) * 1000000) / 1000000;
  if (amount <= 0) return 0;
  const upd = await db.prepare("UPDATE reserves SET amount = ROUND(amount - ?, 6), updated_at = ? WHERE kind = ? AND amount >= ?")
    .bind(amount, now(), kind, amount).run();
  return upd.meta && upd.meta.changes ? amount : 0;
}

async function creditDark(db: DB, userId: string, amount: number, reason = "Crédito de materia oscura"): Promise<number> {
  await ensureWallet(db, userId);
  await db.prepare("UPDATE wallets SET dark = ROUND(dark + ?, 6), updated_at = ? WHERE user_id = ?")
    .bind(amount, now(), userId).run();
  const row = await db.prepare("SELECT dark FROM wallets WHERE user_id = ?").bind(userId)
    .first<{ dark: number }>();
  const balance = row?.dark ?? 0;
  await db.prepare("INSERT INTO dark_moves (user_id, delta, reason, balance_after, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind(userId, amount, reason, balance, now()).run();
  return balance;
}

const expeditionRoll: Route = async (request, db) => {
  const user = await currentUser(request, db);
  if (!user) return json({ error: "No autorizado" }, 401);
  await processUserTimedState(db,user.id,now(),true);
  const body = await readJson(request);
  const action = String(body?.action ?? "");
  const current = now();

  if (action === "start") {
    await db.prepare("DELETE FROM expeditions WHERE rolled_at IS NOT NULL AND rolled_at < ?").bind(current-7*24*60*60).run();
    await db.prepare("DELETE FROM expeditions WHERE user_id = ? AND rolled_at IS NULL AND ends_at <= ?").bind(user.id,current-EXPEDITION_EXPIRY_SECONDS).run();
    const open=await db.prepare("SELECT id FROM expeditions WHERE user_id=? AND rolled_at IS NULL").bind(user.id).first<{id:string}>();
    if(open)return json({error:"Ya tienes una expedición sin reclamar."},429);
    const origin=parseCoords(body?.origin),target=parseCoords(body?.target);
    if(!origin||!target||target.p!==16)return json({error:"Destino no válido. Usa galaxia:sistema:16."},400);
    if(target.g<1||target.g>EXPEDITION_GALAXIES||target.s<1||target.s>EXPEDITION_SYSTEMS)return json({error:"Esa coordenada no existe en el universo."},400);
    const planetIndex=Number(body?.planetIndex),saved=await readPrizeSave(db,user.id);
    if(!saved)return json({error:"No se encontró la partida."},404);
    const planet=saved.data.planets?.[planetIndex];
    if(!Number.isInteger(planetIndex)||planetIndex<0||!planet||String(planet.coords||"")!==String(body?.origin))return json({error:"Planeta de origen no válido."},409);
    const level=Math.max(0,...(saved.data.planets||[]).filter((p:any)=>!p.moon).map((p:any)=>Number(p.lvl?.ap)||0));
    if(level<1)return json({error:"Requiere Astrofísica nivel 1."},409);
    const selected=body?.sel||{},allowed=["nc","cz","cr","sp"],sel:Record<string,number>={};
    let total=0,speed=Infinity;
    const speeds:Record<string,number>={cz:12500,nc:7500,cr:15000,sp:100000};
    for(const key of allowed){
      const n=Number(selected[key]||0),available=Number(planet.fleet?.[key]||0);
      if(!Number.isInteger(n)||n<0||n>available)return json({error:"No tienes suficientes naves para esa expedición."},409);
      sel[key]=n;total+=n;if(n>0)speed=Math.min(speed,speeds[key]);
    }
    if(total<1)return json({error:"Selecciona al menos una nave del hangar."},400);
    const endsAt=current+2*expeditionLegSeconds(expeditionDistance(origin,target),speed);
    const id=crypto.randomUUID(),currentMs=Date.now();
    for(const key of allowed)planet.fleet[key]=Math.max(0,Number(planet.fleet[key]||0)-sel[key]);
    const flight={id,endsAt:endsAt*1000,target:String(body.target),sel,total,L:level,planetIndex};
    saved.data.expFlights=Array.isArray(saved.data.expFlights)?saved.data.expFlights:[];
    saved.data.expFlights.push(flight);
    const batch=await db.batch([
      db.prepare("UPDATE saves SET data=?,version=version+1,updated_at=? WHERE user_id=? AND version=?").bind(JSON.stringify(saved.data),current,user.id,saved.version),
      db.prepare("INSERT INTO expeditions (id,user_id,started_at,ends_at,rolled_at) SELECT ?,?,?,?,NULL WHERE EXISTS (SELECT 1 FROM saves WHERE user_id=? AND version=?)")
        .bind(id,user.id,current,endsAt,user.id,saved.version+1)
    ]);
    if(!batch[0]?.meta?.changes||!batch[1]?.meta?.changes)return json({error:"No se pudo confirmar el lanzamiento. Actualiza la partida e inténtalo de nuevo."},409);
    return json({ok:true,expeditionId:id,endsAt:endsAt*1000,data:JSON.stringify(saved.data),version:saved.version+1},201);
  }

  if (action === "cancel" || action === "accelerate") {
    const expeditionId = String(body?.expeditionId ?? "");
    if (!expeditionId || expeditionId.length > 64) return json({ error: "Expedición no válida" }, 400);
    const saved = await readPrizeSave(db, user.id);
    if (!saved) return json({ error: "No se encontró la partida." }, 404);
    const flights = Array.isArray(saved.data.expFlights) ? saved.data.expFlights : [];
    const index = flights.findIndex((f: any) => f && f.id === expeditionId);
    if (index < 0) return json({ error: "La expedición no está en tu partida." }, 404);
    const flight = flights[index];
    const expedition = await db.prepare("SELECT id, ends_at, rolled_at FROM expeditions WHERE id = ? AND user_id = ?")
      .bind(expeditionId, user.id).first<{id:string;ends_at:number;rolled_at:number|null}>();
    const originalEndsAt = Number(expedition?.ends_at);
    const originalFlightEndsAt = Number(flight?.endsAt);
    if (!expedition || expedition.rolled_at !== null) return json({ error: "La expedición ya no está activa." }, 409);
    if(action==="accelerate"&&expedition.ends_at<=current){
      const claimRequest=new Request(request.url,{method:"POST",headers:request.headers,body:JSON.stringify({action:"accelerated-claim",expeditionId})});
      const claimed=await expeditionRoll(claimRequest,db,{} as ApiEnv);
      const payload=await claimed.json().catch(()=>({}));
      return json({...payload,alreadyDue:true,accelerated:false},claimed.status);
    }
    if (action === "cancel") {
      const planetIndex = Number.isInteger(flight.planetIndex) ? flight.planetIndex : Number(saved.data.active || 0);
      const planet = saved.data.planets?.[planetIndex];
      if (!planet || !flight.sel || typeof flight.sel !== "object") return json({ error: "No se pudo identificar la flota de origen." }, 409);
      for (const [shipId, amount] of Object.entries(flight.sel)) {
        if (!SAVE_UNIT_KEYS.includes(shipId) || !Number.isFinite(amount) || Number(amount) < 0) return json({ error: "Composición de flota no válida." }, 409);
        planet.fleet[shipId] = (planet.fleet[shipId] || 0) + Number(amount);
      }
      flights.splice(index, 1);
      saved.data.expFlights = flights;
      const result = await db.batch([
        db.prepare("UPDATE saves SET data = ?, version = version + 1, updated_at = ? WHERE user_id = ? AND version = ?")
          .bind(JSON.stringify(saved.data), current, user.id, saved.version),
        db.prepare("DELETE FROM expeditions WHERE id = ? AND user_id = ? AND rolled_at IS NULL AND EXISTS (SELECT 1 FROM saves WHERE user_id = ? AND version = ?)")
          .bind(expeditionId, user.id, user.id, saved.version + 1),
      ]);
      if (!result[0]?.meta?.changes || !result[1]?.meta?.changes) return json({ error: "Conflicto al cancelar. Actualiza la partida e inténtalo de nuevo." }, 409);
      return json({ok:true, action, data:JSON.stringify(saved.data), version:saved.version+1});
    }
    await ensureWallet(db, user.id);
    const wallet = await db.prepare("SELECT dark FROM wallets WHERE user_id = ?").bind(user.id).first<{dark:number}>();
    if ((wallet?.dark ?? 0) < 1) return json({error:"Necesitas 1 materia oscura para acelerar la expedición.",dark:wallet?.dark??0},409);
    const spend = await db.prepare("UPDATE wallets SET dark = ROUND(dark - 1, 6), updated_at = ? WHERE user_id = ? AND dark >= 1")
      .bind(current,user.id).run();
    if (!spend.meta?.changes) return json({error:"Necesitas 1 materia oscura para acelerar la expedición.",dark:wallet?.dark??0},409);
    const dark = (wallet?.dark ?? 0) - 1;
    flight.endsAt = current * 1000;
    saved.data.expFlights = flights;
    const updated = await writePrizeSave(db,user.id,saved.data,saved.version);
    if (!updated) {
      const refunded = await creditDark(db,user.id,1,"Reembolso por conflicto al acelerar expedición");
      return json({error:"No se pudo guardar la aceleración. La materia oscura fue devuelta.",dark:refunded},409);
    }
    await db.prepare("UPDATE expeditions SET ends_at = ? WHERE id = ? AND user_id = ? AND rolled_at IS NULL")
      .bind(current,expeditionId,user.id).run();
    await db.prepare("INSERT INTO dark_moves (user_id,delta,reason,balance_after,created_at) VALUES (?,?,?,?,?)")
      .bind(user.id,-1,"Aceleración de expedición",dark,current).run();
    const claimRequest=new Request(request.url,{method:"POST",headers:request.headers,body:JSON.stringify({action:"accelerated-claim",expeditionId})});
    const claimed=await expeditionRoll(claimRequest,db,{} as ApiEnv);
    const payload=await claimed.json().catch(()=>({}));
    if(!claimed.ok){
      const latestStatus=await db.prepare("SELECT rolled_at FROM expeditions WHERE id=? AND user_id=?").bind(expeditionId,user.id).first<{rolled_at:number|null}>();
      if(latestStatus && latestStatus.rolled_at===null){
        const latest=await readPrizeSave(db,user.id);
        if(latest){
          const active=(latest.data.expFlights||[]).find((f:any)=>f?.id===expeditionId);
          if(active){active.endsAt=originalFlightEndsAt;await writePrizeSave(db,user.id,latest.data,latest.version);}
        }
        await db.prepare("UPDATE expeditions SET ends_at=? WHERE id=? AND user_id=? AND rolled_at IS NULL").bind(originalEndsAt,expeditionId,user.id).run();
        const refunded=await creditDark(db,user.id,1,"Reembolso por aceleración de expedición no completada");
        return json({error:"No se pudo completar la expedición acelerada. La orden recuperó su tiempo original y la materia oscura fue devuelta.",dark:refunded},claimed.status);
      }
      const latest=await readPrizeSave(db,user.id);
      return json({ok:true,alreadyClaimed:true,dark,data:latest?JSON.stringify(latest.data):undefined,version:latest?.version,accelerated:true},200);
    }
    return json({...payload,dark,accelerated:true},claimed.status);
  }

  if (action !== "claim" && action !== "accelerated-claim") return json({ error: "Acción no válida" }, 400);
  const expeditionId = String(body?.expeditionId ?? "");
  if (!expeditionId || expeditionId.length > 64) return json({ error: "Expedición no válida" }, 400);
  const expedition = await db.prepare("SELECT id, started_at, ends_at, rolled_at FROM expeditions WHERE id = ? AND user_id = ?")
    .bind(expeditionId, user.id)
    .first<{ id: string; started_at: number; ends_at: number; rolled_at: number | null }>();
  if (!expedition) return json({ error: "Expedición no encontrada" }, 404);
  if (expedition.rolled_at !== null) return json({ error: "La expedición ya fue reclamada." }, 409);
  if (expedition.ends_at > current) return json({ error: "La expedición todavía está en curso." }, 425);
  if (expedition.ends_at <= current - EXPEDITION_EXPIRY_SECONDS) {
    const expiredSave=await readPrizeSave(db,user.id);
    if(!expiredSave)return json({error:"La expedición caducó y no se encontró la partida."},410);
    const expiredFlights=Array.isArray(expiredSave.data.expFlights)?expiredSave.data.expFlights:[];
    const expiredIndex=expiredFlights.findIndex((f:any)=>f&&f.id===expeditionId);
    if(expiredIndex>=0){
      const f=expiredFlights[expiredIndex],pi=Number.isInteger(f.planetIndex)?f.planetIndex:Number(expiredSave.data.active||0),p=expiredSave.data.planets?.[pi];
      if(p&&f.sel)for(const [k,n] of Object.entries(f.sel)){if(["nc","cz","cr","sp"].includes(k)&&Number.isInteger(n)&&Number(n)>0)p.fleet[k]=(Number(p.fleet[k])||0)+Number(n);}
      expiredFlights.splice(expiredIndex,1);expiredSave.data.expFlights=expiredFlights;
    }
    const expiredAt=current;
    const expiredText=JSON.stringify(expiredSave.data);
    const batch=await db.batch([
      db.prepare("UPDATE saves SET data=?,version=version+1,updated_at=? WHERE user_id=? AND version=? AND EXISTS(SELECT 1 FROM expeditions WHERE id=? AND user_id=? AND rolled_at IS NULL AND ends_at<=?)").bind(expiredText,expiredAt,user.id,expiredSave.version,expeditionId,user.id,expiredAt),
      db.prepare("UPDATE expeditions SET rolled_at=? WHERE id=? AND user_id=? AND rolled_at IS NULL AND EXISTS(SELECT 1 FROM saves WHERE user_id=? AND version=? AND data=?)").bind(expiredAt,expeditionId,user.id,user.id,expiredSave.version+1,expiredText)
    ]);
    if(!batch[0]?.meta?.changes||!batch[1]?.meta?.changes)return json({error:"Conflicto al recuperar la expedición caducada."},409);
    await syncSaveCheckMaxShips(db,user.id,expiredSave.data,expiredAt);
    return json({ok:true,expired:true,data:JSON.stringify(expiredSave.data),version:expiredSave.version+1,result:{event:"expired",found:{metal:0,crystal:0,deut:0,ships:0,token:0,dark:0}}});
  }

  const lastClaim = await db.prepare("SELECT MAX(rolled_at) AS rolled_at FROM expeditions WHERE user_id = ?")
    .bind(user.id).first<{ rolled_at: number | null }>();
  if (action !== "accelerated-claim" && lastClaim?.rolled_at != null && current - lastClaim.rolled_at < EXPEDITION_CLAIM_COOLDOWN_SECONDS) {
    return json({ error: "Debes esperar 30 segundos entre reclamaciones." }, 429);
  }
  const saved = await readPrizeSave(db,user.id);
  if (!saved) return json({error:"No se encontró la partida."},404);
  const flights = Array.isArray(saved.data.expFlights) ? saved.data.expFlights : [];
  const flightIndex = flights.findIndex((f:any)=>f && f.id===expeditionId);
  if (flightIndex<0) return json({error:"La flota de expedición no está en la partida guardada."},409);
  const flight = flights[flightIndex];
  const planetIndex = Number.isInteger(flight.planetIndex) ? flight.planetIndex : Number(saved.data.active||0);
  const planet = saved.data.planets?.[planetIndex];
  const allowed = ["nc","cz","cr","sp"];
  if (!planet || !flight.sel || typeof flight.sel!=="object") return json({error:"Datos de expedición no válidos."},409);
  const sel:Record<string,number> = {};
  let total=0;
  for (const key of allowed) {
    const amount=Number(flight.sel[key]||0);
    if (!Number.isInteger(amount)||amount<0||amount>1e9) return json({error:"Composición de expedición no válida."},409);
    sel[key]=amount; total+=amount;
  }
  if (total<1) return json({error:"La expedición no contiene naves."},409);
  const tech = (saved.data.planets||[]).filter((p:any)=>!p.moon).reduce((m:number,p:any)=>Math.max(m,Number(p.lvl?.ap)||0),0);
  const L=Math.max(0,Math.min(100,Number(flight.L)||0,tech));
  const empireClass=String(saved.data.empireClass||"");
  const weights={res:35+2*L,ship:10+L,event:Math.max(10,35-3*L)};
  const rand=Math.random()*(weights.res+weights.ship+weights.event);
  let outcome:"res"|"ship"|"event"="event",cursor=rand;
  for(const key of ["res","ship","event"] as const){cursor-=weights[key];if(cursor<0){outcome=key;break;}}
  const found={metal:0,crystal:0,deut:0,ships:0,token:0,dark:0};
  let event="none", lost:Record<string,number>={};
  if(outcome==="res"){
    const resources=["metal","crystal","deut"] as const;
    const kind=resources[Math.floor(Math.random()*resources.length)];
    const amount=Math.floor((2000+Math.random()*8000)*(1+0.1*L)*(1+total/50)*(empireClass==="discoverer"?1.2:1));
    const store=kind==="metal"?"sm":kind==="crystal"?"sc":"tk";
    const cap=capOfSave(Number(planet.lvl?.[store]||0));
    const before=Math.max(0,Number(planet.res?.[kind])||0);
    found[kind]=Math.max(0,Math.min(amount,cap-before));
    planet.res[kind]=before+found[kind];
    event="resources";
  } else if(outcome==="ship"){
    const key=Math.random()<0.5?"nc":"cz";
    planet.fleet[key]=(Number(planet.fleet?.[key])||0)+1;
    found.ships=1; event="ship";
  } else if(Math.random()<0.5){
    let left=Math.max(1,Math.round(total*0.2));
    for(const key of allowed){
      const take=Math.min(sel[key],left);
      sel[key]-=take; left-=take;
      if(take>0) lost[key]=take;
    }
    event="pirates";
  } else event="anomaly";
  for(const key of allowed) planet.fleet[key]=(Number(planet.fleet?.[key])||0)+(sel[key]||0);
  flights.splice(flightIndex,1);
  saved.data.expFlights=flights;
  const mul=(await vipUntilFor(db,user.id))>Date.now()?VIP_CHANCE_MUL:1;
  if(Math.random()<EXP_CHANCE.token*mul) found.token=await takeFromReserve(db,"token");
  if(Math.random()<EXP_CHANCE.dark*mul) found.dark=await takeFromReserve(db,"dark");
  const claimAt=current;
  const claimText=JSON.stringify(saved.data);
  const results=await db.batch([
    db.prepare("UPDATE saves SET data=?,version=version+1,updated_at=? WHERE user_id=? AND version=? AND EXISTS(SELECT 1 FROM expeditions WHERE id=? AND user_id=? AND rolled_at IS NULL AND ends_at<=? AND ends_at>?)")
      .bind(claimText,claimAt,user.id,saved.version,expeditionId,user.id,claimAt,claimAt-EXPEDITION_EXPIRY_SECONDS),
    db.prepare("UPDATE expeditions SET rolled_at=? WHERE id=? AND user_id=? AND rolled_at IS NULL AND ends_at<=? AND ends_at>? AND EXISTS(SELECT 1 FROM saves WHERE user_id=? AND version=? AND data=?)")
      .bind(claimAt,expeditionId,user.id,claimAt,claimAt-EXPEDITION_EXPIRY_SECONDS,user.id,saved.version+1,claimText)
  ]);
  if(!results[0]?.meta?.changes||!results[1]?.meta?.changes) return json({error:"Conflicto al resolver la expedición. Actualiza la partida e inténtalo de nuevo."},409);
  await syncSaveCheckMaxShips(db,user.id,saved.data,claimAt);
  const balance=found.token>0?await creditToken(db,user.id,found.token,"Hallazgo de expedición"):await ensureWallet(db,user.id);
  const darkBalance=found.dark>0?await creditDark(db,user.id,found.dark,"Hallazgo de expedición"):
    (await db.prepare("SELECT dark FROM wallets WHERE user_id=?").bind(user.id).first<{dark:number}>())?.dark??0;
  return json({ok:true,data:JSON.stringify(saved.data),version:saved.version+1,balance,darkBalance,
    result:{outcome,event,found,lost,total,level:L}});

};

// Reservas de expedición (solo administración). Cantidad disponible y rango de cada hallazgo.
const RESERVE_KINDS = ["token", "dark"];

const reservesGet: Route = async (request, db, env) => {
  const gate = await adminGate(request, db, env);
  if ("res" in gate) return gate.res;
  const rows = await db.prepare("SELECT kind, amount, min_amt, max_amt FROM reserves").bind()
    .all<{ kind: string; amount: number; min_amt: number; max_amt: number }>();
  const reserves: Record<string, { amount: number; min: number; max: number }> = {
    token: { amount: 0, min: 0, max: 0 },
    dark: { amount: 0, min: 0, max: 0 },
  };
  for (const r of rows.results) reserves[r.kind] = { amount: r.amount, min: r.min_amt, max: r.max_amt };
  return json({ reserves });
};

const reservesSet: Route = async (request, db, env) => {
  const gate = await adminGate(request, db, env);
  if ("res" in gate) return gate.res;
  const body = await readJson(request);
  const kind = String(body?.kind ?? "");
  if (!RESERVE_KINDS.includes(kind)) return json({ error: "Reserva no válida" }, 400);
  const amount = Number(body?.amount);
  const min = Number(body?.min);
  const max = Number(body?.max);
  if (![amount, min, max].every((n) => Number.isFinite(n) && n >= 0 && n <= 1e12)) {
    return json({ error: "Cantidades no válidas" }, 400);
  }
  if (min > max) return json({ error: "El mínimo no puede ser mayor que el máximo" }, 400);
  await db.prepare(`INSERT INTO reserves (kind, amount, min_amt, max_amt, updated_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(kind) DO UPDATE SET amount = excluded.amount, min_amt = excluded.min_amt,
        max_amt = excluded.max_amt, updated_at = excluded.updated_at`)
    .bind(kind, Math.round(amount * 1000000) / 1000000, min, max, now()).run();
  return json({ ok: true });
};

// ----- Premios del panel: saldos de la cuenta, almacén y VIP. Solo administración o ayudantes con permiso. -----
const PRIZE_KINDS = ["metal", "crystal", "deut", "token", "dark", "vip"];
const PRIZE_RES_KEYS = ["metal", "crystal", "deut"];
const PRIZE_STORE_KEY: Record<string, string> = { metal: "sm", crystal: "sc", deut: "tk" };
const PRIZE_MAX_AMOUNT = 1_000_000_000;
const PRIZE_MAX_DAYS = 3650;
const PRIZE_MAX_LEVEL = 200;
const PRIZE_NOTE_MAX = 120;
const DAY_MS = 86400000;

// Misma fórmula que el juego para la capacidad de un almacén.
function storageCap(level: number): number {
  return 100000 + 50000 * Math.floor(Math.pow(1.6, level));
}
function prizePlanetResourceState(planet: any, kind: string): { stock: number; cap: number } {
  const storeKey = PRIZE_STORE_KEY[kind];
  return {
    stock: Number(planet?.res?.[kind] || 0),
    cap: storageCap(Number(planet?.lvl?.[storeKey] || 0)),
  };
}

async function prizeGate(request: Request, db: DB, env: ApiEnv): Promise<{ user: User } | { res: Response }> {
  const user = await currentUser(request, db);
  if (!user || (user.role !== "admin" && user.role !== "assistant")) return { res: json({ error: "No autorizado" }, 403) };
  if (!(await panelUnlocked(request, env))) return { res: json({ error: "Panel bloqueado" }, 403) };
  if (user.role === "assistant") {
    const perm = await db.prepare("SELECT section FROM assistant_permissions WHERE user_id = ? AND section = 'premios'")
      .bind(user.id).first();
    if (!perm) return { res: json({ error: "No tienes permiso para asignar premios" }, 403) };
  }
  return { user };
}

async function prizesEnabled(db: DB): Promise<boolean> {
  const row = await db.prepare("SELECT value FROM app_flags WHERE key = 'prizes_enabled'").bind()
    .first<{ value: string }>();
  return !row || row.value === "1";
}

async function prizeTarget(db: DB, email: string): Promise<{ id: string; email: string } | null> {
  if (!email) return null;
  const row = await db.prepare("SELECT id, email FROM users WHERE email = ?").bind(email)
    .first<{ id: string; email: string }>();
  return row ?? null;
}

async function readPrizeSave(db: DB, userId: string): Promise<{ data: any; version: number } | null> {
  const row = await db.prepare("SELECT data, version FROM saves WHERE user_id = ?").bind(userId)
    .first<{ data: string; version: number }>();
  if (!row) return null;
  return { data: JSON.parse(row.data), version: row.version };
}

async function writePrizeSave(db: DB, userId: string, data: any, version: number): Promise<boolean> {
  const upd = await db.prepare("UPDATE saves SET data = ?, version = version + 1, updated_at = ? WHERE user_id = ? AND version = ?")
    .bind(JSON.stringify(data), now(), userId, version).run();
  return !!(upd.meta && upd.meta.changes);
}
async function writePrizeSaveAndLog(
  db: DB, userId: string, data: any, version: number, kind: string, amount: number, note: string, givenBy: string
): Promise<boolean> {
  const createdAt = now();
  const result = await db.batch([
    db.prepare("UPDATE saves SET data = ?, version = version + 1, updated_at = ? WHERE user_id = ? AND version = ?")
      .bind(JSON.stringify(data), createdAt, userId, version),
    db.prepare(`INSERT INTO prizes (user_id, kind, amount, note, given_by, created_at)
      SELECT ?, ?, ?, ?, ?, ? WHERE EXISTS (
        SELECT 1 FROM saves WHERE user_id = ? AND version = ?
      )`)
      .bind(userId, kind, amount, note, givenBy, createdAt, userId, version + 1),
  ]);
  return !!(result[0]?.meta?.changes && result[1]?.meta?.changes);
}

async function logPrize(db: DB, userId: string, kind: string, amount: number, note: string, givenBy: string): Promise<void> {
  await db.prepare("INSERT INTO prizes (user_id, kind, amount, note, given_by, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(userId, kind, amount, note, givenBy, now()).run();
}

const prizeLookup: Route = async (request, db, env) => {
  const user = await currentUser(request, db);
  if (!user || (user.role !== "admin" && user.role !== "assistant")) return json({ error: "No autorizado" }, 403);
  if (!(await panelUnlocked(request, env))) return json({ error: "Panel bloqueado" }, 403);
  if (user.role === "assistant") {
    const perm = await db.prepare("SELECT 1 AS ok FROM assistant_permissions WHERE user_id = ? AND section IN ('premios','edificios') LIMIT 1")
      .bind(user.id).first();
    if (!perm) return json({ error: "No tienes permiso para consultar premios o niveles" }, 403);
  }
  const body = await readJson(request);
  const email = normEmail(body?.email);
  if (!email) return json({ error: "Correo no válido" }, 400);
  const target = await prizeTarget(db, email);
  if (!target) return json({ error: "No hay ninguna cuenta con ese correo" }, 404);
  const token = await ensureWallet(db, target.id);
  const darkRow = await db.prepare("SELECT dark FROM wallets WHERE user_id = ?").bind(target.id).first<{ dark: number }>();
  const save = await readPrizeSave(db, target.id);
  const planets = save?.data.planets.map((p: any, index: number) => ({
    index, name: p.name, moon: !!p.moon,
    stock: Object.fromEntries(PRIZE_RES_KEYS.map(k => [k, prizePlanetResourceState(p, k).stock])),
    storage: Object.fromEntries(PRIZE_RES_KEYS.map(k => [k, {
      level: Number(p.lvl?.[PRIZE_STORE_KEY[k]] || 0),
      cap: prizePlanetResourceState(p, k).cap,
    }])),
  })) || [];
  const planet = planets[0] || null;
  return json({
    account: { email: target.email },
    token,
    dark: darkRow?.dark ?? 0,
    vipUntil: await vipUntilFor(db, target.id),
    hasSave: !!save,
    planet,
    planets,
    enabled: await prizesEnabled(db),
  });
};

const prizeGrant: Route = async (request, db, env) => {
  const gate = await prizeGate(request, db, env);
  if ("res" in gate) return gate.res;
  if (!(await prizesEnabled(db))) return json({ error: "Los premios están desactivados" }, 403);
  const body = await readJson(request);
  const target = await prizeTarget(db, normEmail(body?.email));
  if (!target) return json({ error: "No hay ninguna cuenta con ese correo" }, 404);
  const kind = String(body?.kind ?? "");
  const amount = Number(body?.amount);
  const note = String(body?.note ?? "").trim().slice(0, PRIZE_NOTE_MAX);
  if (!PRIZE_KINDS.includes(kind)) return json({ error: "Premio no válido" }, 400);
  const max = kind === "vip" ? PRIZE_MAX_DAYS : PRIZE_MAX_AMOUNT;
  if (!Number.isInteger(amount) || amount < 1 || amount > max) return json({ error: "Cantidad no válida" }, 400);

  if (PRIZE_RES_KEYS.includes(kind)) {
    const save = await readPrizeSave(db, target.id);
    if (!save) return json({ error: "La cuenta todavía no tiene partida: el jugador debe entrar al juego una vez." }, 409);
    const planetIndex = Number.isInteger(body?.planetIndex) ? Number(body.planetIndex) : 0;
    const planet = save.data.planets?.[planetIndex];
    if (!planet) return json({ error: "No existe ese planeta." }, 404);
    const local = prizePlanetResourceState(planet, kind);
    if (local.stock + amount > local.cap) {
      return json({ error: `Supera la capacidad del almacén de este planeta. Lo máximo que puedes dar ahora es ${Math.max(0, local.cap - local.stock)}.` }, 409);
    }
    planet.res[kind] = local.stock + amount;
    if (!(await writePrizeSaveAndLog(db, target.id, save.data, save.version, kind, amount, note, gate.user.email))) {
      return json({ error: "La partida del jugador cambió al mismo tiempo. Inténtalo de nuevo." }, 409);
    }
  } else if (kind === "token") {
    await creditToken(db, target.id, amount, `Premio: ${note || "sin nota"}`.slice(0, MAX_REASON));
  } else if (kind === "dark") {
    await creditDark(db, target.id, amount, `Premio: ${note || "sin nota"}`.slice(0, MAX_REASON));
  } else {
    const start = Math.max(await vipUntilFor(db, target.id), Date.now());
    await db.prepare("INSERT INTO vip (user_id, until_ms) VALUES (?, ?) ON CONFLICT(user_id) DO UPDATE SET until_ms = excluded.until_ms")
      .bind(target.id, start + amount * DAY_MS).run();
  }
  if (!PRIZE_RES_KEYS.includes(kind)) await logPrize(db, target.id, kind, amount, note, gate.user.email);
  return json({ ok: true });
};

// Sube o baja el nivel del almacén del planeta principal. Si baja, lo que pase del nuevo límite se recorta.
const prizeStorage: Route = async (request, db, env) => {
  const gate = await prizeGate(request, db, env);
  if ("res" in gate) return gate.res;
  if (!(await prizesEnabled(db))) return json({ error: "Los premios están desactivados" }, 403);
  const body = await readJson(request);
  const target = await prizeTarget(db, normEmail(body?.email));
  if (!target) return json({ error: "No hay ninguna cuenta con ese correo" }, 404);
  const kind = String(body?.kind ?? "");
  const level = Number(body?.level);
  const note = String(body?.note ?? "").trim().slice(0, PRIZE_NOTE_MAX);
  if (!PRIZE_RES_KEYS.includes(kind)) return json({ error: "Almacén no válido" }, 400);
  if (!Number.isInteger(level) || level < 0 || level > PRIZE_MAX_LEVEL) return json({ error: "Nivel no válido" }, 400);
  const save = await readPrizeSave(db, target.id);
  if (!save) return json({ error: "La cuenta todavía no tiene partida: el jugador debe entrar al juego una vez." }, 409);
  const planetIndex = Number.isInteger(body?.planetIndex) ? Number(body.planetIndex) : 0;
  const planet = save.data.planets?.[planetIndex];
  if (!planet) return json({ error: "No existe ese planeta." }, 404);
  const before = prizePlanetResourceState(planet, kind);
  planet.lvl = { ...(planet.lvl || {}), [PRIZE_STORE_KEY[kind]]: level };
  const after = prizePlanetResourceState(planet, kind);
  const clipped = before.stock > after.cap;
  planet.res[kind] = Math.min(before.stock, after.cap);
  const cap = after.cap;
  if (!(await writePrizeSaveAndLog(db, target.id, save.data, save.version, "almacen:" + kind, level, note, gate.user.email))) {
    return json({ error: "La partida del jugador cambió al mismo tiempo. Inténtalo de nuevo." }, 409);
  }
  return json({ ok: true, cap, clipped });
};

// Ajusta cualquier nivel de edificio o tecnología desde Asignar premios.
const prizeBuilding: Route = async (request, db, env) => {
  const user = await currentUser(request, db);
  if (!user || (user.role !== "admin" && user.role !== "assistant")) return json({ error: "No autorizado" }, 403);
  if (!(await panelUnlocked(request, env))) return json({ error: "Panel bloqueado" }, 403);
  if (user.role === "assistant") {
    const perm = await db.prepare("SELECT 1 AS ok FROM assistant_permissions WHERE user_id = ? AND section = 'edificios'")
      .bind(user.id).first();
    if (!perm) return json({ error: "No tienes permiso para subir niveles de edificios" }, 403);
  }
  if (!(await prizesEnabled(db))) return json({ error: "Los premios están desactivados" }, 403);
  const body = await readJson(request);
  const target = await prizeTarget(db, normEmail(body?.email));
  if (!target) return json({ error: "No hay ninguna cuenta con ese correo" }, 404);
  const key = String(body?.kind ?? "");
  const planetIndex = Number(body?.planetIndex);
  const level = Number(body?.level);
  if (!SAVE_LEVEL_KEYS.includes(key)) return json({ error: "Edificio o tecnología no válido" }, 400);
  if (!Number.isInteger(planetIndex) || planetIndex < 0) return json({ error: "Planeta no válido" }, 400);
  if (!Number.isInteger(level) || level < 0 || level > PRIZE_MAX_LEVEL) return json({ error: "Nivel no válido" }, 400);
  const save = await readPrizeSave(db, target.id);
  if (!save || !Array.isArray(save.data.planets) || !save.data.planets[planetIndex]) {
    return json({ error: "No existe ese planeta en la partida." }, 404);
  }
  const techKeys = ["en","cm","bl","es","cp","ap","lz","io","pl","im","hd","hy","gv"];
  if (techKeys.includes(key)) {
    save.data.planets.forEach((p: any) => { if (!p.moon) p.lvl = { ...(p.lvl || {}), [key]: level }; });
  } else {
    const p = save.data.planets[planetIndex];
    p.lvl = { ...(p.lvl || {}), [key]: level };
  }
  if (!(await writePrizeSaveAndLog(db, target.id, save.data, save.version, "edificio:" + key + ":" + planetIndex, level, "Nivel asignado desde administración", user.email))) {
    return json({ error: "La partida cambió al mismo tiempo. Inténtalo de nuevo." }, 409);
  }
  return json({ ok: true });
};

const prizeLog: Route = async (request, db, env) => {
  const gate = await prizeGate(request, db, env);
  if ("res" in gate) return gate.res;
  const rows = await db.prepare(`SELECT u.email AS email, p.kind AS kind, p.amount AS amount, p.note AS note,
      p.given_by AS given_by, p.created_at AS created_at FROM prizes p JOIN users u ON u.id = p.user_id
      ORDER BY p.id DESC LIMIT 100`).bind()
    .all<{ email: string; kind: string; amount: number; note: string; given_by: string; created_at: number }>();
  return json({ enabled: await prizesEnabled(db), prizes: rows.results });
};

// Interruptor de premios (modo prueba). Solo el administrador.
const prizeToggle: Route = async (request, db, env) => {
  const gate = await adminGate(request, db, env);
  if ("res" in gate) return gate.res;
  const body = await readJson(request);
  const enabled = body?.enabled === true;
  await db.prepare("INSERT INTO app_flags (key, value) VALUES ('prizes_enabled', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .bind(enabled ? "1" : "0").run();
  return json({ ok: true, enabled });
};


const researchAccelerate: Route = async (request, db) => {
  const user=await currentUser(request,db);if(!user)return json({error:"No autorizado"},401);
  const body=await readJson(request),id=String(body?.id??""),target=Number(body?.target);
  if(!RESEARCH_IDS.includes(id)||!Number.isInteger(target)||target<1||target>100)return json({error:"Investigación no válida."},400);
  const current=now();await processUserTimedState(db,user.id,current,true);
  const saved=await readPrizeSave(db,user.id);if(!saved)return json({error:"No se encontró la partida."},404);
  const q=saved.data.resQueue?.[0];if(!q||q.id!==id||Number(q.target)!==target)return json({error:"Solo puedes acelerar la investigación activa."},409);
  const researchReceiptError=await activeQueueReceiptError(db,user.id,q,target,null);if(researchReceiptError)return json({error:researchReceiptError},409);
  const key=researchQueueKey(id,target);
  const clock=await db.prepare("SELECT started_at FROM save_queue_checks WHERE user_id=? AND queue_key=?").bind(user.id,key).first<{started_at:number}>();
  if(!clock)return json({error:"No se encontró el reloj de investigación."},409);
  await ensureWallet(db,user.id);
  const spend=await db.prepare("UPDATE wallets SET dark=ROUND(dark-1,6),updated_at=? WHERE user_id=? AND dark>=1").bind(current,user.id).run();
  if(!spend.meta?.changes){const bal=await db.prepare("SELECT dark FROM wallets WHERE user_id=?").bind(user.id).first<{dark:number}>();return json({error:"Necesitas 1 materia oscura para acelerar.",dark:bal?.dark??0},409);}
  const balance=(await db.prepare("SELECT dark FROM wallets WHERE user_id=?").bind(user.id).first<{dark:number}>())?.dark??0;
  for(const p of saved.data.planets||[])if(!p.moon)p.lvl[id]=Math.max(Number(p.lvl?.[id])||0,target);
  saved.data.resQueue.shift();
  if(!(await writePrizeSave(db,user.id,saved.data,saved.version))){const refunded=await creditDark(db,user.id,1,"Reembolso por conflicto al acelerar investigación");return json({error:"No se pudo completar la investigación. La materia oscura fue devuelta.",dark:refunded},409);}
  await db.prepare("DELETE FROM save_queue_checks WHERE user_id=? AND queue_key=?").bind(user.id,key).run();
  let cursor=current;
  for(const item of saved.data.resQueue||[]){const k=researchQueueKey(item.id,item.target);await db.prepare("INSERT INTO save_queue_checks(user_id,queue_key,started_at) VALUES(?,?,?) ON CONFLICT(user_id,queue_key) DO UPDATE SET started_at=excluded.started_at").bind(user.id,k,cursor).run();cursor+=researchSeconds(item.id,item.target);}
  await db.prepare("INSERT INTO dark_moves(user_id,delta,reason,balance_after,created_at) VALUES(?,?,?,?,?)").bind(user.id,-1,"Aceleración de investigación · "+id+" nivel "+target,balance,current).run();
  return json({ok:true,dark:balance,data:JSON.stringify(saved.data),version:saved.version+1,completed:{id,target}});
};
const buildAccelerate: Route = async (request, db) => {
  const user=await currentUser(request,db);if(!user)return json({error:"No autorizado"},401);
  const body=await readJson(request),id=String(body?.id??""),planetIndex=Number(body?.planetIndex);
  if(!SAVE_BUILD_KEYS.includes(id)||!Number.isInteger(planetIndex)||planetIndex<0||planetIndex>=20)return json({error:"Construcción o planeta no válido."},400);
  const current=now();await processUserTimedState(db,user.id,current,true);
  const saved=await readPrizeSave(db,user.id);if(!saved)return json({error:"No se encontró la partida."},404);
  const planet=saved.data.planets?.[planetIndex];if(!planet?.queue||planet.queue.id!==id)return json({error:"Solo puedes acelerar la construcción activa."},409);
  const buildReceiptError=await activeQueueReceiptError(db,user.id,planet.queue,(Number(planet.lvl?.[id])||0)+1,planetIndex);if(buildReceiptError)return json({error:buildReceiptError},409);
  await ensureWallet(db,user.id);
  const spend=await db.prepare("UPDATE wallets SET dark=ROUND(dark-1,6),updated_at=? WHERE user_id=? AND dark>=1").bind(current,user.id).run();
  if(!spend.meta?.changes){const bal=await db.prepare("SELECT dark FROM wallets WHERE user_id=?").bind(user.id).first<{dark:number}>();return json({error:"Necesitas 1 materia oscura para acelerar.",dark:bal?.dark??0},409);}
  const balance=(await db.prepare("SELECT dark FROM wallets WHERE user_id=?").bind(user.id).first<{dark:number}>())?.dark??0;
  const completedId=planet.queue.id;planet.lvl[completedId]=(Number(planet.lvl[completedId])||0)+1;
  planet.queue=(planet.queueExtra||[]).shift()||null;
  let cursor=Number(saved.data.simSec)||0,realCursor=current;
  const pending=[planet.queue,...(planet.queueExtra||[])].filter(Boolean);
  for(const q of pending){const seconds=Math.max(1,Number(q.total)||saveLevelBuildSeconds(q.id,(Number(planet.lvl?.[q.id])||0)+1,planet.lvl||{}));q.total=seconds;realCursor+=seconds;q.end=cursor+Math.max(0,realCursor-current);cursor=q.end;}
  if(!pending.length)delete planet.queueExtra;
  if(!(await writePrizeSave(db,user.id,saved.data,saved.version))){const refunded=await creditDark(db,user.id,1,"Reembolso por conflicto al acelerar construcción");return json({error:"No se pudo completar la construcción. La materia oscura fue devuelta.",dark:refunded},409);}
  if(planet.queue)await db.prepare("INSERT INTO save_queue_checks(user_id,queue_key,started_at) VALUES(?,?,?) ON CONFLICT(user_id,queue_key) DO UPDATE SET started_at=excluded.started_at").bind(user.id,"b:"+planetIndex,current).run();
  else await db.prepare("DELETE FROM save_queue_checks WHERE user_id=? AND queue_key=?").bind(user.id,"b:"+planetIndex).run();
  await db.prepare("INSERT INTO dark_moves(user_id,delta,reason,balance_after,created_at) VALUES(?,?,?,?,?)").bind(user.id,-1,"Aceleración de construcción · "+completedId,balance,current).run();
  return json({ok:true,dark:balance,data:JSON.stringify(saved.data),version:saved.version+1,completed:{id:completedId,planetIndex}});
};
const unitAccelerate = async (request: Request, db: DB, defenseOnly = false): Promise<Response> => {
  const user=await currentUser(request,db);if(!user)return json({error:"No autorizado"},401);
  const body=await readJson(request),planetIndex=Number(body?.planetIndex);
  if(!Number.isInteger(planetIndex)||planetIndex<0||planetIndex>=20)return json({error:"Planeta no válido."},400);
  const current=now();await processUserTimedState(db,user.id,current,true);
  const saved=await readPrizeSave(db,user.id);if(!saved)return json({error:"No se encontró la partida."},404);
  const planet=saved.data.planets?.[planetIndex],order=planet?.shipQueue?.[0];
  const defenseIds=["lm","ll","lg","gc","ci","cpl","cs","cg","mi"];
  if(!order||!SAVE_UNIT_KEYS.includes(order.id)||!Number.isInteger(order.n)||order.n<1||(defenseOnly?!defenseIds.includes(order.id):defenseIds.includes(order.id)))return json({error:defenseOnly?"No hay una orden activa válida de defensas planetarias.":"No hay una orden activa válida de naves en el astillero."},409);
  await ensureWallet(db,user.id);
  const spend=await db.prepare("UPDATE wallets SET dark=ROUND(dark-1,6),updated_at=? WHERE user_id=? AND dark>=1").bind(current,user.id).run();
  if(!spend.meta?.changes){const bal=await db.prepare("SELECT dark FROM wallets WHERE user_id=?").bind(user.id).first<{dark:number}>();return json({error:"Necesitas 1 materia oscura para acelerar la orden.",dark:bal?.dark??0},409);}
  const balance=(await db.prepare("SELECT dark FROM wallets WHERE user_id=?").bind(user.id).first<{dark:number}>())?.dark??0;
  planet.fleet[order.id]=(Number(planet.fleet[order.id])||0)+order.n;planet.shipQueue.shift();
  if(planet.shipQueue.length){let cursor=current;for(const q of planet.shipQueue){q.start=cursor;q.end=cursor+Math.max(1,Number(q.total)||1);cursor=q.end;}}
  if(!(await writePrizeSave(db,user.id,saved.data,saved.version))){const refunded=await creditDark(db,user.id,1,"Reembolso por conflicto al acelerar astillero");return json({error:"No se pudo guardar la aceleración. La materia oscura fue devuelta.",dark:refunded},409);}
  const planetId=saveCheckPlanetId(planet),check=await db.prepare("SELECT max_ships FROM save_checks WHERE user_id=? AND planet_id=?").bind(user.id,planetId).first<{max_ships:string}>();
  let historical:Record<string,number>={};try{historical=JSON.parse(check?.max_ships||"{}");}catch{}
  historical[order.id]=Math.max(Number(historical[order.id])||0,Number(planet.fleet[order.id])||0);
  await db.prepare("INSERT INTO save_checks(user_id,planet_id,metal,crystal,deuterium,max_ships,checked_at) VALUES(?,?,?,?,?,?,?) ON CONFLICT(user_id,planet_id) DO UPDATE SET metal=excluded.metal,crystal=excluded.crystal,deuterium=excluded.deuterium,max_ships=excluded.max_ships,checked_at=excluded.checked_at").bind(user.id,planetId,planet.res.metal,planet.res.crystal,planet.res.deut,JSON.stringify(historical),current).run();
  if(planet.shipQueue.length)await db.prepare("INSERT INTO save_queue_checks(user_id,queue_key,started_at) VALUES(?,?,?) ON CONFLICT(user_id,queue_key) DO UPDATE SET started_at=excluded.started_at").bind(user.id,"s:"+planetIndex,current).run();
  else await db.prepare("DELETE FROM save_queue_checks WHERE user_id=? AND queue_key=?").bind(user.id,"s:"+planetIndex).run();
  await db.prepare("INSERT INTO dark_moves(user_id,delta,reason,balance_after,created_at) VALUES(?,?,?,?,?)").bind(user.id,-1,"Aceleración de astillero · "+order.id+" x"+order.n,balance,current).run();
  return json({ok:true,dark:balance,data:JSON.stringify(saved.data),version:saved.version+1,completed:{id:order.id,n:order.n}});
};
const shipAccelerate: Route = (request, db) => unitAccelerate(request, db, false);
const defenseAccelerate: Route = (request, db) => unitAccelerate(request, db, true);

const SERVER_COMBAT:Record<string,{a:number;sh:number;s:number;cargo:number;metal:number;crystal:number}> = {
  nc:{a:0,sh:10,s:4000,cargo:5000,metal:2000,crystal:2000},
  ng:{a:5,sh:25,s:12000,cargo:25000,metal:6000,crystal:6000},
  cz:{a:50,sh:10,s:4000,cargo:50,metal:3000,crystal:1000},
  ch:{a:150,sh:25,s:10000,cargo:100,metal:6000,crystal:4000},
  cr:{a:400,sh:50,s:27000,cargo:800,metal:20000,crystal:7000},
  bt:{a:1000,sh:200,s:60000,cargo:1500,metal:45000,crystal:15000},
  ac:{a:700,sh:400,s:80000,cargo:500,metal:30000,crystal:40000},
  bm:{a:1000,sh:500,s:75000,cargo:500,metal:50000,crystal:25000},
  de:{a:2000,sh:500,s:110000,cargo:2000,metal:60000,crystal:50000},
  dr:{a:200000,sh:500,s:900000,cargo:1000000,metal:5000000,crystal:4000000},
  rc:{a:0,sh:10,s:16000,cargo:20000,metal:10000,crystal:6000},
  sp:{a:0,sh:0,s:100,cargo:0,metal:0,crystal:1000},
  co:{a:0,sh:10,s:3000,cargo:0,metal:10000,crystal:20000},
  lm:{a:80,sh:20,s:2000,cargo:0,metal:2000,crystal:0},
  ll:{a:150,sh:25,s:2000,cargo:0,metal:1500,crystal:500},
  lg:{a:200,sh:100,s:8000,cargo:0,metal:6000,crystal:2000},
  gc:{a:1100,sh:200,s:35000,cargo:0,metal:20000,crystal:15000},
  ci:{a:150,sh:500,s:8000,cargo:0,metal:2000,crystal:6000},
  cpl:{a:3000,sh:300,s:100000,cargo:0,metal:50000,crystal:50000},
  cs:{a:0,sh:2000,s:20000,cargo:0,metal:0,crystal:20000},
  cg:{a:0,sh:500,s:100000,cargo:0,metal:20000,crystal:20000}
};
const SERVER_TECH_UNIT:Record<string,string>={ll:"lz",lg:"lz",ci:"io",cpl:"pl",bm:"pl"};
function serverRng(seed:number):()=>number{
  let a=seed>>>0;
  return ()=>{a=(a+0x6D2B79F5)|0;let t=Math.imul(a^(a>>>15),1|a);t=(t+Math.imul(t^(t>>>7),61|t))^t;return ((t^(t>>>14))>>>0)/4294967296;};
}
function serverPlanet(id:string):any|null{
  const m=/^(\d+):(\d+):(\d+)$/.exec(id);
  if(!m)return null;
  const g=Number(m[1]),s=Number(m[2]),p=Number(m[3]);
  if(g<1||g>9||s<1||s>499||p<1||p>15)return null;
  return {id,occupied:false};
}
function serverApplyDamage(units:any[],damage:number):void{
  const total=units.reduce((n,u)=>n+Math.max(0,u.hp),0);
  if(damage<=0||total<=0)return;
  for(const u of units){if(u.hp<=0||u.n<=0)continue;const share=damage*(u.hp/total);const absorbed=Math.min(share,u.sp);u.sp-=absorbed;u.hp=Math.max(0,u.hp-(share-absorbed));u.n=Math.ceil(u.hp/u.s-1e-9);}
}
function serverCombat(att:any,attTech:any,def:any,defTech:any,bonusAtt:number,bonusDef=1):any{
  const make=(src:any,tech:any,bonus:number)=>Object.keys(SERVER_COMBAT).filter(k=>(Number(src[k])||0)>0).map(k=>{
    const c=SERVER_COMBAT[k],unitTech=SERVER_TECH_UNIT[k],tm=unitTech?(Number(tech[unitTech])||0):0;
    const shield=(1+0.1*(Number(tech.escudos)||0))*bonus,structure=1+0.1*(Number(tech.blindaje)||0);
    const attack=(1+0.1*(Number(tech.armas)||0))*(1+0.05*tm)*bonus,n=Number(src[k]);
    return {k,n0:n,n,a:c.a*attack,sh:c.sh*shield,s:c.s*structure,hp:n*c.s*structure,sp:0};
  });
  const A=make(att,attTech,bonusAtt),D=make(def,defTech,bonusDef),alive=(list:any[])=>list.reduce((n,u)=>n+u.n,0),log:string[]=[];
  for(let round=1;round<=6;round++){
    if(alive(A)<=0||alive(D)<=0)break;
    A.forEach(u=>u.sp=u.n*u.sh);D.forEach(u=>u.sp=u.n*u.sh);
    const da=A.reduce((n,u)=>n+u.n*u.a,0),dd=D.reduce((n,u)=>n+u.n*u.a,0);
    serverApplyDamage(D,da);serverApplyDamage(A,dd);
    log.push("Ronda "+round+": el atacante inflige "+Math.floor(da)+" de daño y el defensor "+Math.floor(dd)+".");
  }
  const aStart:any={},aEnd:any={},dStart:any={},dEnd:any={};
  A.forEach(u=>{aStart[u.k]=u.n0;aEnd[u.k]=u.n;});D.forEach(u=>{dStart[u.k]=u.n0;dEnd[u.k]=u.n;});
  const aN=alive(A),dN=alive(D),aHp=A.reduce((n,u)=>n+u.hp,0),dHp=D.reduce((n,u)=>n+u.hp,0);
  const share=aHp+dHp>0?aHp/(aHp+dHp):0.5;
  const winner=aN>0&&dN===0?"attacker":dN>0&&aN===0?"defender":aN===0&&dN===0?"draw":Math.abs(share-0.5)<0.05?"draw":share>0.5?"attacker":"defender";
  let lostA=0,lostD=0,debrisM=0,debrisC=0;
  A.forEach(u=>lostA+=u.n0-u.n);D.forEach(u=>lostD+=u.n0-u.n);
  [...A,...D].forEach(u=>{if(["lm","ll","lg","gc","ci","cpl","cs","cg"].includes(u.k))return;const lost=u.n0-u.n,c=SERVER_COMBAT[u.k];debrisM+=lost*c.metal*0.3;debrisC+=lost*c.crystal*0.3;});
  return {winner,winPct:Math.round(share*100),aStart,aEnd,dStart,dEnd,lostA,lostD,debris:{metal:Math.floor(debrisM),crystal:Math.floor(debrisC)},log};
}
const fleetResolve:Route=async(request,db)=>{
  const user=await currentUser(request,db);if(!user)return json({error:"No autorizado"},401);
  const body=await readJson(request),moveId=String(body?.moveId||"");
  if(!moveId||moveId.length>128)return json({error:"Movimiento no válido."},400);
  await processUserTimedState(db,user.id,now(),true);
  const saved=await readPrizeSave(db,user.id);if(!saved)return json({error:"No se encontró la partida."},404);
  const moves=Array.isArray(saved.data.moves)?saved.data.moves:[];
  const currentMs=Date.now();
  const move=moves.find((m:any)=>m&&m.id===moveId&&m.owner==="own");
  if(!move||move.owner!=="own"||move.phase!=="out"||!["attack","recycle"].includes(String(move.mission)))return json({error:"La misión ya no está activa."},409);
  if(Number(move.endAt)>currentMs)return json({error:"La flota todavía está en camino."},425);
  const originPlanet=saved.data.planets?.[Number(move.planet)];
  if(!originPlanet||!Number.isInteger(Number(move.planet)))return json({error:"No se encontró el planeta de origen del ataque."},409);
  const targetId=String(move.target||"");
  if(move.mission==="recycle"){
    if(!/^\d+:\d+:\d+$/.test(targetId)||!Number.isInteger(move.fleet?.rc)||move.fleet.rc<1)return json({error:"Orden de reciclaje no válida."},409);
    const debris=saved.data.debris||{},field=debris[targetId];
    const capacity=Number(move.fleet.rc)*20000*(1+0.05*Math.max(0,...(saved.data.planets||[]).filter((p:any)=>!p.moon).map((p:any)=>Number(p.lvl?.hy)||0)));
    const total=Math.max(0,Number(field?.metal)||0)+Math.max(0,Number(field?.crystal)||0),take=Math.min(total,capacity);
    const cargo={metal:0,crystal:0,deut:0};
    if(field&&total>0&&take>0){
      cargo.metal=Math.floor(take*(Number(field.metal)||0)/total);
      cargo.crystal=Math.floor(take*(Number(field.crystal)||0)/total);
      field.metal=Math.max(0,(Number(field.metal)||0)-cargo.metal);
      field.crystal=Math.max(0,(Number(field.crystal)||0)-cargo.crystal);
      if(field.metal+field.crystal<=0)delete debris[targetId];
    }
    move.cargo=cargo;move.phase="back";move.endAt=currentMs+Math.max(20,Math.min(86400,Number(move.back)||20))*1000;
    const idx=moves.findIndex((m:any)=>m&&m.id===moveId);if(idx>=0)moves[idx]=move;saved.data.moves=moves;saved.data.debris=debris;
    if(!(await writePrizeSave(db,user.id,saved.data,saved.version)))return json({error:"Conflicto al guardar el reciclaje."},409);
    return json({ok:true,recycled:cargo,data:JSON.stringify(saved.data),version:saved.version+1});
  }
  if(move.mission!=="attack")return json({error:"Esta misión no es un ataque."},409);
  const galaxy=saved.data.galaxy||{},colonies=galaxy.colonies||{};
  saved.data.galaxy=galaxy;
  const base=serverPlanet(targetId);if(!base)return json({error:"Coordenadas del objetivo no válidas."},409);
  const home=()=>{move.phase="back";move.endAt=currentMs+Math.max(20,Math.min(86400,Number(move.back)||20))*1000;};
  if(!base.occupied||colonies[targetId]||(saved.data.planets||[]).some((p:any)=>!p.moon&&p.coords===targetId)){
    home();if(!(await writePrizeSave(db,user.id,saved.data,saved.version)))return json({error:"Conflicto al guardar el regreso."},409);return json({ok:true,skipped:true,data:JSON.stringify(saved.data),version:saved.version+1});
  }
  const dmgMap=galaxy.dmg||{},lootMap=galaxy.looted||{},priorDmg=dmgMap[targetId]||{},priorLoot=lootMap[targetId]||{};
  const targetFleet:any={},targetDef:any={};
  for(const [k,n] of Object.entries(base.fleet||{}))targetFleet[k]=Math.max(0,Number(n)-Number(priorDmg[k]||0));
  for(const [k,n] of Object.entries(base.defense||{}))targetDef[k]=Math.max(0,Number(n)-Number(priorDmg[k]||0));
  const def={...targetFleet,...targetDef},att:any={};
  if(!move.fleet||typeof move.fleet!=="object")return json({error:"Flota atacante no válida."},409);
  for(const [k,n] of Object.entries(move.fleet)){if(!SERVER_COMBAT[k]||!Number.isInteger(n)||Number(n)<0||Number(n)>1e9)return json({error:"Composición de flota no válida."},409);if(Number(n)>0)att[k]=Number(n);}
  if(!Object.keys(att).some(k=>SERVER_COMBAT[k].a>0))return json({error:"No hay naves de combate en la flota."},409);
  const tech:any={};for(const k of ["cp","bl","lz","io","pl","hy"])tech[k]=Math.max(0,...(saved.data.planets||[]).filter((p:any)=>!p.moon).map((p:any)=>Number(p.lvl?.[k])||0));
  const r=serverCombat(att,{armas:tech.cp,escudos:tech.bl,blindaje:0,lz:tech.lz,io:tech.io,pl:tech.pl},def,{},String(saved.data.empireClass||"")==="general"?1.15:1,1);
  const debris=r.debris;
  if(debris.metal+debris.crystal>0){saved.data.debris=saved.data.debris||{};const d=saved.data.debris[targetId]||(saved.data.debris[targetId]={metal:0,crystal:0});d.metal+=debris.metal;d.crystal+=debris.crystal;}
  galaxy.dmg=galaxy.dmg||{};const record=galaxy.dmg[targetId]||(galaxy.dmg[targetId]={});
  for(const k of Object.keys(r.dStart)){const lost=(r.dStart[k]||0)-(r.dEnd[k]||0);if(lost>0)record[k]=(record[k]||0)+lost;}
  const loot={metal:0,crystal:0,deut:0};
  if(r.winner==="attacker"){
    let capacity=Object.keys(r.aEnd).reduce((sum,k)=>sum+(r.aEnd[k]||0)*(SERVER_COMBAT[k]?.cargo||0),0)*(1+0.05*tech.hy);
    for(const k of ["metal","crystal","deut"]){const amount=Math.max(0,Number(base.res[k]||0)-Number(priorLoot[k]||0));const take=Math.min(Math.floor(amount*0.5),Math.max(0,Math.floor(capacity)));loot[k]=take;capacity-=take;}
    galaxy.looted=galaxy.looted||{};const rec=galaxy.looted[targetId]||(galaxy.looted[targetId]={metal:0,crystal:0,deut:0});
    for(const k of ["metal","crystal","deut"])rec[k]=(rec[k]||0)+loot[k];
    saved.data.stats=saved.data.stats||{wins:0,mined:0};saved.data.stats.wins=(saved.data.stats.wins||0)+1;
  }
  move.fleet=Object.fromEntries(Object.entries(r.aEnd).filter(([,n])=>Number(n)>0));
  move.cargo=loot;home();
  const moveIndex=moves.findIndex((m:any)=>m&&m.id===moveId);
  if(moveIndex>=0)moves[moveIndex]=move;
  saved.data.moves=moves;
  const levelPoints=[1000,2000,5000,10000,25000,60000];
  const accountLevel=Math.max(0,Math.min(levelPoints.length-1,Number(saved.data.accountLevel)||0));
  const accumulated=(level:number)=>levelPoints.slice(0,level).reduce((n,v)=>n+v,0);
  if(r.winner==="attacker"){
    saved.data.levelPts=(Number(saved.data.levelPts)||0)+50;
    let lvl=accountLevel;
    while(lvl<levelPoints.length-1&&currentMs-(Number(saved.data.levelSince)||currentMs)>=3*24*3600*1000&&saved.data.levelPts>=levelPoints[lvl]){
      saved.data.levelPts-=levelPoints[lvl];lvl++;saved.data.levelSince=currentMs;saved.data.seasonMax=Math.max(Number(saved.data.seasonMax)||0,lvl);
    }
    saved.data.accountLevel=lvl;
  } else {
    const total=accumulated(accountLevel)+(Number(saved.data.levelPts)||0);
    const vip=Number(saved.data.vipUntil||0)>currentMs;
    const pct=vip?15:30;
    const nextTotal=Math.max(0,total-Math.floor(total*pct/100));
    let lvl=0;while(lvl<levelPoints.length-1&&nextTotal>=accumulated(lvl+1))lvl++;
    if(lvl<accountLevel)saved.data.levelSince=currentMs;
    saved.data.accountLevel=lvl;saved.data.levelPts=nextTotal-accumulated(lvl);
  }
  if(!(await writePrizeSave(db,user.id,saved.data,saved.version)))return json({error:"Conflicto al guardar el resultado del combate."},409);
  return json({ok:true,data:JSON.stringify(saved.data),version:saved.version+1,result:r,loot,target:{id:targetId,name:base.name,owner:base.owner}});
};

const fleetReturn:Route=async(request,db)=>{
  const user=await currentUser(request,db);if(!user)return json({error:"No autorizado"},401);
  const body=await readJson(request),moveId=String(body?.moveId||"");
  if(!moveId||moveId.length>128)return json({error:"Movimiento no válido."},400);
  await processUserTimedState(db,user.id,now(),true);
 const saved=await readPrizeSave(db,user.id);if(!saved)return json({error:"No se encontró la partida."},404);
  const moves=Array.isArray(saved.data.moves)?saved.data.moves:[];
  const index=moves.findIndex((m:any)=>m&&m.id===moveId&&m.owner==="own"&&m.phase==="back");
  if(index<0)return json({error:"La flota no está regresando."},409);
  const move=moves[index],currentMs=Date.now();
  if(Number(move.endAt)>currentMs)return json({error:"La flota todavía está regresando."},425);
  const planet=saved.data.planets?.[Number(move.planet)];
  if(!planet)return json({error:"No se encontró el planeta de origen."},409);
  for(const [key,n] of Object.entries(move.fleet||{})){
    if(!SERVER_COMBAT[key]||!Number.isInteger(n)||Number(n)<0)return json({error:"Flota de regreso no válida."},409);
    planet.fleet[key]=(Number(planet.fleet[key])||0)+Number(n);
  }
  for(const key of ["metal","crystal","deut"]){
    const amount=Number(move.cargo?.[key]||0);
    if(!Number.isFinite(amount)||amount<0)return json({error:"Carga de regreso no válida."},409);
    const store=key==="metal"?"sm":key==="crystal"?"sc":"tk";
    planet.res[key]=Math.min(capOfSave(Number(planet.lvl?.[store]||0)),(Number(planet.res?.[key])||0)+amount);
  }
  moves.splice(index,1);saved.data.moves=moves;
  if(!(await writePrizeSave(db,user.id,saved.data,saved.version)))return json({error:"Conflicto al guardar el regreso de la flota."},409);
  return json({ok:true,data:JSON.stringify(saved.data),version:saved.version+1});
};


const fleetMissionResolve:Route=async(request,db)=>{
 const user=await currentUser(request,db);if(!user)return json({error:"No autorizado"},401);
 const body=await readJson(request),moveId=String(body?.moveId||"");if(!moveId||moveId.length>128)return json({error:"Movimiento no válido."},400);
 await processUserTimedState(db,user.id,now(),true);
 const saved=await readPrizeSave(db,user.id);if(!saved)return json({error:"No se encontró la partida."},404);
 const moves=Array.isArray(saved.data.moves)?saved.data.moves:[],index=moves.findIndex((m:any)=>m&&m.id===moveId&&m.owner==="own"&&m.phase==="out");
 if(index<0)return json({error:"La misión ya no está activa."},409);
 const move=moves[index],currentMs=Date.now();if(Number(move.endAt)>currentMs)return json({error:"La flota todavía está en camino."},425);
 const origin=saved.data.planets?.[Number(move.planet)];if(!origin)return json({error:"No se encontró el planeta de origen."},409);
 if(move.mission==="transport"){
  const target=saved.data.planets?.[Number(move.targetIdx)];if(!target||target===origin)return json({error:"Destino de transporte no válido."},409);
  for(const k of ["metal","crystal","deut"]){const amount=Number(move.cargo?.[k]||0);if(!Number.isFinite(amount)||amount<0)return json({error:"Carga de transporte no válida."},409);const store=k==="metal"?"sm":k==="crystal"?"sc":"tk";target.res[k]=Math.min(capOfSave(Number(target.lvl?.[store])||0),(Number(target.res?.[k])||0)+amount);}
  move.cargo={};move.phase="back";move.endAt=currentMs+Math.max(20,Math.min(86400,Number(move.back)||20))*1000;moves[index]=move;saved.data.moves=moves;
 }else if(move.mission==="deploy"){
  const target=saved.data.planets?.[Number(move.targetIdx)];if(!target||target===origin)return json({error:"Destino de despliegue no válido."},409);
  for(const [key,n] of Object.entries(move.fleet||{})){if(!SAVE_UNIT_KEYS.includes(key)||!Number.isInteger(n)||Number(n)<0)return json({error:"Flota de despliegue no válida."},409);target.fleet[key]=(Number(target.fleet[key])||0)+Number(n);}
  moves.splice(index,1);saved.data.moves=moves;
 }else if(move.mission==="spy"){
  const target=serverPlanet(String(move.target||""));if(!target)return json({error:"Coordenadas de espionaje no válidas."},409);
  const probes=Number(move.fleet?.sp)||0;if(!Number.isInteger(probes)||probes<1)return json({error:"La misión no contiene sondas."},409);
  move.fleet={...move.fleet,sp:probes-1};if(move.fleet.sp<=0)delete move.fleet.sp;move.cargo={};move.phase="back";move.endAt=currentMs+Math.max(20,Math.min(86400,Number(move.back)||20))*1000;moves[index]=move;saved.data.moves=moves;
  if(target.occupied){saved.data.inbox=Array.isArray(saved.data.inbox)?saved.data.inbox:[];saved.data.inbox.unshift({id:crypto.randomUUID(),kind:"spy",title:"Espionaje · "+target.name+" ("+target.id+")",t:Number(saved.data.simSec)||0,data:{target:target.id,owner:target.owner,alliance:target.alli,resources:target.res,fleet:target.fleet,defense:target.defense}});saved.data.inbox=saved.data.inbox.slice(0,100);}
 }else return json({error:"Tipo de misión no admitido por el servidor."},409);
 if(!(await writePrizeSave(db,user.id,saved.data,saved.version)))return json({error:"Conflicto al guardar el resultado de la misión."},409);
 if(move.mission==="deploy"){
  const target=saved.data.planets?.[Number(move.targetIdx)],pid=target?saveCheckPlanetId(target):"";
  if(target){const row=await db.prepare("SELECT max_ships FROM save_checks WHERE user_id=? AND planet_id=?").bind(user.id,pid).first<{max_ships:string}>();let historical:Record<string,number>={};try{historical=JSON.parse(row?.max_ships||"{}");}catch{}for(const id of SAVE_UNIT_KEYS)historical[id]=Math.max(Number(historical[id])||0,Number(target.fleet?.[id])||0);
   await db.prepare("INSERT INTO save_checks(user_id,planet_id,metal,crystal,deuterium,max_ships,checked_at) VALUES(?,?,?,?,?,?,?) ON CONFLICT(user_id,planet_id) DO UPDATE SET metal=excluded.metal,crystal=excluded.crystal,deuterium=excluded.deuterium,max_ships=excluded.max_ships,checked_at=excluded.checked_at").bind(user.id,pid,target.res.metal,target.res.crystal,target.res.deut,JSON.stringify(historical),now()).run();}
 }
 return json({ok:true,data:JSON.stringify(saved.data),version:saved.version+1,mission:move.mission,phase:move.phase||"complete"});
};
const fleetAction: Route = async (request, db) => {
  const user = await currentUser(request, db);
  if (!user) return json({error:"No autorizado"},401);
  const body = await readJson(request);
  const action = String(body?.action ?? "");
  const moveId = String(body?.moveId ?? "");
  if (!["cancel","accelerate"].includes(action) || !moveId || moveId.length > 128) return json({error:"Acción de flota no válida."},400);
  await processUserTimedState(db,user.id,now(),true);
  const saved = await readPrizeSave(db,user.id);
  if (!saved) return json({error:"No se encontró la partida."},404);
  const moves = Array.isArray(saved.data.moves) ? saved.data.moves : [];
  const index = moves.findIndex((m:any) => m && m.id === moveId && m.owner === "own");
  if (index < 0) return json({error:"La flota ya no está activa."},404);
  const move = moves[index], currentMs = Date.now();
  if(action==="cancel"&&Number(move.endAt)<=currentMs){
    const dueRequest=new Request(request.url,{method:"POST",headers:request.headers,body:JSON.stringify({moveId})});
    const dueResult=move.phase==="back"?await fleetReturn(dueRequest,db,{} as ApiEnv):(move.mission==="attack"||move.mission==="recycle")?await fleetResolve(dueRequest,db,{} as ApiEnv):await fleetMissionResolve(dueRequest,db);
    const duePayload=await dueResult.json().catch(()=>({}));
    return json({...duePayload,alreadyDue:true,cancelled:false},dueResult.status);
  }
  if (action === "accelerate") {
    if (!["attack","recycle","transport","deploy","spy"].includes(String(move.mission)) || !["out","back"].includes(String(move.phase))) return json({error:"Esta misión no se puede acelerar."},409);
    if(Number(move.endAt)<=currentMs){
      const dueRequest=new Request(request.url,{method:"POST",headers:request.headers,body:JSON.stringify({moveId})});
      const dueResult=move.phase==="back"?await fleetReturn(dueRequest,db,{} as ApiEnv):(move.mission==="attack"||move.mission==="recycle")?await fleetResolve(dueRequest,db,{} as ApiEnv):await fleetMissionResolve(dueRequest,db);
      const duePayload=await dueResult.json().catch(()=>({}));
      return json({...duePayload,alreadyDue:true,accelerated:false},dueResult.status);
    }
    await ensureWallet(db,user.id);
    const spend=await db.prepare("UPDATE wallets SET dark=ROUND(dark-1,6),updated_at=? WHERE user_id=? AND dark>=1").bind(now(),user.id).run();
    if(!spend.meta?.changes){const bal=await db.prepare("SELECT dark FROM wallets WHERE user_id=?").bind(user.id).first<{dark:number}>();return json({error:"Necesitas 1 materia oscura para acelerar el ataque.",dark:bal?.dark??0},409);}
    const dark=(await db.prepare("SELECT dark FROM wallets WHERE user_id=?").bind(user.id).first<{dark:number}>())?.dark??0;
    const phase=String(move.phase),originalStart=move.startAt,originalEnd=move.endAt;move.endAt=currentMs;move.startAt=Math.min(Number(move.startAt)||currentMs-1,currentMs-1);
    if(!(await writePrizeSave(db,user.id,saved.data,saved.version))){const refunded=await creditDark(db,user.id,1,"Reembolso por conflicto al acelerar misión");return json({error:"No se pudo guardar la aceleración. La materia oscura fue devuelta.",dark:refunded},409);}
    await db.prepare("INSERT INTO dark_moves(user_id,delta,reason,balance_after,created_at) VALUES(?,?,?,?,?)").bind(user.id,-1,phase==="out"?"Aceleración de misión · "+move.mission:"Aceleración del regreso · "+move.mission,dark,now()).run();
    const internal=new Request(request.url,{method:"POST",headers:request.headers,body:JSON.stringify({moveId})});
    const resolved=phase==="back"?await fleetReturn(internal,db,{} as ApiEnv):
      (move.mission==="attack"||move.mission==="recycle")?await fleetResolve(internal,db,{} as ApiEnv):
      await fleetMissionResolve(internal,db);
    const payload=await resolved.json().catch(()=>({}));
    if(!resolved.ok){
      const latest=await readPrizeSave(db,user.id),active=latest?.data.moves?.find((m:any)=>m?.id===moveId);
      if(active&&active.phase===phase){active.startAt=originalStart;active.endAt=originalEnd;await writePrizeSave(db,user.id,latest.data,latest.version);const refunded=await creditDark(db,user.id,1,"Reembolso por aceleración de misión fallida");return json({error:"No se pudo resolver la misión acelerada. La materia oscura fue devuelta.",dark:refunded},resolved.status);}
      return json({ok:true,dark,accelerated:true,data:latest?JSON.stringify(latest.data):payload.data,version:latest?.version});
    }
    return json({...payload,dark,accelerated:true},resolved.status);
  }
  const planetIndex = Number.isInteger(move.planet) ? move.planet : Number(saved.data.active||0);
  const planet = saved.data.planets?.[planetIndex];
  if (!planet) return json({error:"No se encontró el planeta de origen de la flota."},409);
  for (const [shipId, amount] of Object.entries(move.fleet || {})) {
    if (!SAVE_UNIT_KEYS.includes(shipId) || !Number.isFinite(amount) || Number(amount)<0) return json({error:"Composición de flota no válida."},409);
    planet.fleet[shipId] = (planet.fleet[shipId]||0)+Number(amount);
  }
  for (const resource of ["metal","crystal","deut"]) {
    const amount = Number(move.cargo?.[resource]||0);
    if (!Number.isFinite(amount) || amount<0) return json({error:"Carga de flota no válida."},409);
    const store = resource==="metal"?"sm":resource==="crystal"?"sc":"tk";
    planet.res[resource] = Math.min(capOfSave(planet.lvl[store]||0),(planet.res[resource]||0)+amount);
  }
  moves.splice(index,1);
  saved.data.moves=moves;
  if (!(await writePrizeSave(db,user.id,saved.data,saved.version))) return json({error:"Conflicto al retirar la flota. Actualiza e inténtalo de nuevo."},409);
  return json({ok:true,action,data:JSON.stringify(saved.data),version:saved.version+1});
};

const ROUTES: Record<string, Route> = {
  "GET /api/wallet": walletGet,
  "POST /api/wallet/spend": walletSpend,
  "POST /api/wallet/dark/spend": walletDarkSpend,
  "POST /api/wallet/dark/buy": walletDarkBuy,
  "POST /api/wallet/dark/refund": walletDarkRefund,
  "POST /api/research/accelerate": researchAccelerate,
  "POST /api/build/accelerate": buildAccelerate,
  "POST /api/wallet/dark/unlock": walletDarkUnlock,
  "POST /api/vip/buy": vipBuy,
  "POST /api/expedition/roll": expeditionRoll,
  "POST /api/fleet/action": fleetAction,
  "POST /api/fleet/resolve": fleetResolve,
  "POST /api/fleet/mission-resolve": fleetMissionResolve,
  "POST /api/fleet/return": fleetReturn,
  "POST /api/ship/accelerate": shipAccelerate,
  "POST /api/defense/accelerate": defenseAccelerate,
  "GET /api/admin/reserves": reservesGet,
  "GET /api/admin/dark-audit": darkAudit,
  "POST /api/prizes/lookup": prizeLookup,
  "POST /api/prizes/grant": prizeGrant,
  "POST /api/prizes/storage": prizeStorage,
  "POST /api/prizes/building": prizeBuilding,
  "GET /api/prizes/log": prizeLog,
  "POST /api/prizes/toggle": prizeToggle,
  "POST /api/admin/reserves": reservesSet,
  "GET /api/save": saveGet,
  "POST /api/save": savePut,
  "POST /api/register": register,
  "POST /api/login": login,
  "POST /api/logout": logout,
  "GET /api/me": me,
  "GET /api/panel/status": panelStatus,
  "POST /api/panel/unlock": panelUnlock,
  "POST /api/panel/lock": panelLock,
  "POST /api/admin/set-role": setRole,
  "GET /api/admin/assistants": assistantsList,
  "POST /api/admin/permissions": permissionSet,
  "GET /api/meteor/status": meteorStatusRoute,
  "POST /api/meteor/resolve": meteorResolveRoute,
};


function timedOfficerFraction(data:any,key:string,elapsed:number):number{
 const value=data.officers?.[key];if(typeof value!=="number")return value===true?1:0;
 const remaining=Math.max(0,Number(value)-(Number(data.simSec)||0));return elapsed>0?Math.max(0,Math.min(1,remaining/elapsed)):0;
}
function serverProductionRates(data:any,p:any,elapsed:number,endAtMs:number,vipUntilMs:number):{metal:number;crystal:number;deut:number}{
 if(p.moon||data.vacation||elapsed<=0)return {metal:0,crystal:0,deut:0};
 const l=p.lvl||{},f=p.fleet||{},prod=data.prod||{},pct=(k:string)=>Math.max(0,Math.min(100,Number(prod[k]??100)))/100,pw=(n:number)=>Math.max(0,n)*Math.pow(1.1,Math.max(0,n));
 const eng=timedOfficerFraction(data,"eng",elapsed),geo=timedOfficerFraction(data,"geo",elapsed);
 const solar=60*pw(Number(l.sol)||0)*(1+.05*(Number(l.en)||0))*(1+.2*eng)*pct("sol");
 const energy=solar+90*(Number(l.fus)||0)*Math.pow(1.05,Number(l.fus)||0)*pct("fus")+5*(Number(f.sat)||0);
 const consumption=10*pw(Number(l.mm)||0)*pct("mm")+10*pw(Number(l.mc)||0)*pct("mc")+20*pw(Number(l.ds)||0)*pct("ds");
 const eff=consumption>energy&&consumption>0?energy/consumption:1;
 const alliance=(data.alliance?0.1:0)+(data.empireClass==="collector"?0.1:0)+.15*geo;
 const vipStart=endAtMs-elapsed*1000,vipActive=Math.max(0,Math.min(elapsed,(vipUntilMs-vipStart)/1000))/Math.max(1,elapsed);
 const vip=1+.5*vipActive;
 return {metal:3*(30+30*pw(Number(l.mm)||0))*eff*(1+alliance)*pct("mm")*vip*elapsed/3600,
 crystal:3*(15+20*pw(Number(l.mc)||0))*eff*(1+alliance)*pct("mc")*vip*elapsed/3600,
 deut:(3*(10*pw(Number(l.ds)||0)*1.2)*(1+.05*(Number(l.cm)||0))*eff*(1+alliance)*pct("ds")*vip-10*pw(Number(l.fus)||0))*elapsed/3600};
}
// Repara relojes ausentes de partidas antiguas antes de procesar cualquier evento.
// Los relojes persistidos nunca se reinician; los tiempos de la partida solo sirven
// como referencia de migración cuando falta la fila autoritativa de D1.
async function ensureTimedQueueClocks(db:DB,userId:string,data:any,at:number,updatedAt:number):Promise<void>{
 const existing=await timedClocks(db,userId);
 const sim=Math.max(0,Number(data?.simSec)||0),stmts:BoundStmt[]=[];
 const add=(key:string,start:number)=>{if(!existing.has(key))stmts.push(db.prepare("INSERT OR IGNORE INTO save_queue_checks(user_id,queue_key,started_at) VALUES(?,?,?)").bind(userId,key,Math.floor(Math.max(0,start))));};
 const infer=(q:any,fallback:number):{start:number;end:number;total:number}=>{
  const raw=Number(q?.total),total=Number.isFinite(raw)&&raw>0&&raw<=365*86400?Math.ceil(raw):Math.max(1,Math.ceil(fallback));
  const end=Number(q?.end),startValue=Number(q?.start);
  if(Number.isFinite(end)&&end>=1000000000){const start=Number.isFinite(startValue)&&startValue>=1000000000?startValue:Math.max(0,end-total);return {start:Math.min(at,start),end,total};}
  const remaining=Number.isFinite(end)?Math.max(0,Math.min(total,end-sim)):total;
  // Para edificios antiguos, q.end/simSec guardan el tiempo restante en el último guardado.
  // updatedAt marca el cierre de esa referencia: así también contamos las horas offline.
  const savedAt=Math.min(at,Math.max(0,Number(updatedAt)||at));
  return {start:Math.max(0,savedAt-(total-remaining)),end:savedAt+remaining,total};
 };
 for(let i=0;i<(data?.planets||[]).length;i++){
  const p=data.planets[i];
  if(p?.queue){const q=infer(p.queue,saveLevelBuildSeconds(p.queue.id,(Number(p.lvl?.[p.queue.id])||0)+1,p.lvl||{}));add("b:"+i,q.start);}
  const first=p?.shipQueue?.[0];
  if(first){const q=infer(first,serverShipBuildSeconds(first.id,Number(first.n)||1,p.lvl||{},false));add("s:"+i,q.start);}
 }
 let cursor=0;
 for(let i=0;i<(data?.resQueue||[]).length;i++){
  const q=data.resQueue[i],key=researchQueueKey(q.id,q.target),duration=researchSeconds(q.id,q.target);
  if(existing.has(key)){cursor=Math.max(cursor,existing.get(key)!+duration);continue;}
  if(i===0){const inferred=infer(q,duration);add(key,inferred.start);cursor=inferred.start+duration;}
  else{add(key,cursor);cursor+=duration;}
 }
 if(!existing.has("clock"))add("clock",Math.max(0,Number(updatedAt)||at));
 if(stmts.length)await db.batch(stmts);
}
async function timedClocks(db:DB,userId:string):Promise<Map<string,number>>{
 const r=await db.prepare("SELECT queue_key,started_at FROM save_queue_checks WHERE user_id=? AND queue_key NOT IN ('clock','sched')").bind(userId).all<{queue_key:string;started_at:number}>();
 return new Map((r.results||[]).map(x=>[x.queue_key,Number(x.started_at)] as [string,number]));
}
function produceServerSegment(data:any,elapsed:number,endAtSec:number,vipUntilMs:number):void{
 if(elapsed<=0)return;let mined=0;
 for(const p of data.planets||[]){const rates=serverProductionRates(data,p,elapsed,endAtSec*1000,vipUntilMs);
  for(const k of ["metal","crystal","deut"]){const sk=k==="metal"?"sm":k==="crystal"?"sc":"tk",cap=capOfSave(Number(p.lvl?.[sk]||0)),cur=Math.max(0,Number(p.res?.[k])||0),delta=Number(rates[k as keyof typeof rates])||0;p.res[k]=delta<0?Math.max(0,cur+delta):Math.min(cap,cur+delta);}
  mined+=rates.metal+rates.crystal+Math.max(0,rates.deut);
 }
 data.stats=data.stats||{wins:0,mined:0};data.stats.mined=(Number(data.stats.mined)||0)+mined;data.simSec=(Number(data.simSec)||0)+elapsed;
}
function advanceTimedQueuesChronologically(data:any,clocks:Map<string,number>,fromSec:number,toSec:number,vipUntilMs:number):boolean{
 let cursor=fromSec,changed=false,guard=0;
 while(guard++<5000){
  const candidates:{kind:"build"|"ship"|"research";planet:number;key:string;due:number}[]=[];
  for(let i=0;i<(data.planets||[]).length;i++){
   const p=data.planets[i],bkey="b:"+i,bstart=clocks.get(bkey);
   if(p.queue&&bstart!=null){const sec=Math.max(1,Number(p.queue.total)||saveLevelBuildSeconds(p.queue.id,(Number(p.lvl?.[p.queue.id])||0)+1,p.lvl||{}));candidates.push({kind:"build",planet:i,key:bkey,due:bstart+Math.max(1,Math.ceil(sec))});}
   const skey="s:"+i,sstart=clocks.get(skey),order=p.shipQueue?.[0];
   if(order&&sstart!=null)candidates.push({kind:"ship",planet:i,key:skey,due:sstart+Math.max(1,Math.ceil(Number(order.total)||1))});
  }
  const rq=data.resQueue?.[0];if(rq){const key=researchQueueKey(rq.id,rq.target),start=clocks.get(key);if(start!=null)candidates.push({kind:"research",planet:-1,key,due:start+researchSeconds(rq.id,rq.target)});}
  const next=candidates.sort((a,b)=>a.due-b.due)[0];
  if(!next||next.due>toSec)break;
  const eventAt=Math.max(cursor,next.due);
  if(eventAt>cursor){produceServerSegment(data,eventAt-cursor,eventAt,vipUntilMs);cursor=eventAt;}
  if(next.kind==="build"){
   const p=data.planets[next.planet],id=p.queue.id;p.lvl[id]=(Number(p.lvl[id])||0)+1;p.queue=(p.queueExtra||[]).shift()||null;
   if(p.queue)clocks.set(next.key,eventAt);else{clocks.delete(next.key);delete p.queueExtra;}
  }else if(next.kind==="ship"){
   const p=data.planets[next.planet],q=p.shipQueue[0];p.fleet[q.id]=(Number(p.fleet[q.id])||0)+Number(q.n);p.shipQueue.shift();
   if(p.shipQueue.length){clocks.set(next.key,eventAt);p.shipQueue[0].start=eventAt;}else clocks.delete(next.key);
  }else{
   const q=data.resQueue[0];for(const p of data.planets||[])if(!p.moon)p.lvl[q.id]=Math.max(Number(p.lvl[q.id])||0,Number(q.target)||0);
   data.resQueue.shift();clocks.delete(next.key);
  }
  changed=true;
 }
 if(toSec>cursor)produceServerSegment(data,toSec-cursor,toSec,vipUntilMs);
 return changed;
}
async function normalizeTimedQueueDisplay(db:DB,userId:string,data:any,at:number,provided?:Map<string,number>,vipUntilMs=0):Promise<void>{
 let clocks:Map<string,number>;
 if(provided)clocks=provided;else{const rows=await db.prepare("SELECT queue_key,started_at FROM save_queue_checks WHERE user_id=? AND queue_key NOT IN ('clock','sched')").bind(userId).all<{queue_key:string;started_at:number}>();clocks=new Map((rows.results||[]).map(x=>[x.queue_key,Number(x.started_at)] as [string,number]));}
 const sim=Number(data.simSec)||0;
 for(let i=0;i<(data.planets||[]).length;i++){
  const p=data.planets[i];let cursor=sim;
  if(p.queue){
   const key="b:"+i,start=clocks.get(key)??at;let realCursor=start;
   const expected=saveLevelBuildSeconds(p.queue.id,(Number(p.lvl?.[p.queue.id])||0)+1,p.lvl||{},vipUntilMs>realCursor*1000),raw=Number(p.queue.total);
   const seconds=Number.isFinite(raw)&&raw>0&&raw<=365*86400?Math.ceil(raw):expected;
   p.queue.total=Math.max(1,seconds);realCursor+=p.queue.total;p.queue.end=sim+Math.max(0,realCursor-at);cursor=p.queue.end;
   const levels={...(p.lvl||{})};levels[p.queue.id]=(Number(levels[p.queue.id])||0)+1;
   for(const q of p.queueExtra||[]){const fallback=saveLevelBuildSeconds(q.id,(Number(levels[q.id])||0)+1,levels,vipUntilMs>realCursor*1000),value=Number(q.total),duration=Number.isFinite(value)&&value>0&&value<=365*86400?Math.ceil(value):fallback;q.total=Math.max(1,duration);realCursor+=q.total;q.end=sim+Math.max(0,realCursor-at);cursor=q.end;levels[q.id]=(Number(levels[q.id])||0)+1;}
  }
  if(p.shipQueue?.length){let start=clocks.get("s:"+i)??at;for(const q of p.shipQueue){
    const raw=Number(q.total),expected=serverShipBuildSeconds(q.id,Number(q.n)||1,p.lvl||{},vipUntilMs>start*1000);
    let total=Number.isFinite(raw)&&raw>0?Math.ceil(raw):expected;
    if(!total||total>365*86400)total=expected;
    q.total=Math.max(1,total);q.start=start;q.end=start+q.total;start=q.end;
  }}
 }
 let researchCursor=at;
 for(const q of data.resQueue||[]){const key=researchQueueKey(q.id,q.target),start=clocks.get(key)??researchCursor;q.start=start;q.end=start+researchSeconds(q.id,q.target);researchCursor=q.end;}
}
async function processUserTimedState(db:DB,userId:string,at:number,force:boolean):Promise<boolean>{
 const row=await db.prepare("SELECT data,version,updated_at FROM saves WHERE user_id=?").bind(userId).first<{data:string;version:number;updated_at:number}>();if(!row)return false;
 let data:any;try{data=JSON.parse(row.data);}catch{return false;}
 const cr=await db.prepare("SELECT started_at FROM save_queue_checks WHERE user_id=? AND queue_key='clock'").bind(userId).first<{started_at:number}>();
 await ensureTimedQueueClocks(db,userId,data,at,row.updated_at);
  const clockRow=cr||await db.prepare("SELECT started_at FROM save_queue_checks WHERE user_id=? AND queue_key='clock'").bind(userId).first<{started_at:number}>();
  const last=Number(clockRow?.started_at||row.updated_at||at),elapsed=Math.max(0,Math.min(2592000,at-last)),fromSec=at-elapsed,clocks=await timedClocks(db,userId),vipUntilMs=await vipUntilFor(db,userId);
 const purged=await purgeInvalidDarkQueue(db,userId,data,clocks,at);
 await normalizeTimedQueueDisplay(db,userId,data,at,clocks,vipUntilMs);
 const exp=await db.prepare("SELECT 1 AS ok FROM expeditions WHERE user_id=? AND rolled_at IS NULL AND ends_at<=? LIMIT 1").bind(userId,at).first();
 const moveDue=(data.moves||[]).some((m:any)=>Number(m?.endAt||0)<=at*1000);
 let dueQueue=false;
 for(let i=0;i<(data.planets||[]).length;i++){const p=data.planets[i],b=clocks.get("b:"+i),ship=clocks.get("s:"+i);
  if(p.queue&&b!=null&&b+Math.max(1,Math.ceil(Number(p.queue.total)||saveLevelBuildSeconds(p.queue.id,(Number(p.lvl?.[p.queue.id])||0)+1,p.lvl||{})))<=at)dueQueue=true;
  if(p.shipQueue?.length&&ship!=null&&ship+Math.max(1,Math.ceil(Number(p.shipQueue[0].total)||1))<=at)dueQueue=true;
 }
 const firstResearch=data.resQueue?.[0];if(firstResearch){const start=clocks.get(researchQueueKey(firstResearch.id,firstResearch.target));if(start!=null&&start+researchSeconds(firstResearch.id,firstResearch.target)<=at)dueQueue=true;}
 if(!force&&!dueQueue&&!exp&&!moveDue&&!purged)return false;
 if(force&&elapsed===0&&!dueQueue&&!exp&&!moveDue&&!purged)return false;
 advanceTimedQueuesChronologically(data,clocks,fromSec,at,vipUntilMs);
 await normalizeTimedQueueDisplay(db,userId,data,at,clocks,vipUntilMs);
 const dataText=JSON.stringify(data),nextVersion=row.version+1;
 const guard="EXISTS (SELECT 1 FROM saves WHERE user_id=? AND version=? AND data=?)";
 const guardArgs=[userId,nextVersion,dataText];
 const stmts:BoundStmt[]=[
  db.prepare("UPDATE saves SET data=?,version=version+1,updated_at=? WHERE user_id=? AND version=?").bind(dataText,at,userId,row.version),
  db.prepare("INSERT INTO save_queue_checks(user_id,queue_key,started_at) SELECT ?,'clock',? WHERE "+guard+" ON CONFLICT(user_id,queue_key) DO UPDATE SET started_at=excluded.started_at").bind(userId,at,...guardArgs)
 ];
 for(const [key,started] of clocks)stmts.push(db.prepare("INSERT INTO save_queue_checks(user_id,queue_key,started_at) SELECT ?,?,? WHERE "+guard+" ON CONFLICT(user_id,queue_key) DO UPDATE SET started_at=excluded.started_at").bind(userId,key,started,...guardArgs));
 for(const prefix of ["b:","s:"])for(let i=0;i<(data.planets||[]).length;i++)if(!clocks.has(prefix+i))stmts.push(db.prepare("DELETE FROM save_queue_checks WHERE user_id=? AND queue_key=? AND "+guard).bind(userId,prefix+i,...guardArgs));
 const researchRows=await db.prepare("SELECT queue_key FROM save_queue_checks WHERE user_id=? AND queue_key LIKE 'r:%'").bind(userId).all<{queue_key:string}>();
 for(const r of researchRows.results||[])if(!clocks.has(r.queue_key))stmts.push(db.prepare("DELETE FROM save_queue_checks WHERE user_id=? AND queue_key=? AND "+guard).bind(userId,r.queue_key,...guardArgs));
 for(const p of data.planets||[]){
  const pid=saveCheckPlanetId(p),old=await db.prepare("SELECT max_ships FROM save_checks WHERE user_id=? AND planet_id=?").bind(userId,pid).first<{max_ships:string}>();
  let hist:Record<string,number>={};try{hist=JSON.parse(old?.max_ships||"{}");}catch{}
  for(const id of SAVE_UNIT_KEYS)hist[id]=Math.max(Number(hist[id])||0,Number(p.fleet?.[id])||0);
  stmts.push(db.prepare("INSERT INTO save_checks(user_id,planet_id,metal,crystal,deuterium,max_ships,checked_at) SELECT ?,?,?,?,?,?,? WHERE "+guard+" ON CONFLICT(user_id,planet_id) DO UPDATE SET metal=excluded.metal,crystal=excluded.crystal,deuterium=excluded.deuterium,max_ships=excluded.max_ships,checked_at=excluded.checked_at")
   .bind(userId,pid,p.res.metal,p.res.crystal,p.res.deut,JSON.stringify(hist),at,...guardArgs));
 }
 const results=await db.batch(stmts);
 return !!results[0]?.meta?.changes;
}
async function dueTimedWork(db:DB,userId:string,at:number):Promise<boolean>{
 const row=await db.prepare("SELECT data,updated_at FROM saves WHERE user_id=?").bind(userId).first<{data:string;updated_at:number}>();if(!row)return false;let d:any;try{d=JSON.parse(row.data);}catch{return false;}await ensureTimedQueueClocks(db,userId,d,at,row.updated_at);
 const c=await timedClocks(db,userId),vipUntilMs=await vipUntilFor(db,userId);
 await normalizeTimedQueueDisplay(db,userId,d,at,c,vipUntilMs);
 for(let i=0;i<(d.planets||[]).length;i++){const p=d.planets[i],b=c.get("b:"+i),s=c.get("s:"+i);
  if(p.queue&&b!=null&&b+Math.max(1,Math.ceil(Number(p.queue.total)||saveLevelBuildSeconds(p.queue.id,(Number(p.lvl?.[p.queue.id])||0)+1,p.lvl||{})))<=at)return true;
  if(p.shipQueue?.length&&s!=null&&s+Math.max(1,Math.ceil(Number(p.shipQueue[0].total)||1))<=at)return true;
 }
 const q=d.resQueue?.[0];if(q){const start=c.get(researchQueueKey(q.id,q.target));if(start!=null&&start+researchSeconds(q.id,q.target)<=at)return true;}
 if(await db.prepare("SELECT 1 AS ok FROM expeditions WHERE user_id=? AND rolled_at IS NULL AND ends_at<=? LIMIT 1").bind(userId,at).first())return true;
 return (d.moves||[]).some((m:any)=>Number(m?.endAt||0)<=at*1000);
}
async function runDueRoutes(db:DB,userId:string):Promise<void>{
 const token=toHex(crypto.getRandomValues(new Uint8Array(32))),hash=await sha256Hex(token),at=now();
 await db.prepare("INSERT INTO sessions(token_hash,user_id,expires_at,created_at) VALUES(?,?,?,?)").bind(hash,userId,at+120,at).run();
 const req=(body:any)=>new Request("https://internal.invalid/api/internal",{method:"POST",headers:{"Content-Type":"application/json","Cookie":COOKIE+"="+token},body:JSON.stringify(body)});
 try{
  for(let i=0;i<5;i++){const e=await db.prepare("SELECT id FROM expeditions WHERE user_id=? AND rolled_at IS NULL AND ends_at<=? ORDER BY ends_at LIMIT 1").bind(userId,now()).first<{id:string}>();if(!e)break;const r=await expeditionRoll(req({action:"claim",expeditionId:e.id}),db,{} as ApiEnv);if(!r.ok)break;}
  for(let i=0;i<20;i++){const s=await readPrizeSave(db,userId);if(!s)break;const m=(s.data.moves||[]).find((x:any)=>Number(x?.endAt||0)<=Date.now());if(!m)break;let r:Response;
   if(m.phase==="back")r=await fleetReturn(req({moveId:m.id}),db,{} as ApiEnv);
   else if(m.phase==="out"&&(m.mission==="attack"||m.mission==="recycle"))r=await fleetResolve(req({moveId:m.id}),db,{} as ApiEnv);
   else if(m.phase==="out"&&["transport","deploy","spy"].includes(String(m.mission)))r=await fleetMissionResolve(req({moveId:m.id}),db);
   else break;if(!r.ok)break;
  }
 }finally{await db.prepare("DELETE FROM sessions WHERE token_hash=?").bind(hash).run();}
}
export async function processScheduledGameEvents(env:ApiEnv):Promise<void>{
 console.log("sched env",JSON.stringify(Object.keys(env??{})),typeof env?.DB);
 const diagDb=env?.DB;
 if(diagDb)try{await diagDb.prepare("INSERT INTO save_queue_checks(user_id,queue_key,started_at) VALUES(?,'diag',?) ON CONFLICT(user_id,queue_key) DO UPDATE SET started_at=excluded.started_at").bind("32b79516-008c-4e93-af2c-9ce19e4000da",now()*1000+Object.keys(env??{}).length).run();}catch(e){console.error("diag marker failed",e);}
 const db=env?.DB;if(!db)return;const at=now();
 const rows=await db.prepare("SELECT s.user_id FROM saves s LEFT JOIN save_queue_checks c ON c.user_id=s.user_id AND c.queue_key='sched' ORDER BY COALESCE(c.started_at,0),s.user_id LIMIT 100").all<{user_id:string}>();
 for(const row of rows.results||[]){try{
  const due=await dueTimedWork(db,row.user_id,at);
  if(due){const done=await processUserTimedState(db,row.user_id,at,false);if(done)await runDueRoutes(db,row.user_id);}
  try{await maybeSpawnMeteorEvent(db,row.user_id);}catch(e){console.error("meteor event failed",row.user_id,e);}
 await db.prepare("INSERT INTO save_queue_checks(user_id,queue_key,started_at) VALUES(?,'sched',?) ON CONFLICT(user_id,queue_key) DO UPDATE SET started_at=excluded.started_at").bind(row.user_id,at).run();
 }catch(e){console.error("scheduled game event failed",row.user_id,e);}}
}


// Devuelve null si la dirección no es de la API, para que siga el flujo normal del sitio.
export async function handleApi(request: Request, env: ApiEnv): Promise<Response | null> {
  const path = new URL(request.url).pathname;
  if (!path.startsWith("/api/")) return null;
  const route = ROUTES[`${request.method} ${path}`];
  if (!route) return json({ error: "No encontrado" }, 404);
  if (!env || !env.DB) return json({ error: "La base de datos todavía no está conectada" }, 503);
  try {
    return await route(request, env.DB, env);
  } catch (error) {
    console.error(error);
    return json({ error: "Error interno" }, 500);
  }
}

// ===== EVENTO METEORITO: lógica autoritativa del servidor =====
// Las funciones son declaraciones (no const) porque ROUTES se evalúa antes que el resto del archivo.
type MeteorDecision = "collect" | "hide" | "expired";
type MeteorOutcome = { ok: true; outcome: string; token: number; reward: { metal: number; crystal: number; token: number }; penalty: { metal: number; crystal: number; deut: number }; planets: { coords: string; res: { metal: number; crystal: number; deut: number } }[]; version: number } | { ok: false; status: number; error: string };

// Pierde PENALTY_MULT de cada recurso de cada planeta (las lunas no tienen recursos).
function applyMeteorPenalty(data: any): { metal: number; crystal: number; deut: number } {
  const lost = { metal: 0, crystal: 0, deut: 0 };
  for (const p of data.planets || []) {
    if (p.moon || !p.res) continue;
    for (const k of ["metal", "crystal", "deut"] as const) {
      const have = Math.max(0, Number(p.res[k]) || 0);
      const amount = Math.floor(have * METEOR_EVENT.PENALTY_MULT);
      p.res[k] = have - amount;
      lost[k] += amount;
    }
  }
  return lost;
}

// Producción de una hora de todas las minas, según el mismo cálculo del servidor que usa el tiempo offline.
async function meteorHourlyProduction(db: DB, userId: string, data: any, at: number): Promise<{ metal: number; crystal: number }> {
  const vipUntil = await vipUntilFor(db, userId);
  const out = { metal: 0, crystal: 0 };
  for (const p of data.planets || []) {
    if (p.moon) continue;
    const r = serverProductionRates(data, p, 3600, at * 1000, vipUntil);
    out.metal += r.metal;
    out.crystal += r.crystal;
  }
  return out;
}

// Liquida un evento: cambia la partida y el evento en un solo batch con control de versión.
async function settleMeteor(db: DB, userId: string, eventId: string, decision: MeteorDecision, at: number): Promise<MeteorOutcome> {
  const saved = await readPrizeSave(db, userId);
  if (!saved) return { ok: false, status: 404, error: "No se encontró la partida." };
  const data = saved.data;
  const reward = { metal: 0, crystal: 0, token: 0 };
  let penalty = { metal: 0, crystal: 0, deut: 0 };
  let outcome: string;
  let grantToken = false;
  if (decision === "expired") {
    outcome = "expired";
    penalty = applyMeteorPenalty(data);
  } else if (decision === "hide") {
    outcome = "safe";
  } else if (Math.random() < METEOR_EVENT.RISK_CHANCE) {
    outcome = "collect_lost";
    penalty = applyMeteorPenalty(data);
  } else {
    outcome = "collected";
    const hourly = await meteorHourlyProduction(db, userId, data, at);
    const main = (data.planets || []).find((p: any) => !p.moon && p.res);
    if (main) {
      const capMetal = capOfSave(Number(main.lvl?.sm) || 0);
      const capCrystal = capOfSave(Number(main.lvl?.sc) || 0);
      const haveMetal = Math.max(0, Number(main.res.metal) || 0);
      const haveCrystal = Math.max(0, Number(main.res.crystal) || 0);
      const newMetal = Math.min(capMetal, haveMetal + hourly.metal * METEOR_EVENT.METAL_REWARD_MULT);
      const newCrystal = Math.min(capCrystal, haveCrystal + hourly.crystal * METEOR_EVENT.CRYSTAL_REWARD_MULT);
      reward.metal = Math.floor(newMetal - haveMetal);
      reward.crystal = Math.floor(newCrystal - haveCrystal);
      main.res.metal = haveMetal + reward.metal;
      main.res.crystal = haveCrystal + reward.crystal;
    }
    reward.token = METEOR_EVENT.TOKEN_REWARD;
    grantToken = true;
  }
  const nextVersion = saved.version + 1;
  const batch = await db.batch([
    db.prepare("UPDATE saves SET data = ?, version = version + 1, updated_at = ? WHERE user_id = ? AND version = ?")
      .bind(JSON.stringify(data), at, userId, saved.version),
    db.prepare("UPDATE meteor_events SET resolved_at = ?, outcome = ? WHERE id = ? AND user_id = ? AND resolved_at IS NULL AND EXISTS (SELECT 1 FROM saves WHERE user_id = ? AND version = ?)")
      .bind(at, outcome, eventId, userId, userId, nextVersion),
    ...(data.planets || []).filter((p: any) => p && p.res).map((p: any) =>
      db.prepare("INSERT INTO save_checks(user_id,planet_id,metal,crystal,deuterium,max_ships,checked_at) SELECT ?,?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM saves WHERE user_id = ? AND version = ?) ON CONFLICT(user_id,planet_id) DO UPDATE SET metal=excluded.metal,crystal=excluded.crystal,deuterium=excluded.deuterium,checked_at=excluded.checked_at")
        .bind(userId, saveCheckPlanetId(p), Number(p.res.metal) || 0, Number(p.res.crystal) || 0, Number(p.res.deut) || 0, "{}", at, userId, nextVersion)),
  ]);
  if (!batch[0]?.meta?.changes || !batch[1]?.meta?.changes) {
    return { ok: false, status: 409, error: "Conflicto al resolver el meteorito. Actualiza la partida e inténtalo de nuevo." };
  }
  if (grantToken) await creditToken(db, userId, METEOR_EVENT.TOKEN_REWARD, "Meteorito · recompensa");
  const latest = await readPrizeSave(db, userId);
  const token = await ensureWallet(db, userId);
  const planets = (latest?.data.planets || []).filter((p: any) => p && p.res).map((p: any) => ({
    coords: String(p.coords || ""), res: { metal: Number(p.res.metal) || 0, crystal: Number(p.res.crystal) || 0, deut: Number(p.res.deut) || 0 },
  }));
  return { ok: true, outcome, token, reward, penalty, planets, version: latest?.version ?? nextVersion };
}

// Llamado por el Cron, cada minuto y por cada partida. Liquida eventos vencidos y decide si aparece uno nuevo.
export async function maybeSpawnMeteorEvent(db: DB, userId: string): Promise<void> {
  const at = now();
  const expired = await db.prepare("SELECT id FROM meteor_events WHERE user_id = ? AND resolved_at IS NULL AND expires_at <= ?")
    .bind(userId, at).all<{ id: string }>();
  for (const e of expired.results || []) await settleMeteor(db, userId, e.id, "expired", at);
  const active = await db.prepare("SELECT id FROM meteor_events WHERE user_id = ? AND resolved_at IS NULL LIMIT 1")
    .bind(userId).first();
  if (active) return;
  const last = await db.prepare("SELECT MAX(created_at) AS t FROM meteor_events WHERE user_id = ?")
    .bind(userId).first<{ t: number | null }>();
  const sinceLast = last?.t == null ? Infinity : at - last.t;
  if (sinceLast < METEOR_EVENT.MIN_INTERVAL_HOURS * 3600) return;
  // Tras MAX_INTERVAL_HOURS sin evento aparece siempre; antes, con probabilidad SPAWN_CHANCE.
  const forced = last?.t != null && sinceLast >= METEOR_EVENT.MAX_INTERVAL_HOURS * 3600;
  if (!forced && Math.random() >= METEOR_EVENT.SPAWN_CHANCE) return;
  await db.prepare("INSERT INTO meteor_events (id, user_id, created_at, expires_at, resolved_at, outcome) VALUES (?, ?, ?, ?, NULL, NULL)")
    .bind(crypto.randomUUID(), userId, at, at + METEOR_EVENT.DECISION_WINDOW_MINUTES * 60).run();
}

// GET /api/meteor/status: evento activo y tiempo restante calculado por el servidor.
async function meteorStatusRoute(request: Request, db: DB): Promise<Response> {
  const user = await currentUser(request, db);
  if (!user) return json({ error: "No autorizado" }, 401);
  const at = now();
  const row = await db.prepare("SELECT id, expires_at FROM meteor_events WHERE user_id = ? AND resolved_at IS NULL ORDER BY created_at DESC LIMIT 1")
    .bind(user.id).first<{ id: string; expires_at: number }>();
  if (!row) return json({ active: null });
  return json({ active: { id: row.id, remainingSeconds: Math.max(0, row.expires_at - at), expired: row.expires_at <= at } });
}

// POST /api/meteor/resolve { eventId, decision: "collect" | "hide" }
async function meteorResolveRoute(request: Request, db: DB): Promise<Response> {
  const user = await currentUser(request, db);
  if (!user) return json({ error: "No autorizado" }, 401);
  const body = await readJson(request);
  const eventId = String(body?.["eventId"] ?? "");
  const decision = String(body?.["decision"] ?? "");
  if (!eventId || eventId.length > 64) return json({ error: "Evento no válido" }, 400);
  if (decision !== "collect" && decision !== "hide") return json({ error: "Decisión no válida" }, 400);
  const at = now();
  const event = await db.prepare("SELECT id, expires_at, resolved_at FROM meteor_events WHERE id = ? AND user_id = ?")
    .bind(eventId, user.id).first<{ id: string; expires_at: number; resolved_at: number | null }>();
  if (!event) return json({ error: "El evento no existe." }, 404);
  if (event.resolved_at !== null) return json({ error: "El evento ya fue resuelto." }, 409);
  const expired = event.expires_at <= at;
  const result = await settleMeteor(db, user.id, event.id, expired ? "expired" : decision, at);
  if (!result.ok) return json({ error: result.error }, result.status);
  if (expired) return json({ error: "El meteorito ya expiró y se aplicó la penalización.", ...result }, 409);
  return json({ ...result });
}
