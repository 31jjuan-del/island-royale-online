import "dotenv/config";
import { config } from "./config.js";
import { createGameServer } from "./gameServer.js";

const gameServer = createGameServer({
  allowedOrigin: config.clientOrigin,
  maxPlayers: config.roomMaxPlayers,
  reconnectGraceMs: config.reconnectGraceMs,
  initialHealth: config.playerStartHealth,
  initialShield: config.playerStartShield,
  weaponRules: config.weaponRules
});

gameServer.httpServer.listen(config.port, () => {
  console.log(`Island Royale server listening on port ${config.port}`);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    void gameServer.close().then(() => process.exit(0));
  });
}
