// Fase 3: bonos de producción de pm, pc, hp y energía de en (Tecnología de Energía).
import { describe, it, expect } from "vitest";
import { serverProductionRates } from "../api/handle";

const data = { prod: {}, vacation: false, officers: {}, planets: [] };
const rates = (lvl: Record<string, number>) => serverProductionRates(data, { moon: false, lvl, fleet: {} }, 3600, 0, 0);
const pw = (n: number) => n * Math.pow(1.1, n);

describe("producción de minas con tecnologías (Fase 3)", () => {
  it("pm nivel 15 da +30 % de producción de metal", () => {
    const base = rates({ mm: 5, sol: 30 }).metal;
    const boosted = rates({ mm: 5, sol: 30, pm: 15 }).metal;
    expect(boosted / base).toBeCloseTo(1.3, 9);
    expect(base).toBeCloseTo(30 * pw(5), 6);
  });
  it("pc nivel 10 da +20 % de producción de cristal y no cambia el metal", () => {
    const base = rates({ mc: 5, mm: 5, sol: 30 });
    const boosted = rates({ mc: 5, mm: 5, sol: 30, pc: 10 });
    expect(boosted.crystal / base.crystal).toBeCloseTo(1.2, 9);
    expect(boosted.metal).toBeCloseTo(base.metal, 9);
  });
  it("hp nivel 5 da +10 % de deuterio, sin tocar el consumo de fusión", () => {
    const base = rates({ ds: 5, sol: 30 }).deut;
    const boosted = rates({ ds: 5, sol: 30, hp: 5 }).deut;
    expect(boosted - base).toBeCloseTo(10 * pw(5) * 0.1, 6);
  });
});

describe("Tecnología de Energía sostiene tres minas (Fase 3)", () => {
  it("en nivel 10 con Planta Solar de nivel 10 mantiene las tres minas al 100 %", () => {
    const r = rates({ sol: 10, en: 10, mm: 10, mc: 10, ds: 10 });
    expect(r.metal).toBeCloseTo(30 * pw(10), 6);
  });
  it("sin Tecnología de Energía, la misma planta no alcanza y la producción baja", () => {
    const r = rates({ sol: 10, en: 0, mm: 10, mc: 10, ds: 10 });
    expect(r.metal).toBeLessThan(30 * pw(10) - 1);
  });
});
