import { EventEmitter } from "node:events";

export type FeedEvent =
  | {
      type: "payment";
      at: number;
      from: string;
      to: string;
      service: string;
      amount: string;
      cumulative: string;
      calls: string;
      latencyMs: number;
    }
  | { type: "refused"; at: number; from: string; to: string; service: string; reason: string; detail?: string }
  | {
      type: "epoch";
      at: number;
      epoch: number;
      txHash: string;
      blockNumber: string;
      vouchers: number;
      rejected: number;
      members: number;
      payments: number;
      gross: string;
      netMoved: string;
      gasUsed: string;
      perCallGasEquivalent: string;
      durationMs: number;
      nets: { member: string; net: string }[];
      rejections: { payer: string; payee: string; reason: string }[];
    }
  | { type: "epoch-failed"; at: number; error: string }
  | { type: "onchain"; at: number; label: string; txHash: string; detail?: string }
  | { type: "notice"; at: number; level: "info" | "warn" | "attack"; message: string };

type Without<T, K extends keyof T> = T extends unknown ? Omit<T, K> : never;

/** In-process event bus with a replay buffer for late SSE subscribers. */
class Bus extends EventEmitter {
  private buffer: FeedEvent[] = [];

  publish(e: Without<FeedEvent, "at">): void {
    const ev = { ...e, at: Date.now() } as FeedEvent;
    this.buffer.push(ev);
    if (this.buffer.length > 400) this.buffer.splice(0, this.buffer.length - 400);
    this.emit("event", ev);
  }

  recent(): FeedEvent[] {
    return this.buffer.slice();
  }
}

export const bus = new Bus();
bus.setMaxListeners(1000);
