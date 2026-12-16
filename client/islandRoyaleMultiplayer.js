import { io } from "socket.io-client";

const TOKEN_STORAGE_KEY = "island-royale-reconnect";

export class IslandRoyaleMultiplayer {
  constructor({
    serverUrl,
    playerName,
    socketOptions = {},
    onEvent = () => {},
    persistReconnectToken = true
  }) {
    if (!serverUrl || !playerName) {
      throw new TypeError("serverUrl and playerName are required");
    }

    this.playerName = playerName;
    this.onEvent = onEvent;
    this.persistReconnectToken = persistReconnectToken;
    this.sequence = 0;
    this.socket = io(serverUrl, { autoConnect: false, ...socketOptions });

    for (const event of [
      "room:state",
      "player:joined",
      "player:updated",
      "player:action",
      "player:disconnected",
      "player:reconnected",
      "player:left",
      "combat:hit",
      "player:eliminated",
      "game:started",
      "game:finished",
      "server:error"
    ]) {
      this.socket.on(event, (payload) => this.onEvent(event, payload));
    }
  }

  connect() {
    if (this.socket.connected) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const onConnect = () => {
        cleanup();
        resolve();
      };
      const onError = (error) => {
        cleanup();
        reject(error);
      };
      const cleanup = () => {
        this.socket.off("connect", onConnect);
        this.socket.off("connect_error", onError);
      };
      this.socket.once("connect", onConnect);
      this.socket.once("connect_error", onError);
      this.socket.connect();
    });
  }

  async createRoom({ name = "Island Royale", isPrivate = false, maxPlayers } = {}) {
    await this.connect();
    const result = await this.#emit("room:create", {
      name,
      isPrivate,
      maxPlayers,
      playerName: this.playerName
    });
    this.#saveCredentials(result);
    return result;
  }

  async findRoom() {
    await this.connect();
    return this.#emit("room:find", {});
  }

  async joinRoom({ roomId, inviteCode, reconnect = true } = {}) {
    await this.connect();
    const saved = this.#readCredentials();
    const result = await this.#emit("room:join", {
      roomId: roomId ?? saved?.roomId,
      inviteCode,
      playerName: this.playerName,
      reconnectToken: reconnect ? saved?.reconnectToken : undefined
    });
    this.#saveCredentials(result);
    return result;
  }

  startGame() {
    return this.#emit("room:start", {});
  }

  finishGame(reason = "host") {
    return this.#emit("room:finish", { reason });
  }

  syncLocalPlayer({ position, rotation, movement = {} }) {
    return this.#emit("player:move", {
      position,
      rotation,
      movement,
      sequence: this.sequence++
    });
  }

  sendAction(action, payload = {}, actionId = crypto.randomUUID()) {
    return this.#emit("player:action", { actionId, action, payload });
  }

  fire(weaponId, targetPlayerId, { origin, direction }, actionId = crypto.randomUUID()) {
    return this.#emit("combat:fire", { actionId, weaponId, targetPlayerId, origin, direction });
  }

  disconnect() {
    this.socket.disconnect();
  }

  #emit(event, payload) {
    return new Promise((resolve, reject) => {
      if (!this.socket.connected) {
        reject(new Error("Socket is not connected"));
        return;
      }
      this.socket.timeout(5000).emit(event, payload, (timeoutError, response) => {
        if (timeoutError) {
          reject(timeoutError);
        } else if (!response?.ok) {
          reject(new Error(response?.error?.message ?? "Multiplayer request failed"));
        } else {
          resolve(response);
        }
      });
    });
  }

  #saveCredentials(result) {
    if (!result?.playerId || !result?.reconnectToken || !result?.room?.id) return;
    this.credentials = {
      roomId: result.room.id,
      playerId: result.playerId,
      reconnectToken: result.reconnectToken
    };
    if (this.persistReconnectToken && typeof sessionStorage !== "undefined") {
      try {
        sessionStorage.setItem(TOKEN_STORAGE_KEY, JSON.stringify(this.credentials));
      } catch {
        this.onEvent("server:error", {
          code: "SESSION_STORAGE_UNAVAILABLE",
          message: "Reconnect credentials could not be saved in this browser session"
        });
      }
    }
  }

  #readCredentials() {
    if (this.credentials) return this.credentials;
    if (typeof sessionStorage === "undefined") return undefined;
    try {
      const credentials = JSON.parse(sessionStorage.getItem(TOKEN_STORAGE_KEY) ?? "null");
      if (typeof credentials?.roomId === "string" &&
        typeof credentials?.playerId === "string" &&
        typeof credentials?.reconnectToken === "string") return credentials;
      return undefined;
    } catch (error) {
      try {
        sessionStorage.removeItem(TOKEN_STORAGE_KEY);
      } catch {
        // Storage can be disabled by browser privacy settings.
      }
      return undefined;
    }
  }
}
