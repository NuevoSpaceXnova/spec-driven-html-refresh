// Plugin de Nitro: el evento cron de Cloudflare llega por el hook "cloudflare:scheduled".
// Aquí se ejecuta el motor temporal (processScheduledGameEvents).
import { definePlugin } from "nitro";
import { processScheduledGameEvents } from "../src/api/handle";

export default definePlugin((nitroApp) => {
  nitroApp.hooks.hook("cloudflare:scheduled", async (payload: any) => {
    const env = payload?.env;
    const db = env?.DB;
    if (!db) {
      console.error("[cron] binding DB no disponible en el hook cloudflare:scheduled");
      return;
    }

    // SONDA TEMPORAL: borrar cuando se valide el cron.
    try {
      await db.prepare(
        "INSERT INTO save_queue_checks(user_id,queue_key,started_at) VALUES(?,'probe',?) " +
        "ON CONFLICT(user_id,queue_key) DO UPDATE SET started_at=excluded.started_at",
      ).bind("32b79516-008c-4e93-af2c-9ce19e4000da", Date.now()).run();
      console.log("[cron] probe write ok");
    } catch (error) {
      console.error("[cron] probe write failed", error);
    }

    try {
      await processScheduledGameEvents(env);
      console.log("[cron] processScheduledGameEvents ok");
    } catch (error) {
      console.error("[cron] processScheduledGameEvents failed", error);
    }
  });
});
