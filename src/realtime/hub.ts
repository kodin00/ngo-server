import type { WebSocket } from "ws";

type Client = { userId: string; socket: WebSocket };
type PublishedEvent = { audienceUserIds: string[]; envelope: unknown };

export class RealtimeHub {
  private readonly clients = new Set<Client>();

  add(userId: string, socket: WebSocket) {
    const client = { userId, socket };
    this.clients.add(client);
    socket.once("close", () => this.clients.delete(client));
    return () => this.clients.delete(client);
  }

  publish(message: string) {
    let event: PublishedEvent;
    try { event = JSON.parse(message) as PublishedEvent; } catch { return; }
    const audience = new Set(event.audienceUserIds);
    const payload = JSON.stringify(event.envelope);
    for (const client of this.clients) {
      if (audience.has(client.userId) && client.socket.readyState === client.socket.OPEN) client.socket.send(payload);
    }
  }

  count(userId?: string) {
    if (!userId) return this.clients.size;
    return [...this.clients].filter((client) => client.userId === userId).length;
  }
}
