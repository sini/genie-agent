import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { SocketXmsg, XmsgError } from "../src/dispatcher/xmsg.ts";
import { XmsgGuardClient, XmsgIo } from "../src/root/io.ts";

test("broker transport: retains registration limits and sends keyed replies on existing service frame", async () => {
  const directory = mkdtempSync(`${tmpdir()}/genie-bridge-wire-`); const frames: any[] = [];
  const server = createServer((socket) => {
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString();
      for (let i; (i = buffer.indexOf("\n")) >= 0;) {
        const frame = JSON.parse(buffer.slice(0, i)); buffer = buffer.slice(i + 1); frames.push(frame);
        socket.write(JSON.stringify(frame.harness ? { status: "ok", address: "genie@node", node: "node", max_body_bytes: 4096, reply_ttl_secs: 45, idempotency_ttl_secs: 90 } : { status: "ok", messageId: "reply" }) + "\n");
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(`${directory}/register.sock`, resolve));
  const client = new SocketXmsg(directory, "genie");
  try {
    await client.register();
    assert.deepEqual(client.registrationLimits, { max_body_bytes: 4096, reply_ttl_secs: 45, idempotency_ttl_secs: 90 });
    await client.reply("original", "{}", "stable-key");
    assert.deepEqual(frames[1], { action: "reply", messageId: "original", text: "{}", idempotencyKey: "stable-key" });
    await client.reply("legacy", "{}"); assert.equal(Object.hasOwn(frames[2], "idempotencyKey"), false);
  } finally { client.close(); await new Promise<void>((resolve) => server.close(() => resolve())); rmSync(directory, { recursive: true, force: true }); }
});

test("broker transport: durable accept precedes ACK and acknowledgement confirmation follows ACK", async () => {
  const order: string[] = []; let delivered = false;
  const message = { id: "original", text: "{}", origin: { service: "gateway", node: "edge" } };
  const client = {
    register: async () => ({}), close: () => {}, list: async () => [], send: async () => "sent", reply: async () => "reply", replies: async () => [],
    poll: async () => { await new Promise((resolve) => setTimeout(resolve, 1)); if (delivered) return null; delivered = true; return message; },
    ack: async () => { order.push("ack"); },
  };
  const io = new XmsgIo({ guardEnable: false }, client);
  io.setBrokerHandler(async (actual) => { assert.deepEqual(actual, message); order.push("durable-accept"); return true; }, async (actual) => { assert.deepEqual(actual, message); order.push("ack-confirmed"); });
  try {
    await io.register(false); assert.deepEqual(order, [], "registration polled before handler installation"); io.resume();
    const end = Date.now() + 1000;
    while (order.length < 3 && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 2));
    assert.deepEqual(order, ["durable-accept", "ack", "ack-confirmed"]);
  } finally { io.close(); }
});

test("broker transport: bounded queue backpressure times out guard safely and resumes FIFO custody", async () => {
  const { BrokerBridge } = await import("../src/broker/bridge.ts");
  const directory = mkdtempSync(`${tmpdir()}/genie-bridge-pressure-`);
  const principal = { service: "gateway", node: "edge" };
  const inbox: any[] = []; let active: any = null;
  const acknowledged: string[] = []; const results: any[] = []; const acted: string[] = [];
  let sends = 0; let deferred = 0;

  const client = {
    register: async () => ({}), close: () => {}, list: async () => [], replies: async () => [],
    poll: async () => { if (!active && inbox.length === 0) await new Promise((resolve) => setTimeout(resolve, 1)); active ??= inbox.shift() ?? null; return active; },
    ack: async (id: string) => { acknowledged.push(id); if (active?.id === id) active = null; },
    reply: async (_id: string, text: string) => { results.push(JSON.parse(text)); return "reply"; },
    send: async () => {
      const id = `guard-${++sends}`;
      if (sends === 1) { put("second"); put("third"); inbox.push({ id: "late-first-verdict", inReplyTo: "guard-1", text: JSON.stringify({ verdict: "allow", reason: "late review", cleaned_text: "reviewed" }) }); }
      if (sends > 1) inbox.push({ id: `verdict-${sends}`, inReplyTo: id, text: JSON.stringify({ verdict: "allow", reason: "reviewed", cleaned_text: "reviewed" }) });
      return id;
    },
    sendService: async function (..._args: unknown[]) {
      return this.send();
    },
  };
  const io = new XmsgIo({ guard: { target: "guard", timeoutMs: 100 }, guardEnable: true, log: () => { deferred++; } }, client);
  const bridge = new BrokerBridge({ stateRoot: directory, allowlist: [principal], maxBodyBytes: 4096, maxQueued: 1, maxRecords: 10,
    propose: async (_principal, proposal) => {
      const reviewed = await io.guard!.check({ source: "web", content: { text: proposal.body ?? "" } } as any);
      if ("unavailable" in reviewed || reviewed.verdict !== "allow") return { thread: "fixture", acted: false, reason: "review unavailable", redactions: [] };
      acted.push(proposal.body!); return { thread: "fixture", acted: true, reason: "reviewed", redactions: [] };
    }, reply: (id, text, key) => io.brokerReply(id, text, key) });
  io.setBrokerHandler((message) => bridge.accept({ ...message, origin: message.origin }), (message) => bridge.acknowledge({ ...message, origin: message.origin }));
  const put = (id: string) => inbox.push({ id, origin: principal, text: `[External message via gateway@edge; gateway correlation gw-${"a".repeat(64)}]\n${JSON.stringify({ kind: "gist_comment", id: "abc", body: id })}` });
  const until = async (predicate: () => boolean) => { const deadline = Date.now() + 2000; while (!predicate()) { if (Date.now() > deadline) throw new Error("queue recovery timed out"); await new Promise((resolve) => setTimeout(resolve, 2)); } };
  try {
    await bridge.start(); await io.register(); put("first"); await until(() => sends === 1);
    await until(() => results.length === 3);
    assert.ok(deferred > 0, "control did not force queue saturation");
    assert.equal(results.filter((result) => result.acted === false).length, 1);
    assert.deepEqual(acted, ["second", "third"], "timed-out review permitted an Act");
    assert.ok(acknowledged.includes("third")); assert.ok(acknowledged.includes("late-first-verdict"));
  } finally { await bridge.close(); io.close(); rmSync(directory, { recursive: true, force: true }); }
});


test("broker transport: never-resolving guard send obeys whole deadline and releases worker capacity", async () => {
  const guard = new XmsgGuardClient({ send: async () => new Promise<string>(() => {}) } as any, { target: "guard", timeoutMs: 50, maxConcurrency: 1 });
  const began = Date.now();
  const bounded = await Promise.race([guard.check({ source: "web", content: { text: "request" } } as any), new Promise<"hung">((resolve) => setTimeout(() => resolve("hung"), 200))]);
  assert.notEqual(bounded, "hung", "guard send exceeded whole 200ms control budget");
  assert.ok(typeof bounded === "object" && "unavailable" in bounded);
  assert.ok(Date.now() - began < 200);
  assert.equal(guard.inFlight, 0, "deadline left guard capacity occupied");
  guard.close();
});

test("broker transport: timed-out send cannot act late and bridge worker continues then closes", async () => {
  const { BrokerBridge } = await import("../src/broker/bridge.ts");
  const directory = mkdtempSync(`${tmpdir()}/genie-bridge-send-deadline-`);
  let sends = 0; let releaseLate!: (id: string) => void;
  const send = async () => {
    if (++sends === 1) return new Promise<string>((resolve) => { releaseLate = resolve; });
    queueMicrotask(() => guard.routeReply("reviewed", JSON.stringify({ verdict: "allow", reason: "reviewed", cleaned_text: "safe" })));
    return "reviewed";
  };
  const guard = new XmsgGuardClient({ send, sendService: send }, { target: "guard", timeoutMs: 50, maxConcurrency: 1 });
  const results: any[] = []; const acts: string[] = [];
  const principal = { service: "gateway", node: "edge" };
  const bridge = new BrokerBridge({ stateRoot: directory, allowlist: [principal], maxBodyBytes: 4096,
    propose: async (_principal, proposal) => {
      const review = await guard.check({ source: "web", content: { text: proposal.body } } as any);
      if ("unavailable" in review) return { thread: "fixture", acted: false, reason: review.unavailable, redactions: [] };
      acts.push(proposal.body!); return { thread: "fixture", acted: true, reason: "reviewed", redactions: [] };
    }, reply: async (_id, text) => { results.push(JSON.parse(text)); } });
  try {
    await bridge.start();
    for (const id of ["first", "second"]) await bridge.accept({ id, origin: principal, text: `[External message via gateway@edge; gateway correlation gw-${"a".repeat(64)}]\n${JSON.stringify({ kind: "gist_comment", id: "abc", body: id })}` });
    const deadline = Date.now() + 200;
    while (results.length < 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 2));
    assert.equal(results.length, 2, "never-resolving send pinned bridge worker");
    assert.deepEqual(acts, ["second"]); assert.equal(results[0].acted, false); assert.equal(results[1].acted, true);
    releaseLate("late"); guard.routeReply("late", JSON.stringify({ verdict: "allow", reason: "too late", cleaned_text: "unsafe" }));
    await Promise.resolve(); assert.deepEqual(acts, ["second"], "late send/reply revived timed-out Act");
    assert.equal(guard.inFlight, 0);
    await Promise.race([bridge.close(), new Promise<never>((_, reject) => setTimeout(() => reject(new Error("bridge close pinned")), 200))]);
  } finally { guard.close(); rmSync(directory, { recursive: true, force: true }); }
});

