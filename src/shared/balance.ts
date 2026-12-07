// Equilibrio del juego: fuente única para el servidor.
// public/forja-astral.html define los mismos valores con fl(base, factor); la prueba
// src/test/client-parity.test.ts lee ese archivo y falla si alguna cifra deja de coincidir.

// Edificios: [metal, cristal, deuterio, factor por nivel]. Coste de nivel N = floor(base × factor^(N-1)) × 10.
export const BUILDING_COSTS: Record<string, [number, number, number, number]> = {
  mm:[6,1.5,0,1.5], mc:[4.8,2.4,0,1.6], ds:[22.5,7.5,0,1.5], sol:[7.5,3,0,1.5],
  sm:[100,0,0,2], sc:[100,0,0,2], tk:[100,0,0,2],
  rf:[40,12,20,2], sy:[400,200,0,1.5], lab:[200,400,0,1.6],
  fus:[900,360,180,1.8], nan:[100000,50000,10000,2], ter:[0,50000,100000,2], silo:[20000,20000,0,2],
  lb:[20000,40000,20000,2], ph:[10000,20000,0,2], jg:[200000,100000,100000,2],
};

// Investigación: mismo formato y misma regla de ×10 que los edificios.
export const RESEARCH_COSTS: Record<string, [number, number, number, number]> = {
  en:[0,800,400,2], cm:[400,0,600,2], bl:[1000,0,0,2], es:[200,1000,200,2],
  cp:[0,400,600,2], ap:[4000,8000,4000,1.75], lz:[200,100,0,2], io:[300,400,0,2],
  pl:[2000,4000,1000,2], im:[800,0,400,2], hd:[1500,800,600,2], hy:[4000,4000,2000,2], gv:[0,20000,10000,2],
};

// Naves y defensas: [metal, cristal, deuterio] por unidad. Ya incluyen el ×5 (igual que SHIPS.cost del cliente).
export const SHIP_COSTS: Record<string, [number, number, number]> = {
  nc:[2000,2000,0], ng:[6000,6000,0], cz:[3000,1000,0], ch:[6000,4000,0], cr:[20000,7000,2000],
  bt:[45000,15000,0], ac:[30000,40000,15000], bm:[50000,25000,15000], de:[60000,50000,15000], dr:[5000000,4000000,1000000],
  rc:[10000,6000,2000], sp:[0,1000,0], co:[10000,20000,10000], sat:[0,2000,500],
  lm:[2000,0,0], ll:[1500,500,0], lg:[6000,2000,0], gc:[20000,15000,2000], ci:[2000,6000,0],
  cpl:[50000,50000,30000], cs:[0,20000,0], cg:[20000,20000,2000], mi:[12500,0,2500],
};

// Coste de un nivel de edificio o investigación, como costOf() del cliente.
export function levelCost(base: number, factor: number, level: number): number {
  return Math.floor(base * Math.pow(factor, level - 1)) * 10;
}

// ===== MINAS, PLANTA SOLAR (Fase 1), FÁBRICAS Y ALMACENES (Fase 2): tiempos por tramos =====
// Nivel 1: mm 108 s, mc 103 s, ds 432 s, sol 151 s, rf 864 s, nan 3600 s, sm/sc/tk 300 s.
// Del nivel 1 al 20: ×1,25 por nivel. Del 21 al 50 sigue la misma curva (17 h 20 min en el nivel 30 y 25 d 1 h en el 50 para la mina de metal), escalada por el tiempo del nivel 1.
export const MINE_BUILD_L1_SECONDS: Record<string, number> = { mm: 108, mc: 103, ds: 432, sol: 151, rf: 864, nan: 3600, sm: 300, sc: 300, tk: 300 };
// Capacidad de almacén: nivel 1 = 10.000 y nivel 50 = 1.000.000.000 (×1,2634 por nivel). Nivel 0 = nivel 1.
export function storageCapacity(level: number): number {
  const n = Math.max(1, Math.floor(level));
  return Math.round(10000 * Math.pow(10, 5 * (n - 1) / 49));
}
export function mineBuildSecondsBase(id: string, level: number): number {
  const L1 = MINE_BUILD_L1_SECONDS[id];
  if (!L1) return 0;
  const n = Math.max(1, Math.floor(level));
  const t20 = 108 * Math.pow(1.25, 19);
  let shape: number;
  if (n <= 20) shape = 108 * Math.pow(1.25, n - 1);
  else if (n <= 30) shape = t20 * Math.pow(62400 / t20, (n - 20) / 10);
  else shape = 62400 * Math.pow(2163600 / 62400, (n - 30) / 20);
  return Math.round(L1 * shape / 108);
}
