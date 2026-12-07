// Paridad cliente/servidor: lee las cifras de public/forja-astral.html y las compara con las funciones
// reales del servidor. Si alguien cambia un coste o un tiempo en un solo lado, esta prueba falla.
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  saveBuildingCost, saveLevelBuildSeconds, researchCostFor, researchSeconds, researchDuration, serverShipBuildSeconds, SAVE_SHIP_COSTS,
} from "../api/handle";
import { storageCapacity, researchContextOf } from "../shared/balance";

const html = readFileSync(resolve(process.cwd(), "public/forja-astral.html"), "utf8");
type Costs = { metal: number; crystal: number; deut: number };
const RES = ["metal", "crystal", "deut"] as const;

// ITEMS del cliente: cost:{metal:fl(base,mult), ...} con cada coste ×10 (costOf).
const items = new Map<string, { view: string; fl: Record<string, [number, number]> }>();
for (const [, name = "", view = "", body = ""] of html.matchAll(/^\s*(\w+):\s*\{view:'(\w+)'[^\n]*?cost:\{([^}]*)\}/gm)) {
  const fl: Record<string, [number, number]> = {};
  for (const [, res = "", base = "0", mult = "1"] of body.matchAll(/(metal|crystal|deut):fl\((\d+(?:\.\d+)?),([\d.]+)\)/g)) fl[res] = [Number(base), Number(mult)];
  items.set(name, { view, fl });
}
const buildingIds = [...items].filter(([, v]) => ["resources", "facilities", "moon"].includes(v.view)).map(([k]) => k);
const researchIds = [...items].filter(([, v]) => v.view === "research").map(([k]) => k);
const clientCost = (id: string, n: number): Costs => {
  const fl = items.get(id)!.fl;
  const out: Costs = { metal: 0, crystal: 0, deut: 0 };
  // Igual que fl() del cliente: base entera → se redondea antes de ×10; base fraccionaria → se redondea después de ×10.
  for (const r of RES) if (fl[r]) {
    const [b, m] = fl[r];
    out[r] = Number.isInteger(b) ? Math.floor(b * Math.pow(m, n - 1)) * 10 : Math.floor(b * 10 * Math.pow(m, n - 1));
  }
  return out;
};

// SHIPS del cliente: cost:{metal:..., crystal:..., deut:...} literal.
const shipsStart = html.indexOf("const SHIPS = {");
const shipsBody = html.slice(shipsStart, html.indexOf("\n};", shipsStart));
const clientShips = new Map<string, Costs>();
for (const [, name = "", body = ""] of shipsBody.matchAll(/\n\s*(\w+):\s*\{name:[^\n]*?cost:\{([^}]*)\}/g)) {
  const c: Costs = { metal: 0, crystal: 0, deut: 0 };
  for (const kv of body.split(",")) {
    const [k, v] = kv.split(":").map((x) => x.trim());
    if (k && (RES as readonly string[]).includes(k)) c[k as keyof Costs] = Number(v);
  }
  clientShips.set(name, c);
}

// Tiempo base de investigación del cliente (minutos).
const baseBody = html.match(/const RESEARCH_BASE_MIN\s*=\s*\{([^}]*)\}/)?.[1] ?? "";
const researchBase: Record<string, number> = Object.fromEntries([...baseBody.matchAll(/(\w+):\s*([\d.]+)/g)].map(([, k = "", v = "0"]) => [k, Number(v)]));

describe("paridad cliente/servidor: extracción", () => {
  it("encuentra todas las entradas del cliente (si no, la prueba sería vacía)", () => {
    expect(buildingIds.length).toBeGreaterThanOrEqual(17);
    expect(researchIds.length).toBeGreaterThanOrEqual(13);
    expect(clientShips.size).toBeGreaterThanOrEqual(23);
    expect(Object.keys(researchBase).length).toBeGreaterThanOrEqual(13);
  });
});

