import type { ConnectionPresenceChange, Room } from "../src/types/game";

export const CONNECTION_PRESENCE_STORAGE_KEY = "connection-presence:v1";
export const CONNECTION_PRESENCE_BATCH_MS = 150;
export const AUTO_LEAVE_DISCONNECTED_MS = 120_000;

type StoredConnectionPresence = {
  version: 1;
  disconnectedAtByPlayerId: Record<string, number>;
};

type PresenceSocketAttachment = {
  topic?: string;
  playerId?: string;
};

function readAttachment(socket: WebSocket): PresenceSocketAttachment | null {
  try {
    const attachment = socket.deserializeAttachment() as PresenceSocketAttachment | null;
    return attachment && typeof attachment === "object" ? attachment : null;
  } catch {
    return null;
  }
}

export class RoomConnectionPresence {
  private disconnectedAtByPlayerId: Map<string, number> | null = null;
  private loadPromise: Promise<void> | null = null;
  private readonly pendingDetectedAtByPlayerId = new Map<string, number | null>();
  private readonly pendingReconnects = new Set<string>();
  private readonly closingSockets = new WeakSet<WebSocket>();
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private finishScheduledFlush: (() => void) | null = null;
  private flushPromise: Promise<void> | null = null;
  private flushFailures = 0;

  constructor(
    private readonly state: DurableObjectState,
    private readonly topic: () => string | null,
    private readonly broadcast: (changes: ConnectionPresenceChange[]) => void,
    private readonly currentPlayerIds: () => Set<string> | null,
  ) {}

  async handleConnect(playerId: string | undefined): Promise<ConnectionPresenceChange[]> {
    if (playerId) {
      this.pendingReconnects.add(playerId);
      this.pendingDetectedAtByPlayerId.set(playerId, null);
      this.scheduleFlush();
    }
    await this.load();
    return this.getSnapshot();
  }

  handleDisconnect(socket: WebSocket, detectedAt = Date.now()): void {
    const attachment = readAttachment(socket);
    if (!attachment?.playerId || !attachment.topic || attachment.topic !== this.topic() || this.closingSockets.has(socket)) return;
    this.closingSockets.add(socket);
    const previousClose = this.pendingDetectedAtByPlayerId.get(attachment.playerId);
    this.pendingDetectedAtByPlayerId.set(attachment.playerId, Math.max(previousClose ?? detectedAt, detectedAt));
    this.scheduleFlush();
  }

  async handleRosterChanged(): Promise<void> {
    await this.load();
    for (const playerId of this.disconnectedAtByPlayerId?.keys() ?? []) {
      if (!this.pendingDetectedAtByPlayerId.has(playerId)) this.pendingDetectedAtByPlayerId.set(playerId, null);
    }
    if (this.pendingDetectedAtByPlayerId.size) this.scheduleFlush();
  }

  async hasDisconnects() {
    await this.load();
    return Boolean(this.disconnectedAtByPlayerId?.size);
  }

  getAutoLeaveCandidates(room: Room): Map<string, number> {
    const candidates = new Map<string, number>();
    if (!this.disconnectedAtByPlayerId?.size) return candidates;
    const connected = this.getConnectedPlayerIds();
    for (const player of room.players) {
      const disconnectedAt = this.disconnectedAtByPlayerId.get(player.id);
      if (player.id === room.hostPlayerId || player.id === room.currentPresenterPlayerId || disconnectedAt == null) continue;
      const joinedAt = typeof player.joinedAt === "number" ? player.joinedAt : Date.parse(player.joinedAt);
      if (connected.has(player.id) || this.pendingReconnects.has(player.id) || joinedAt > disconnectedAt) continue;
      candidates.set(player.id, disconnectedAt + AUTO_LEAVE_DISCONNECTED_MS);
    }
    return candidates;
  }

  private getConnectedPlayerIds(): Set<string> {
    const topic = this.topic();
    const connected = new Set<string>();
    for (const socket of this.state.getWebSockets()) {
      if (this.closingSockets.has(socket) || socket.readyState >= WebSocket.CLOSING) continue;
      const attachment = readAttachment(socket);
      if (attachment?.topic === topic && attachment.playerId) connected.add(attachment.playerId);
    }
    return connected;
  }

