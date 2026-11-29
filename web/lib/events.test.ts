import { describe, expect, it } from "vitest";
import { parseUiEvent, readNdjson, type UiEvent } from "./events";

function streamOf(chunks: (string | Uint8Array)[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(c) {
      for (const ch of chunks) c.enqueue(typeof ch === "string" ? enc.encode(ch) : ch);
      c.close();
    },
  });
}

async function collect(s: ReadableStream<Uint8Array>): Promise<UiEvent[]> {
  const out: UiEvent[] = [];
  for await (const e of readNdjson(s)) out.push(e);
  return out;
}

describe("readNdjson", () => {
  it("parses one event per line", async () => {
    const evs = await collect(streamOf(['{"type":"accepted"}\n{"type":"text","delta":"Hi"}\n{"type":"done","stopReason":"end_turn"}\n']));
    expect(evs).toEqual([
      { type: "accepted" },
      { type: "text", delta: "Hi" },
      { type: "done", stopReason: "end_turn" },
    ]);
  });

  it("joins a line split across chunks, including inside a multi-byte character", async () => {
    const bytes = new TextEncoder().encode('{"type":"text","delta":"₹ ok"}\n');
    const cut = bytes.indexOf(0xe2) + 1; // split inside the 3-byte ₹
    const evs = await collect(streamOf([bytes.slice(0, cut), bytes.slice(cut)]));
    expect(evs).toEqual([{ type: "text", delta: "₹ ok" }]);
  });

  it("handles CRLF, blank lines and a last line without newline", async () => {
    const evs = await collect(streamOf(['{"type":"accepted"}\r\n\r\n', '{"type":"done","stopReason":"end_turn"}']));
    expect(evs).toEqual([{ type: "accepted" }, { type: "done", stopReason: "end_turn" }]);
  });

  it("turns non-JSON and unknown events into visible BAD_EVENT errors", async () => {
    const evs = await collect(streamOf(["not json\n", '{"type":"toolResult","x":1}\n']));
    expect(evs.map((e) => e.type === "error" && e.code)).toEqual(["BAD_EVENT", "BAD_EVENT"]);
  });
});

describe("parseUiEvent", () => {
  it("rejects events with the wrong field types", () => {
    expect(parseUiEvent({ type: "text", delta: 5 })).toBeNull();
    expect(parseUiEvent({ type: "confirm", toolUseId: "t", hold: [] })).toBeNull();
    expect(parseUiEvent({ type: "session" })).toBeNull();
    expect(parseUiEvent(null)).toBeNull();
  });

  it("accepts output_check only with a known status", () => {
    expect(parseUiEvent({ type: "output_check", status: "blocked", reason: "r" })).toEqual({ type: "output_check", status: "blocked", reason: "r" });
    expect(parseUiEvent({ type: "output_check", status: "maybe" })).toBeNull();
  });

  it("drops fields that aren't part of the event", () => {
    expect(parseUiEvent({ type: "tool", name: "create_hold", input: { qty: 999 } })).toEqual({ type: "tool", name: "create_hold" });
  });
});