describe("paridad cliente/servidor: costes", () => {
  it("edificios: coste de cada nivel 1 a 8 igual que el cliente", () => {
    for (const id of buildingIds) for (let n = 1; n <= 8; n++) {
      expect({ id, n, cost: saveBuildingCost(id, n) }).toEqual({ id, n, cost: clientCost(id, n) });
    }
  });
  it("investigación: coste de cada nivel 1 a 8 igual que el cliente", () => {
    for (const id of researchIds) for (let n = 1; n <= 8; n++) {
      expect({ id, n, cost: researchCostFor(id, n) }).toEqual({ id, n, cost: clientCost(id, n) });
    }
  });
  it("naves y defensas: coste por unidad igual que el cliente", () => {
    expect(Object.fromEntries(Object.entries(SAVE_SHIP_COSTS).map(([k, v]) => [k, { metal: v[0], crystal: v[1], deut: v[2] }])))
      .toEqual(Object.fromEntries(clientShips));
  });
});

describe("paridad cliente/servidor: almacenes", () => {
  const capSrc = html.match(/const capOf = [^;]+;/)?.[0] ?? "";
  const clientCap = capSrc ? new Function(capSrc + " return capOf;")() as (level: number) => number : null;
  it("capacidad de almacén igual que el cliente (niveles 0 a 50)", () => {
    expect(clientCap).not.toBeNull();
    for (let n = 0; n <= 50; n++) expect({ n, cap: storageCapacity(n) }).toEqual({ n, cap: clientCap!(n) });
  });
  it("progresión: nivel 1 = 10.000 y nivel 50 = 1.000.000.000", () => {
    expect(storageCapacity(1)).toBe(10000);
    expect(storageCapacity(50)).toBe(1000000000);
  });
});

describe("paridad cliente/servidor: tiempos", () => {
  // Misma fórmula que buildSeconds() del cliente.
  // Minas y planta solar: se evalúa la función real del cliente (mineBaseSeconds) para no duplicar la curva.
  const mineSrc = html.match(/const MINE_L1 = \{[^}]*\};\s*function mineBaseSeconds\(id, N\)\{[\s\S]*?\n\}/)?.[0] ?? "";
  const clientMine = mineSrc ? new Function(mineSrc + "; return { MINE_L1, mineBaseSeconds };")() as { MINE_L1: Record<string, number>; mineBaseSeconds: (id: string, n: number) => number } : null;
  const clientBuildSec = (id: string, n: number, lvl: any, vip: boolean) => {
    const c = clientCost(id, n);
    const isMine = !!clientMine?.MINE_L1[id];
    const base = isMine
      ? clientMine!.mineBaseSeconds(id, n) / (1 + (lvl.rf || 0))
      : (c.metal + c.crystal) / (2500 * (1 + (lvl.rf || 0))) * 3600;
    return Math.max(5, Math.ceil(base * Math.pow(0.5, lvl.nan || 0) * (1 - 0.02 * (lvl.gv || 0)) / (vip ? 1.5 : 1)));
  };
  it("edificios: tiempo de nivel igual que el cliente (investigación, nanobots, gravitón, VIP)", () => {
    for (const id of buildingIds) for (const n of [1, 2, 4]) for (const lvl of [{}, { rf: 3, nan: 2, gv: 5 }])
      for (const vip of [false, true]) {
        expect({ id, n, lvl, vip, sec: saveLevelBuildSeconds(id, n, lvl, vip) })
          .toEqual({ id, n, lvl, vip, sec: clientBuildSec(id, n, lvl, vip) });
      }
  });
  // Misma fórmula que shipBuildSeconds() del cliente.
  const clientShipSec = (id: string, n: number, sy: number, vip: boolean) => {
    const s = clientShips.get(id)!;
    const unit = (s.metal + s.crystal) / (0.7 * (1 + 0.5 * ((sy || 1) - 1)));
    return Math.min(3600, Math.max(900, Math.round(unit / (vip ? 1.5 : 1)))) * n;
  };
  it("naves y defensas: tiempo de fabricación igual que el cliente", () => {
    for (const id of clientShips.keys()) for (const n of [1, 3, 100]) for (const sy of [1, 2, 5]) for (const vip of [false, true]) {
      expect({ id, n, sy, vip, sec: serverShipBuildSeconds(id, n, { sy }, vip) })
        .toEqual({ id, n, sy, vip, sec: clientShipSec(id, n, sy, vip) });
    }
  });
  it("naves: cada unidad dura entre 15 minutos y 1 hora", () => {
    for (const id of clientShips.keys()) for (let sy = 1; sy <= 20; sy++) for (const vip of [false, true]) {
      const unit = serverShipBuildSeconds(id, 1, { sy }, vip);
      expect(unit).toBeGreaterThanOrEqual(900);
      expect(unit).toBeLessThanOrEqual(3600);
    }
  });
  it("investigación: tiempo de cada nivel igual que el cliente", () => {
    for (const id of researchIds) for (let t = 1; t <= 6; t++) {
      const cliente = Math.round((researchBase[id] as number) * 60 * Math.pow(1.5, t - 1));
      expect({ id, t, sec: researchSeconds(id, t, []) }).toEqual({ id, t, sec: cliente });
    }
  });
});

