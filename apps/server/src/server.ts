import { buildApp } from "./app.js";
import { purgeDeletedBoards } from "./boards/service.js";
import { db } from "./db/client.js";
import { parseAllowedOrigins } from "./ws/limits.js";

const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? "0.0.0.0";
const PURGE_INTERVAL_MS = 60 * 60 * 1000;

const voterTokenSecret = process.env.VOTER_TOKEN_SECRET;
if (!voterTokenSecret) {
  throw new Error("VOTER_TOKEN_SECRET is not set — copy apps/server/.env.example to .env");
}

const allowedOrigins = parseAllowedOrigins(process.env.ALLOWED_ORIGINS);
const app = buildApp({ db, voterTokenSecret, allowedOrigins });

const runPurge = () => {
  purgeDeletedBoards(db, () => Date.now()).catch((error: unknown) => {
    app.log.error(error, "purgeDeletedBoards failed");
  });
};
const purgeTimer = setInterval(runPurge, PURGE_INTERVAL_MS);
purgeTimer.unref();
app.addHook("onClose", async () => {
  clearInterval(purgeTimer);
});

app
  .listen({ port, host })
  .then(() => {
    runPurge();
  })
  .catch((error: unknown) => {
    app.log.error(error);
    process.exit(1);
  });
