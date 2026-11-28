// Nitro genera .output/server/wrangler.json con un nombre automático
// (nuevospacexnova-...). Forzamos el nombre real del Worker en producción
// para que `wrangler deploy` nunca cree ni actualice otro Worker.
import { readFileSync, writeFileSync } from "node:fs";

const WORKER_NAME = "spec-driven-html-refresh";
const path = ".output/server/wrangler.json";
const config = JSON.parse(readFileSync(path, "utf8"));
config.name = WORKER_NAME;
writeFileSync(path, JSON.stringify(config, null, 2) + "\n");
console.log(`[fix-worker-name] ${path}: name = ${WORKER_NAME}`);