for (const mode of ["direct", "notice", "reply-fails"]) test(`unhandled inbound logs metadata without content; mode=${mode}`, async () => {
  const notice = mode === "notice";
  const message = {
    id: "direct-message",
    origin: { service: "gateway", node: "edge" },
    text: notice ? JSON.stringify({ error: "not_supported", detail: "PRIVATE_BODY_CANARY 🐈" }) : "PRIVATE_BODY_CANARY 🐈",
    ...(notice ? { inReplyTo: "earlier-message" } : {}),
  };
  const logs: string[] = [];
  const replies: { id: string; text: string; key?: string }[] = [];
  let acknowledged = false;
  let deliveries = 0;
  let acknowledgements = 0;
  const client = {
    register: async () => ({}), close: () => {}, list: async () => [],
    send: async () => "sent", replies: async () => [],
    poll: async () => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      if (acknowledged) return null;
      deliveries++;
      return message;
    },
    ack: async (id: string) => { assert.equal(id, message.id); acknowledged = true; acknowledgements++; },
    reply: async (id: string, text: string, key?: string) => {
      replies.push({ id, text, key });
      if (mode === "reply-fails") throw new Error("PRIVATE_ERROR_CANARY");
      return "notice";
    },
  };
  const io = new XmsgIo({ guardEnable: false, log: (line) => logs.push(line) }, client);
  try {
    await io.register();
    const deadline = Date.now() + 1000;
    while (!acknowledged && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    assert.equal(acknowledged, true);
    assert.equal(acknowledgements, 1);
    assert.equal(deliveries, 1, "failed notice must not redeliver the message");
    assert.equal(logs.length, mode === "reply-fails" ? 2 : 1, "one content-free unhandled kind log required");
    if (mode === "reply-fails") assert.equal(logs[1], "genie: not_supported reply failed");
    assert.equal(logs.join("\n").includes("PRIVATE_ERROR_CANARY"), false);
    assert.match(logs[0], /unhandled kind/);
    assert.match(logs[0], /gateway@edge/);
    assert.match(logs[0], /direct-message/);
    assert.match(logs[0], new RegExp(`bytes=${Buffer.byteLength(message.text)}`));
    assert.equal(logs[0].includes("PRIVATE_BODY_CANARY"), false);
    assert.equal(replies.length, notice ? 0 : 1);
    if (notice) return;
    assert.equal(replies[0].id, message.id);
    assert.deepEqual(JSON.parse(replies[0].text), { error: "not_supported" });
    assert.equal(replies[0].key, "unhandled:direct-message");
  } finally { io.close(); }
});