describe("paridad cliente/servidor: laboratorio y universidad en investigación", () => {
  // Se evalúa la función real del cliente (researchSecondsCalc) para no duplicar la fórmula.
  const calcSrc = html.match(/const RESEARCH_BASE_MIN = \{[^}]*\};[\s\S]*?function researchSecondsCalc\([\s\S]*?\n\}/)?.[0] ?? "";
  const clientCalc = calcSrc
    ? new Function(calcSrc + "; return researchSecondsCalc;")() as (id: string, t: number, lab: number, uni: number) => number
    : null;
  it("tiempo con laboratorio y universidad igual que el cliente", () => {
    expect(clientCalc).not.toBeNull();
    for (const id of researchIds) for (let t = 1; t <= 6; t++) for (const lab of [0, 1, 4, 9]) for (const uni of [0, 5, 12, 15]) {
      const planets = [{ lvl: { lab, uni } }];
      expect({ id, t, lab, uni, sec: researchSeconds(id, t, planets) })
        .toEqual({ id, t, lab, uni, sec: clientCalc!(id, t, lab, uni) });
    }
  });
  it("Universidad: tope en el nivel 12 (−96 % como máximo) y mínimo de 1 segundo", () => {
    const sin = researchSeconds("hy", 1, []);
    expect(researchSeconds("hy", 1, [{ lvl: { uni: 12 } }])).toBe(Math.round(sin * 0.04));
    expect(researchSeconds("hy", 1, [{ lvl: { uni: 15 } }])).toBe(Math.round(sin * 0.04));
    expect(researchSeconds("en", 1, [{ lvl: { lab: 1000, uni: 12 } }])).toBeGreaterThanOrEqual(1);
  });
  it("sin Red de Investigación se usa el laboratorio más alto; con ella, la suma de todos los planetas", () => {
    expect(researchContextOf([{ lvl: { lab: 3 } }, { lvl: { lab: 2 } }]).lab).toBe(3);
    expect(researchContextOf([{ lvl: { lab: 3 } }, { lvl: { lab: 2, ri: 1 } }]).lab).toBe(5);
    expect(researchContextOf([{ lvl: { lab: 9 }, moon: true }, { lvl: { lab: 1 } }]).lab).toBe(1);
  });
  it("la duración guardada al encolar no depende de cambios posteriores", () => {
    const q = { id: "en", target: 2, total: 777 };
    expect(researchDuration(q, [{ lvl: { lab: 20 } }])).toBe(777);
    expect(researchDuration({ id: "en", target: 2 }, [])).toBe(researchSeconds("en", 2, []));
  });
});
