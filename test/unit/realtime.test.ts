import { describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import type { WebSocket } from "ws";
import { RealtimeHub } from "../../src/realtime/hub.js";

class FakeSocket extends EventEmitter {
  OPEN = 1;
  readyState = 1;
  send = vi.fn();
}

describe("RealtimeHub", () => {
  it("fans events out only to intended connected users", () => {
    const hub = new RealtimeHub();
    const alice = new FakeSocket();
    const bob = new FakeSocket();
    hub.add("alice", alice as unknown as WebSocket);
    hub.add("bob", bob as unknown as WebSocket);
    hub.publish(JSON.stringify({ audienceUserIds: ["alice"], envelope: { type: "message.created" } }));
    expect(alice.send).toHaveBeenCalledOnce();
    expect(bob.send).not.toHaveBeenCalled();
  });

  it("drops malformed published messages", () => {
    const hub = new RealtimeHub();
    const socket = new FakeSocket();
    hub.add("alice", socket as unknown as WebSocket);
    expect(() => hub.publish("not json")).not.toThrow();
    expect(socket.send).not.toHaveBeenCalled();
  });
});