test("service routes require exact delivery while ordinary session and leaf routes keep send", { timeout: 15_000 }, async () => {
  const directory = mkdtempSync(`${tmpdir()}/genie-strict-wire-`);
  const frames: any[] = [];
  const service = { address: "guard@node", kind: "service", status: "live", node: "node" };
  const inventory = {
    status: "ok",
    nodes: [{ node: "node", status: "ok" }],
    recipients: [{ ...service, kind: "instance" }, service],
    truncated: false,
  };
  let list = inventory;
  let refused = false;
  let listBarrier: ((release: () => void) => void) | undefined;
  const server = createServer((socket) => {
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString();
      const end = buffer.indexOf("\n");
      if (end < 0) return;
      const frame = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      frames.push(frame);
      const result = frame.action === "list" ? list
        : frame.action === "send_service" && refused
          ? { status: "error", error: "bad_request", detail: "unsupported action" }
          : { status: "ok", message_id: "message", address: frame.to, outcome: "queued" };
      const release = () => socket.end(JSON.stringify(result) + "\n");
      if (frame.action === "list" && listBarrier) listBarrier(release);
      else release();
    });
  });
  await new Promise<void>((resolve) => server.listen(`${directory}/agent.sock`, resolve));
  const client = new SocketXmsg(directory, "genie");
  const io = new XmsgIo({ guardEnable: false }, client);
  try {
    assert.equal(await io.xmsg.send(" svc:expert@node ", "draft", "thread#1"), "message");
    assert.deepEqual(frames.at(-1), { action: "send_service", to: "expert@node", text: "draft", idempotency_key: "thread#1" });

    assert.equal(await io.xmsg.send("expert@node", "draft", "thread#2"), "message");
    assert.deepEqual(frames.at(-1), { action: "send_service", to: "expert@node", text: "draft", idempotency_key: "thread#2" });

    assert.equal(await client.send("session-label@node", "draft", "thread#3"), "message");
    assert.deepEqual(frames.at(-1), { action: "send", to: "session-label@node", text: "draft", idempotency_key: "thread#3" });

    assert.equal(await client.sendService("guard", "screen", "guard#1"), "message");
    assert.deepEqual(frames.slice(-2), [
      { action: "list", kind: "service", status: "live", name: "guard" },
      { action: "send_service", to: "guard@node", text: "screen", idempotency_key: "guard#1" },
    ]);

    for (const [reply, code] of [
      [{ ...inventory, recipients: [{ ...service, kind: "instance" }] }, "not_found"],
      [{ ...inventory, nodes: [], recipients: [service] }, "unavailable"],
      [{ ...inventory, nodes: [{ node: "other", status: "ok" }], recipients: [service] }, "not_found"],
      [{ ...inventory, nodes: [...inventory.nodes, { node: "other", status: "ok" }],
         recipients: [service, { ...service, address: "guard@other", node: "other" }] }, "ambiguous"],
      [{ ...inventory, truncated: true }, "unavailable"],
      [{ ...inventory, nodes: [{ node: "node", status: "timeout" }] }, "unavailable"],
    ] as const) {
      list = reply;
      const start = frames.length;
      await assert.rejects(client.sendService("guard", "screen", "rejected"), { code });
      assert.deepEqual(frames.slice(start).map((frame) => frame.action), ["list"]);
    }

    list = inventory;
    const lateLookup = new Promise<() => void>((resolve) => { listBarrier = resolve; });
    const start = frames.length;
    const deadline = Date.now() + 1_000;
    const sending = client.sendService("guard", "late lookup", "late", deadline);
    const release = await lateLookup;
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, deadline + 1 - Date.now())));
    release();
    await assert.rejects(sending, /strict service send deadline expired/);
    assert.deepEqual(frames.slice(start).map((frame) => frame.action), ["list"]);

    refused = true;
    const guard = new XmsgGuardClient(client, { target: "svc:guard@node" });
    const refusal = await guard.check({ source: "web", history: [], content: { text: "screen" } });
    assert.ok("unavailable" in refusal && refusal.unavailable.includes("unsupported action"));
    assert.deepEqual(frames.slice(start).map((frame) => frame.action), ["list", "send_service"]);
  } finally {
    io.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(directory, { recursive: true, force: true });
  }
});

