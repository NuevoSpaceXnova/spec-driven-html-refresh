// Equilibrio del juego: fuente única para el servidor.
// public/forja-astral.html define los mismos valores con fl(base, factor); la prueba
// src/test/client-parity.test.ts lee ese archivo y falla si alguna cifra deja de coincidir.

// Edificios: [metal, cristal, deuterio, factor por nivel]. Coste de nivel N = floor(base × factor^(N-1)) × 10.
export const BUILDING_COSTS: Record<string, [number, number, number, number]> = {
  mm:[60,15,0,1.5], mc:[48,24,0,1.6], ds:[225,75,0,1.5], sol:[75,30,0,1.5],
  sm:[1000,250,0,1.6], sc:[1000,500,0,1.6], tk:[1000,1000,0,1.6],
  rf:[400,120,0,1.5], sy:[400,200,0,1.5], lab:[200,400,0,1.6],
  fus:[900,360,180,1.8], nan:[1000,300,200,2], ter:[0,50000,100000,2], silo:[20000,20000,0,2],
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

// ===== EVENTO METEORITO =====
// Evento de la fase de simulación. Lo decide y lo liquida el servidor (src/api/handle.ts).
export const METEOR_EVENT = {
  MIN_INTERVAL_HOURS: 4,
  MAX_INTERVAL_HOURS: 12,
  DECISION_WINDOW_MINUTES: 10,
  TOKEN_REWARD: 0.5,
  METAL_REWARD_MULT: 0.10,
  CRYSTAL_REWARD_MULT: 0.10,
  PENALTY_MULT: 0.05,
  RISK_CHANCE: 0.30,
  SPAWN_CHANCE: 0.25,
};