  async flushNow(): Promise<void> {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
      this.finishScheduledFlush?.();
      this.finishScheduledFlush = null;
    }
    if (this.flushPromise) return this.flushPromise;
    const task = this.flush();
    this.flushPromise = task;
    try {
      await task;
      this.flushFailures = 0;
    } catch (error) {
      this.flushFailures += 1;
      throw error;
    } finally {
      if (this.flushPromise === task) this.flushPromise = null;
      if (this.pendingDetectedAtByPlayerId.size && this.flushFailures < 5) this.scheduleFlush();
    }
  }

  private async load(): Promise<void> {
    if (this.disconnectedAtByPlayerId) return;
    if (!this.loadPromise) {
      this.loadPromise = this.state.storage.get<StoredConnectionPresence>(CONNECTION_PRESENCE_STORAGE_KEY)
        .then((stored) => {
          const entries = stored?.version === 1 ? Object.entries(stored.disconnectedAtByPlayerId ?? {}) : [];
          this.disconnectedAtByPlayerId = new Map(entries.filter((entry): entry is [string, number] =>
            Boolean(entry[0]) && typeof entry[1] === "number" && Number.isFinite(entry[1]),
          ));
        })
        .finally(() => { this.loadPromise = null; });
    }
    await this.loadPromise;
  }

  private getSnapshot(): ConnectionPresenceChange[] {
    return Array.from(this.disconnectedAtByPlayerId ?? [], ([playerId, disconnectedAt]) => ({ playerId, disconnectedAt }));
  }

  private scheduleFlush(): void {
    if (this.flushTimer || this.flushPromise) return;
    const delay = CONNECTION_PRESENCE_BATCH_MS * 2 ** Math.min(this.flushFailures, 4);
    this.state.waitUntil(new Promise<void>((resolve) => {
      this.finishScheduledFlush = resolve;
      this.flushTimer = setTimeout(() => {
        this.flushTimer = null;
        this.finishScheduledFlush = null;
        void this.flushNow().catch((error) => {
          console.error(JSON.stringify({ event: "connection_presence_flush_failed", error: String(error) }));
        }).finally(resolve);
      }, delay);
    }));
  }

  private async flush(): Promise<void> {
    await this.load();
    const pending = new Map(this.pendingDetectedAtByPlayerId);
    const reconnects = new Set(this.pendingReconnects);
    this.pendingDetectedAtByPlayerId.clear();
    if (!pending.size) return;

    const connectedPlayerIds = this.getConnectedPlayerIds();

    const currentPlayerIds = this.currentPlayerIds();
    const changes: ConnectionPresenceChange[] = [];
    const nextState = new Map(this.disconnectedAtByPlayerId!);
    for (const playerId of currentPlayerIds ? Array.from(nextState.keys()) : []) {
      if (!currentPlayerIds!.has(playerId)) {
        nextState.delete(playerId);
        changes.push({ playerId, disconnectedAt: null });
      }
    }
    for (const [playerId, detectedAt] of pending) {
      if (currentPlayerIds && !currentPlayerIds.has(playerId)) continue;
      if (connectedPlayerIds.has(playerId) || (reconnects.has(playerId) && detectedAt == null)) {
        if (nextState.delete(playerId)) changes.push({ playerId, disconnectedAt: null });
      } else if (detectedAt != null && (!nextState.has(playerId) || reconnects.has(playerId))) {
        nextState.set(playerId, detectedAt);
        changes.push({ playerId, disconnectedAt: detectedAt });
      }
    }
    try {
      if (changes.length && nextState.size) {
        await this.state.storage.put(CONNECTION_PRESENCE_STORAGE_KEY, {
          version: 1,
          disconnectedAtByPlayerId: Object.fromEntries(nextState),
        } satisfies StoredConnectionPresence);
      } else if (changes.length) {
        await this.state.storage.delete(CONNECTION_PRESENCE_STORAGE_KEY);
      }
    } catch (error) {
      for (const [playerId, detectedAt] of pending) {
        if (!this.pendingDetectedAtByPlayerId.has(playerId)) this.pendingDetectedAtByPlayerId.set(playerId, detectedAt);
      }
      throw error;
    }
    for (const playerId of reconnects) {
      if (!this.pendingDetectedAtByPlayerId.has(playerId)) this.pendingReconnects.delete(playerId);
    }
    this.disconnectedAtByPlayerId = nextState;
    if (changes.length) this.broadcast(changes);
  }
}