test("offline service refuses guard and escalation sends with typed not_found without falling back to send", { timeout: 15_000 }, async () => {
  const directory = mkdtempSync(`${tmpdir()}/genie-offline-svc-`);
  const frames: any[] = [];
  const server = createServer((socket) => {
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString();
      const end = buffer.indexOf("\n");
      if (end < 0) return;
      const frame = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      frames.push(frame);
      // Session-only label exists, but service is offline: send succeeds, send_service refuses not_found.
      const result = frame.action === "send_service"
        ? { status: "error", error: "not_found", detail: "service offline" }
        : { status: "ok", message_id: "misdelivered-to-session", address: frame.to, outcome: "queued" };
      socket.end(JSON.stringify(result) + "\n");
    });
  });
  await new Promise<void>((resolve) => server.listen(`${directory}/agent.sock`, resolve));
  const client = new SocketXmsg(directory, "genie");
  const io = new XmsgIo({ guardEnable: false }, client);
  try {
    await assert.rejects(
      io.xmsg.send("expert@node", "escalation", "thread#offline"),
      (err: unknown) => err instanceof XmsgError && err.code === "not_found",
    );
    const guard = new XmsgGuardClient(client, { target: "guard@node" });
    const guardRes = await guard.check({ source: "web", history: [], content: { text: "screen" } });
    assert.ok("unavailable" in guardRes && guardRes.unavailable.includes("service offline"));
    assert.deepEqual(frames.map((frame) => frame.action), ["send_service", "send_service"]);
  } finally {
    io.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(directory, { recursive: true, force: true });
  }
});
