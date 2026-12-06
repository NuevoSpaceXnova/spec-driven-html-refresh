// Plugin de Nitro: el evento cron de Cloudflare llega por el hook "cloudflare:scheduled".
// Aquí se ejecuta el motor temporal (processScheduledGameEvents).
import { definePlugin } from "nitro";
import { processScheduledGameEvents } from "../src/api/handle";

export default definePlugin((nitroApp) => {
  nitroApp.hooks.hook("cloudflare:scheduled", async (payload: any) => {
    const env = payload?.env;
    if (!env?.DB) {
      console.error("[cron] binding DB no disponible en el hook cloudflare:scheduled");
      return;
    }
    try {
      await processScheduledGameEvents(env);
    } catch (error) {
      console.error("[cron] processScheduledGameEvents failed", error);
    }
  });
});
