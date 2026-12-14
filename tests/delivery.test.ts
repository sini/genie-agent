import { createXmsgEndpointResolver, XmsgEndpointError } from "../src/dispatcher/xmsg.ts";
// Dispatcher delivery's gating oracle (design oracle 28), against an xmsg fake with X9's
// at-least-once queue and X10's idempotency keys, and a herdr fake whose session xmsg lists only
// after a delay. Run with `node --test tests/delivery.test.ts`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { chmodSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { createServer as netServer } from "node:net";
import { createServer as httpServer } from "node:http";
import { tmpdir } from "node:os";
import {
  Delivery,
  Dispatcher,
  parseExpertReply,
  SocketXmsg,
  UNAVAILABLE,
  XmsgError,
  type DeliveryOptions,
  type Inbound,
  type Options,
  type XmsgClient,
} from "../src/dispatcher/index.ts";
import { awaitRegister, backoff, checkSessionPresence, isConnectionError, isTerminalXmsgError, withAttemptDeadline } from "../src/dispatcher/xmsg.ts";
import type { Herdr, HerdrAgent, StartSpec } from "../src/dispatcher/herdr.ts";
import { errors as schemaErrors, load as loadSchema } from "../src/tier1/schema.ts";

const validReply = (answer: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ answer, confidence: 0.9, gaps: [], tier: "expert", ...extra });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (what: string, p: () => boolean, ms = 2000) => {
  for (const end = Date.now() + ms; !p(); await sleep(5)) if (Date.now() > end) assert.fail(`timed out: ${what}`);
};

class FakeXmsg implements XmsgClient {
  queue: Inbound[] = [];
  listed = new Set<string>();
  deliveries: { session: string; text: string }[] = [];
  relayed: { id: string; text: string }[] = [];
  answers = new Map<string, string>();
  // The next n sends deliver and then lose their response.
  lose = 0;
  onReply?: () => void;
  private keys = new Map<string, string>();

  async poll(): Promise<Inbound | null> {
    return this.queue[0] ?? null;
  }
  async ack(id: string): Promise<void> {
    if (this.queue[0]?.id === id) this.queue.shift();
  }
  async send(session: string, text: string, key: string): Promise<string> {
    if (!this.listed.has(session)) throw new XmsgError("not_found", `session '${session}'`);
    const seen = this.keys.get(key);
    if (seen) return seen;
    this.deliveries.push({ session, text });
    const id = `sent-${this.deliveries.length}`;
    this.keys.set(key, id);
    if (this.lose-- > 0) throw new Error("response lost");
    if (this.answers.has(id)) {
      this.queue.push({ id: `reply-${id}`, text: this.answers.get(id)!, inReplyTo: id });
      this.onReply?.();
    }
    return id;
  }
  async replies(id: string, waitMs: number): Promise<string[]> {
    for (const end = Date.now() + waitMs; Date.now() < end; await sleep(2)) {
      const a = this.answers.get(id);
      if (a !== undefined) return [a];
    }
    return [];
  }
  async reply(id: string, text: string): Promise<void> {
    this.relayed.push({ id, text });
  }
  async list(): Promise<string[]> {
    return [...this.listed];
  }
  // The session answers its n-th delivery.
  answer(n: number, text: string): void {
    const sent = `sent-${n}`;
    this.answers.set(sent, text);
    if (this.deliveries.length >= n) {
      this.queue.push({ id: `reply-${sent}`, text, inReplyTo: sent });
      this.onReply?.();
    }
  }
}

// A herdr server whose sessions xmsg lists `readyMs` after the start returns.
class FakeHerdr implements Herdr {
  starts: StartSpec[] = [];
  closes: string[] = [];
  panes = new Map<string, string>();
  readyMs = 0;
  hold: Promise<void> | null = null;
  private next = 2;
  private readonly x: FakeXmsg;
  constructor(x: FakeXmsg) {
    this.x = x;
  }

  async start(spec: StartSpec): Promise<string> {
    this.starts.push(spec);
    if (this.hold) await this.hold;
    const pane = `w1:p${this.next++}`;
    const session = spec.args[spec.args.findIndex((a) => a === "--session-id" || a === "--resume") + 1];
    this.panes.set(pane, session);
    setTimeout(() => this.x.listed.add(session), this.readyMs);
    return pane;
  }
  async close(pane: string): Promise<void> {
    this.closes.push(pane);
    this.x.listed.delete(this.panes.get(pane)!);
    this.panes.delete(pane);
  }
  async list(): Promise<HerdrAgent[]> {
    return [...this.panes.keys()].map((pane) => ({ pane }));
  }
}

const setup = () => {
  const x = new FakeXmsg();
  const herdr = new FakeHerdr(x);
  const o: Options = {
    stateDir: `${mkdtempSync(`${tmpdir()}/d1b-`)}/state`,
    herdr,
    xmsg: x,
    pickToken: () => ({ id: "tok-a", configDir: "/cfg/tok-a" }),
    cwd: "/cwd",
  };
  const live: Delivery[] = [];
  x.onReply = () => {
    for (const d of live) if (!d.isStopped()) void d.pump(0);
  };
  let clock = 1_000_000;
  const tick = (ms: number) => (clock += ms);
  // `packages` boots the production thread key, the package's thread_id; otherwise a message
  // `<thread>:<body>` names its thread.
  const boot = async (extra: DeliveryOptions = {}, packages = false) => {
    const d = await Dispatcher.open(o);
    const threadOf = packages ? {} : { threadOf: (m: Inbound) => m.text.split(":")[0] };
    const del = new Delivery(d, x, { ...threadOf, readyPollMs: 5, replyTimeoutMs: 1500, ...extra });
    del.start();
    live.push(del);
    return { d, del };
  };
  // Receive one supervisor message `<thread>:<body>`.
  const msg = (id: string, text: string) => x.queue.push({ id, text });
  return { x, herdr, o, boot, msg, tick, now: () => clock, stop: () => live.forEach((d) => d.stop()) };
};

// Every cell stops its dispatchers, so a red cell fails rather than hanging the run.
const cell = (name: string, body: (s: ReturnType<typeof setup>) => Promise<void>) =>
  test(name, async () => {
    const s = setup();
    try {
      await body(s);
    } finally {
      s.stop();
    }
  });

// A thread that has had one turn answered and is parked.
const parkedThread = async (s: ReturnType<typeof setup>) => {
  const { d, del } = await s.boot();
  s.msg("m0", "t:first");
  await del.pump(0);
  await until("first delivery", () => s.x.deliveries.length === 1);
  s.x.answer(1, validReply("a0"));
  await until("first reply", () => s.x.relayed.length === 1);
  await d.park("t");
  del.stop();
};

cell("oracle 28: a message to a parked thread is buffered, delivered once xmsg lists the resumed uuid, and answered", async (s) => {
  await parkedThread(s);
  s.herdr.readyMs = 60;
  const { d, del } = await s.boot();
  s.msg("m1", "t:second");
  await del.pump(0);
  await until("delivery after resume", () => s.x.deliveries.length === 2);
  assert.equal(s.herdr.starts.length, 2);
  assert.deepEqual(s.herdr.starts[1].args, ["--resume", d.journal.threads.t.session]);
  s.x.answer(2, validReply("a1"));
  await until("reply", () => s.x.relayed.length === 2);
  assert.deepEqual(s.x.relayed[1], { id: "m1", text: validReply("a1") });
});

cell("a send that finds the session gone parks the thread, resumes it and delivers", async (s) => {
  const { d, del } = await s.boot();
  await d.escalate("t");
  await until("listed", () => s.x.listed.size === 1);
  s.x.listed.clear(); // the session died; the journal still says live
  s.msg("m1", "t:hello");
  await del.pump(0);
  await until("delivery", () => s.x.deliveries.length === 1);
  assert.equal(s.herdr.closes.length, 1);
  assert.deepEqual(s.herdr.starts[1].args, ["--resume", d.journal.threads.t.session]);
});

cell("two buffered messages and one arriving during the resume are delivered in order", async (s) => {
  await parkedThread(s);
  let release!: () => void;
  s.herdr.hold = new Promise((r) => (release = r));
  const { del } = await s.boot();
  for (const id of ["m1", "m2"]) {
    s.msg(id, `t:${id}`);
    await del.pump(0);
  }
  await until("resume started", () => s.herdr.starts.length === 2);
  s.msg("m3", "t:m3");
  await del.pump(0);
  release();
  await until("three deliveries", () => s.x.deliveries.length === 4);
  assert.deepEqual(s.x.deliveries.slice(1).map((m) => m.text), ["t:m1", "t:m2", "t:m3"]);
});

cell("a send within 1 s of a reply is never lost to a park", async (s) => {
  const { del } = await s.boot({ now: s.now, idleMs: 1000, replyTimeoutMs: 60_000 });
  s.msg("m1", "t:one");
  await del.pump(0);
  await until("delivery", () => s.x.deliveries.length === 1);
  s.x.answer(1, validReply("a1"));
  await until("reply", () => s.x.relayed.length === 1);
  s.tick(500);
  assert.equal(del.parkable("t"), false, "parkable 500 ms after a reply");
  s.msg("m2", "t:two");
  await del.pump(0);
  await until("second delivery", () => s.x.deliveries.length === 2);
  s.tick(5000);
  assert.equal(del.parkable("t"), false, "parkable with a message outstanding");
  s.x.answer(2, validReply("a2"));
  await until("second reply", () => s.x.relayed.length === 2);
  assert.equal(del.parkable("t"), false, "parkable at the reply");
  s.tick(1000);
  assert.equal(del.parkable("t"), true, "not parkable at the idle threshold");
});

cell("a live thread is parkable one hour after its last reply and not before", async (s) => {
  const { del } = await s.boot({ now: s.now });
  s.msg("m1", "t:one");
  await del.pump(0);
  await until("delivery", () => s.x.deliveries.length === 1);
  s.x.answer(1, validReply("a1"));
  await until("reply", () => s.x.relayed.length === 1);
  s.tick(59 * 60_000);
  assert.equal(del.parkable("t"), false, "parkable at 59 min");
  s.tick(60_000);
  assert.equal(del.parkable("t"), true, "not parkable at 60 min");
});

cell("a retried send with the same key yields one turn", async (s) => {
  const { del } = await s.boot();
  s.x.lose = 1;
  s.msg("m1", "t:once");
  await del.pump(0);
  await until("delivery", () => s.x.deliveries.length >= 1);
  s.x.answer(1, validReply("a1"));
  await until("reply", () => s.x.relayed.length === 1);
  await del.settled();
  assert.equal(s.x.deliveries.length, 1);
  assert.deepEqual(s.x.relayed, [{ id: "m1", text: validReply("a1") }]);
});

cell("restart: a dispatcher killed between a send and its reply still relays the reply", async (s) => {
  const first = await s.boot();
  s.msg("m1", "t:q");
  await first.del.pump(0);
  await until("delivery", () => s.x.deliveries.length === 1);
  first.del.stop(); // the kill
  const { del } = await s.boot();
  s.x.answer(1, validReply("a1"));
  await until("relay after restart", () => s.x.relayed.length === 1);
  assert.deepEqual(s.x.relayed, [{ id: "m1", text: validReply("a1") }]);
});

cell("a buffered message survives a kill before its delivery", async (s) => {
  await parkedThread(s);
  s.herdr.hold = new Promise(() => {}); // the resume never returns before the kill
  const first = await s.boot();
  s.msg("m1", "t:held");
  await first.del.pump(0);
  first.del.stop();
  s.herdr.hold = null;
  const { del } = await s.boot();
  await until("delivery after restart", () => s.x.deliveries.length === 2);
  assert.equal(s.x.deliveries[1].text, "t:held");
});

cell("a message is acknowledged only after its journal write", async (s) => {
  const first = await s.boot();
  first.del.stop();
  s.msg("m1", "t:keep");
  chmodSync(s.o.stateDir, 0o500); // the journal write fails: a crash before the ack
  await assert.rejects(first.del.pump(0));
  chmodSync(s.o.stateDir, 0o700);
  const { del } = await s.boot();
  assert.equal(await del.pump(0), true, "the message was not redelivered");
  await until("delivery", () => s.x.deliveries.length === 1);
});

cell("a turn with no reply within the timeout ends expert unavailable, and a late reply is dropped", async (s) => {
  const { del } = await s.boot({ replyTimeoutMs: 50 });
  s.msg("m1", "t:slow");
  await del.pump(0);
  await until("timeout", () => s.x.relayed.length === 1);
  assert.deepEqual(s.x.relayed, [{ id: "m1", text: UNAVAILABLE }]);
  s.x.answer(1, validReply("late"));
  await sleep(100);
  assert.equal(s.x.relayed.length, 1);
});

cell(
  "oracle GE1: malformed expert replies (plain text, empty answer, missing/wrong tier, out-of-range confidence, forged approval, deferred proposal) are rejected back to the expert session with a schema error, never relayed, and leave the turn outstanding until a valid reply arrives",
  async (s) => {
    // 1. Verify runtime validator matches schemas/expert-reply.json on all valid & invalid fixtures
    const schema = loadSchema("expert-reply");
    const validDir = new URL("../schemas/fixtures/expert-reply/valid/", import.meta.url).pathname;
    const invalidDir = new URL("../schemas/fixtures/expert-reply/invalid/", import.meta.url).pathname;
    const validFiles = readdirSync(validDir).filter((f) => f.endsWith(".json"));
    const invalidFiles = readdirSync(invalidDir).filter((f) => f.endsWith(".json"));
    assert.ok(validFiles.length >= 2, "expected >= 2 valid expert-reply fixtures");
    assert.ok(invalidFiles.length >= 5, "expected >= 5 invalid expert-reply fixtures");
    for (const file of validFiles) {
      const raw = readFileSync(`${validDir}${file}`, "utf8");
      assert.deepEqual(schemaErrors(schema, JSON.parse(raw)), [], `valid fixture ${file} must pass schema`);
      assert.equal(parseExpertReply(raw).ok, true, `valid fixture ${file} must pass parseExpertReply`);
    }
    for (const file of invalidFiles) {
      const raw = readFileSync(`${invalidDir}${file}`, "utf8");
      assert.ok(schemaErrors(schema, JSON.parse(raw)).length > 0, `invalid fixture ${file} must fail schema`);
      assert.equal(parseExpertReply(raw).ok, false, `invalid fixture ${file} must fail parseExpertReply`);
    }

    // 2. Deliver an escalation turn to thread "t"
    const { d, del } = await s.boot({ now: s.now, idleMs: 1000, replyTimeoutMs: 60_000 });
    s.msg("m1", "t:question requiring expert");
    await del.pump(0);
    await until("initial delivery", () => s.x.deliveries.length === 1);
    assert.equal(d.journal.threads.t.outstanding.length, 1);
    const sentId = d.journal.threads.t.outstanding[0].sent;
    assert.equal(sentId, "sent-1");

    // 3. Feed malformed replies on sent-1: plain string, empty answer, missing tier, forged approval, deferred proposal
    const malformedPayloads: [string, RegExp][] = [
      ["plain text not json", /invalid JSON/],
      [JSON.stringify({ answer: "", confidence: 0.9, gaps: [], tier: "expert" }), /\$\.answer: length 0 < minLength 1/],
      [JSON.stringify({ answer: "ok", confidence: 0.9, gaps: [] }), /missing required property 'tier'/],
      [JSON.stringify({ answer: "ok", confidence: 1.5, gaps: [], tier: "expert" }), /\$\.confidence: 1\.5 > maximum 1/],
      [
        JSON.stringify({ answer: "ok", confidence: 0.9, gaps: [], tier: "expert", approval: true }),
        /additional property 'approval' not allowed/,
      ],
      [
        JSON.stringify({
          answer: "ok",
          confidence: 0.9,
          gaps: [],
          tier: "expert",
          proposal: { kind: "gist", title: "t", body: "b", files: { "a.nix": "{}" } },
        }),
        /additional property 'proposal' not allowed/,
      ],
    ];

    for (const [idx, [badText, expectedErr]] of malformedPayloads.entries()) {
      const deliveriesBefore = s.x.deliveries.length;
      s.x.queue.push({ id: `bad-${idx}`, text: badText, inReplyTo: sentId });
      assert.equal(await del.pump(0), true);
      assert.equal(s.x.relayed.length, 0, `malformed reply #${idx} must NEVER be relayed to supervisor`);
      assert.equal(
        d.journal.threads.t.outstanding.length,
        1,
        `malformed reply #${idx} must keep the turn in t.outstanding`,
      );
      assert.equal(d.journal.threads.t.outstanding[0].sent, sentId);
      assert.equal(del.parkable("t"), false, "thread with outstanding turn must not be parkable");
      assert.equal(
        s.x.deliveries.length,
        deliveriesBefore + 1,
        `malformed reply #${idx} must send an error notice back to the expert session`,
      );
      const errDelivery = s.x.deliveries.at(-1)!;
      assert.equal(errDelivery.session, d.journal.threads.t.session);
      assert.match(errDelivery.text, /expert reply rejected \(schemas\/expert-reply\.json\)/);
      assert.match(errDelivery.text, expectedErr);
    }

    // 4. Now send a valid expert-reply JSON on the same sent-1: it resolves the turn and relays
    const good = validReply("verified answer after fixing schema error", {
      confidence: 0.95,
      gaps: ["minor edge case"],
      escalate: true,
    });
    s.x.queue.push({ id: "good-1", text: good, inReplyTo: sentId });
    assert.equal(await del.pump(0), true);
    assert.deepEqual(s.x.relayed, [{ id: "m1", text: good }]);
    assert.equal(d.journal.threads.t.outstanding.length, 0, "valid reply clears t.outstanding");
  },
);

const pkg = (thread_id: string, q: string) => JSON.stringify({ thread_id, cleaned_question: q });

cell("two packages with one thread_id reach one session, and another thread_id a second", async (s) => {
  const { d, del } = await s.boot({}, true);
  for (const [id, t] of [["m1", "$a"], ["m2", "$a"], ["m3", "$b"]]) {
    s.msg(id, pkg(t, id));
    await del.pump(0);
  }
  await until("three deliveries", () => s.x.deliveries.length === 3);
  assert.deepEqual(Object.keys(d.journal.threads).sort(), ["$a", "$b"]);
  assert.equal(s.herdr.starts.length, 2);
  const [a1, a2, b] = s.x.deliveries.map((m) => m.session);
  assert.equal(a1, a2);
  assert.notEqual(a1, b);
});

cell("a message that is not a package is answered expert unavailable, acknowledged, and makes no thread", async (s) => {
  const { del } = await s.boot({}, true);
  const bad = ["not json", "null", JSON.stringify({ cleaned_question: "q" }), pkg("", "q"), JSON.stringify({ thread_id: 5 })];
  for (const [i, text] of bad.entries()) {
    s.msg(`m${i}`, text);
    assert.equal(await del.pump(0), true);
  }
  assert.deepEqual(s.x.queue, [], "every message acknowledged");
  assert.deepEqual(s.x.relayed, bad.map((_, i) => ({ id: `m${i}`, text: UNAVAILABLE })));
  assert.equal(s.herdr.starts.length, 0);
  assert.deepEqual((await Dispatcher.open(s.o)).journal.threads, {}, "nothing journalled");
});

// The real client, by its frames, against a socket server per xmsg socket.
test("the socket client speaks X9 on register.sock, attested sends on agent.sock and http.sock reads", async () => {
  for (const split of [false, true]) {
  const dir = mkdtempSync(`${tmpdir()}/xm-`);
  const paths = { agentSocket: `${split ? mkdtempSync(`${tmpdir()}/xm-a-`) : dir}/agent.sock`,
    registerSocket: `${split ? mkdtempSync(`${tmpdir()}/xm-r-`) : dir}/register.sock`,
    httpSocket: `${split ? mkdtempSync(`${tmpdir()}/xm-h-`) : dir}/http.sock` };
  const frames: any[] = [];
  const sockets = new Set<any>();
  const lines = (answer: (f: any) => object) => (c: any) => {
    sockets.add(c);
    c.on("close", () => sockets.delete(c));
    let buf = "";
    c.setEncoding("utf8");
    c.on("data", (d: string) => {
      for (buf += d; buf.includes("\n"); buf = buf.slice(buf.indexOf("\n") + 1)) {
        const f = JSON.parse(buf.slice(0, buf.indexOf("\n")));
        frames.push(f);
        c.write(`${JSON.stringify(answer(f))}\n`);
      }
    });
  };
  const reg = netServer(lines((f) =>
    f.harness ? { status: "ok", address: "genie-expert@node", node: "node" }
    : f.action === "poll" ? { action: "deliver", messageId: "01A", text: "t:hi", fromName: "x", envelope: "e", inReplyTo: null }
    : { status: "ok" }));
  const agent = netServer(lines((f) =>
    f.to === "gone" ? { status: "error", error: "not_found", detail: "session 'gone'" }
    : f.action === "send" ? { status: "ok", message_id: "01B", address: `${f.to}@node`, outcome: "delivered" }
    : { status: "ok", reply: {} }));
  const http = httpServer((req: any, res: any) => {
    frames.push(req.url);
    res.end(JSON.stringify(req.url === "/v1/recipients?kind=instance" ? { recipients: [{ address: "u-1@node" }] } : [{ seq: 1, text: "r" }]));
  });
  await Promise.all([[reg, "register"], [agent, "agent"], [http, "http"]].map(
    ([s, n]: any) => new Promise((r) => s.listen(paths[`${n}Socket` as keyof typeof paths], r))));
  const c = new SocketXmsg(split ? paths : dir, "genie-expert");
  try {
    const regRes = await c.register();
    assert.deepEqual(regRes, { address: "genie-expert@node", node: "node" });
    assert.deepEqual(await c.poll(30_000), { id: "01A", text: "t:hi" });
    await c.ack("01A");
    assert.equal(await c.send("u-1", "body", "01A#1"), "01B");
    await assert.rejects(c.send("gone", "body", "k"), (e: any) => e instanceof XmsgError && e.code === "not_found");
    await c.reply("01A", "answer");
    assert.deepEqual(await c.list(), ["u-1@node", "u-1"]);
    assert.deepEqual(await c.replies("01B", 1500), ["r"]);
    assert.deepEqual(frames, [
      { harness: "svc", name: "genie-expert" },
      { action: "poll", waitSecs: 30 },
      { action: "ack", messageId: "01A" },
      { action: "send", to: "u-1", text: "body", idempotency_key: "01A#1" },
      { action: "send", to: "gone", text: "body", idempotency_key: "k" },
      { action: "reply", messageId: "01A", text: "answer" },
      "/v1/recipients?kind=instance",
      "/v1/messages/01B/replies?wait=2",
    ]);
  } finally {
    c.close();
    for (const s of sockets) s.destroy();
    for (const s of [reg, agent]) s.close();
    (http as any).closeAllConnections?.();
    http.close();
  }
  }
});

// An xmsg restart mid-run closes the registration: run() re-registers in-process and keeps
// delivering, where the dispatcher used to exit 1 and wait on a systemd restart.
cell("a lost xmsg connection re-registers in-process and run() keeps delivering", async (s) => {
  const { del } = await s.boot();
  const x = s.x as FakeXmsg & { register?: () => Promise<unknown> };
  let registers = 0;
  x.register = async () => {
    registers++;
  };
  const realPoll = x.poll.bind(x);
  let failed = false;
  x.poll = async () => {
    if (!failed) {
      failed = true;
      throw new Error("/run/user/1000/xmsg/register.sock: connection closed");
    }
    await sleep(5); // a real poll long-polls; an instant one would starve the timers
    return realPoll();
  };
  const logs: string[] = [];
  s.msg("m1", "t1:hello");
  const running = del.run({ wait: async () => {}, log: (l) => logs.push(l) });
  await until("m1 acknowledged after the reconnect", () => !x.queue.some((m) => m.id === "m1"));
  del.stop();
  await running;
  assert.equal(registers, 1, "re-registered once");
  assert.ok(logs.includes("genie-dispatcher: re-registered on xmsg"));
});

test("run() still throws a non-connection error", async () => {
  const s = setup();
  try {
    const { del } = await s.boot();
    s.x.poll = async () => {
      throw new Error("xmsg poll: unexpected {}");
    };
    await assert.rejects(del.run({ wait: async () => {} }), /unexpected/);
  } finally {
    s.stop();
  }
});

// A register.sock that accepts and never answers (an xmsg daemon swapped out under a live
// connection) must fail the call, so awaitRegister backs off and retries on a fresh connection.
test("a register call with no reply fails as a connection error and awaitRegister retries", async () => {
  const dir = mkdtempSync(`${tmpdir()}/xm-`);
  let connections = 0;
  const reg = netServer((c: any) => {
    connections++;
    const n = connections;
    let buf = "";
    c.setEncoding("utf8");
    c.on("data", (d: string) => {
      for (buf += d; buf.includes("\n"); buf = buf.slice(buf.indexOf("\n") + 1)) {
        if (n > 1) c.write(`${JSON.stringify({ status: "ok", address: "genie-expert@node", node: "node" })}\n`);
      }
    });
  });
  await new Promise((r) => reg.listen(`${dir}/register.sock`, r));
  const c = new SocketXmsg(dir, "genie-expert", 100);
  const waits: string[] = [];
  try {
    const started = Date.now();
    await awaitRegister(c, async () => {}, (l) => waits.push(l), undefined, { service: "genie-expert" });
    assert.ok(Date.now() - started < 2000, "the silent connection is abandoned at the deadline");
    assert.equal(connections, 2, "the retry opens a fresh connection");
    assert.equal(c.address, "genie-expert@node");
    assert.match(waits[0] ?? "", /waiting for xmsg: .*register\.sock: no reply within 100 ms/);
  } finally {
    c.close();
    reg.close();
  }
});

test("SocketXmsg finds a session by name past the 50-item cap among 60 instances", async () => {
  const dir = mkdtempSync(`${tmpdir()}/xmsg-cap-`);
  const urls: string[] = [];
  const targetUuid = "55555555-5555-4555-8555-555555555559";
  const targetName = "genie-target";
  const all = Array.from({ length: 60 }, (_, i) =>
    i === 59
      ? { address: `${targetUuid}@node`, label: targetName }
      : { address: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}@node`, label: `inst-${i}` },
  );
  const sockets = new Set<any>();
  const http = httpServer((req: any, res: any) => {
    urls.push(req.url);
    const parsed = new URL(req.url, "http://localhost");
    const name = parsed.searchParams.get("name");
    const filtered = name === null ? all : all.filter((r) => r.label === name);
    const capped = filtered.slice(0, 50);
    res.end(JSON.stringify({ recipients: capped, total: filtered.length, truncated: filtered.length > 50 }));
  });
  http.on("connection", (s) => { sockets.add(s); s.on("close", () => sockets.delete(s)); });
  await new Promise((r) => http.listen(`${dir}/http.sock`, r));
  const c = new SocketXmsg(dir, "genie-expert");
  try {
    assert.equal(await checkSessionPresence(c, targetUuid, targetName), "present");
    assert.deepEqual(urls, [`/v1/recipients?kind=instance&name=${targetName}`]);
  } finally {
    c.close();
    for (const s of sockets) s.destroy();
    (http as any).closeAllConnections?.();
    http.close();
  }
});

test("truncated /v1/recipients response without the session is treated as unknown, never absent", async () => {
  const dir = mkdtempSync(`${tmpdir()}/xmsg-trunc-`);
  const targetUuid = "66666666-6666-4666-8666-666666666666";
  const sockets = new Set<any>();
  const http = httpServer((_req: any, res: any) => {
    res.end(
      JSON.stringify({
        recipients: [{ address: "00000000-0000-4000-8000-000000000000@node", label: "other" }],
        total: 60,
        truncated: true,
      }),
    );
  });
  http.on("connection", (s) => { sockets.add(s); s.on("close", () => sockets.delete(s)); });
  await new Promise((r) => http.listen(`${dir}/http.sock`, r));
  const c = new SocketXmsg(dir, "genie-expert");
  try {
    assert.equal(await checkSessionPresence(c, targetUuid, "genie-missing"), "unknown");
  } finally {
    c.close();
    for (const s of sockets) s.destroy();
    (http as any).closeAllConnections?.();
    http.close();
  }
});

const doctorPaths = {
  endpoints_usable: true,
  agent_socket: "/doctor/agent.sock",
  register_socket: "/doctor/register.sock",
  http_socket: "/doctor/http.sock",
};

test("xmsg endpoints: per-socket precedence and explicit directory compatibility", async () => {
  let calls = 0;
  const resolve = createXmsgEndpointResolver({
    env: { XMSG_AGENT_SOCK: "/env/agent.sock", XMSG_REGISTER_SOCK: "/env/register.sock", XDG_RUNTIME_DIR: "/legacy" },
    probe: async () => { calls++; return { stdout: JSON.stringify(doctorPaths) }; },
  });
  assert.deepEqual(await resolve({ agentSocket: "/explicit/agent.sock" }), {
    agentSocket: "/explicit/agent.sock", registerSocket: "/env/register.sock", httpSocket: "/doctor/http.sock",
  });
  assert.equal(calls, 1);
  assert.deepEqual(await resolve({ xmsgDir: "/compat", httpSocket: "/separate/http.sock" }), {
    agentSocket: "/compat/agent.sock", registerSocket: "/compat/register.sock", httpSocket: "/separate/http.sock",
  });
  assert.equal(calls, 1, "fully explicit paths must not invoke doctor");
  let unused = 0;
  const explicit = createXmsgEndpointResolver({ env: {}, probe: async () => { unused++; throw new Error("unexpected probe"); } });
  await explicit({ xmsgDir: "/compat" });
  assert.equal(unused, 0);
  const pinned = createXmsgEndpointResolver({ env: { XMSG_AGENT_SOCK: "/a", XMSG_REGISTER_SOCK: "/r", XMSG_HTTP_SOCK: "/h" },
    probe: async () => { throw new Error("all environment pins must skip doctor"); } });
  assert.deepEqual(await pinned(), { agentSocket: "/a", registerSocket: "/r", httpSocket: "/h" });
});

test("xmsg endpoints: one bounded doctor probe caches usable nonzero-health JSON", async () => {
  const environment = { XMSG_DB_PATH: "/selected/state.db", XDG_RUNTIME_DIR: "/selected/runtime" };
  const calls: any[] = [];
  const resolve = createXmsgEndpointResolver({ env: environment, probe: async (file, args, options) => {
    calls.push({ file, args, options });
    return { stdout: JSON.stringify(doctorPaths), error: Object.assign(new Error("PRIVATE_STDERR"), { code: 1 }) };
  } });
  environment.XMSG_DB_PATH = "/later/state.db";
  const [a, b] = await Promise.all([resolve(), resolve()]);
  assert.deepEqual(a, b);
  assert.equal(a.agentSocket, "/doctor/agent.sock");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].file, "xmsg");
  assert.deepEqual(calls[0].args, ["doctor", "--json"]);
  assert.equal(calls[0].options.timeout, 3000);
  assert.equal(calls[0].options.killSignal, "SIGKILL");
  assert.equal(calls[0].options.maxBuffer, 65536);
  assert.equal(calls[0].options.shell, false);
  assert.equal(calls[0].options.env.XMSG_DB_PATH, "/selected/state.db");
  assert.equal(calls[0].options.env.XDG_RUNTIME_DIR, "/selected/runtime");
});

test("xmsg endpoints: missing CLI falls back once without leaking errors", async () => {
  const logs: string[] = [];
  let calls = 0;
  const resolve = createXmsgEndpointResolver({ env: { XDG_RUNTIME_DIR: "/runtime" }, log: (s) => logs.push(s),
    probe: async () => { calls++; return { stdout: "PRIVATE_STDOUT", error: Object.assign(new Error("PRIVATE_STDERR"), { code: "ENOENT" }) }; } });
  const expected = { agentSocket: "/runtime/xmsg/agent.sock", registerSocket: "/runtime/xmsg/register.sock", httpSocket: "/runtime/xmsg/http.sock" };
  assert.deepEqual(await resolve(), expected);
  assert.deepEqual(await resolve(), expected);
  assert.equal(calls, 1);
  assert.deepEqual(logs, ["genie: xmsg legacy socket fallback (CLI unavailable)"]);
});

test("xmsg endpoints: answered JSON without an endpoint contract refuses legacy fallback", async () => {
  const logs: string[] = [];
  const resolve = createXmsgEndpointResolver({ env: { XDG_RUNTIME_DIR: "/runtime", XMSG_AGENT_SOCK: "/pinned/agent" },
    log: (line) => logs.push(line), probe: async () => ({ stdout: JSON.stringify({ checks: [] }) }) });
  await assert.rejects(resolve({ registerSocket: "/explicit/register" }), /invalid endpoint report/);
  assert.deepEqual(logs, []);
});

test("xmsg endpoints: refusal and unsafe reports never route to legacy", async () => {
  for (const report of [
    { endpoints_usable: false }, { ...doctorPaths, agent_socket: "relative.sock" },
    { ...doctorPaths, register_socket: "/bad\0sock" }, { ...doctorPaths, http_socket: null },
    { endpoints_usable: "true" }, [], null,
  ]) {
    const logs: string[] = [];
    const resolve = createXmsgEndpointResolver({ env: { XDG_RUNTIME_DIR: "/legacy" }, log: (s) => logs.push(s),
      probe: async () => ({ stdout: JSON.stringify(report) }) });
    await assert.rejects(resolve(), XmsgEndpointError);
    assert.deepEqual(logs, []);
  }
  const invalid = createXmsgEndpointResolver({ env: { XDG_RUNTIME_DIR: "/legacy" }, probe: async () => ({ stdout: "PRIVATE_OUTPUT" }) });
  await assert.rejects(invalid(), (e: Error) => e instanceof XmsgEndpointError && !e.message.includes("PRIVATE_OUTPUT"));
  const thrown = createXmsgEndpointResolver({ probe: async () => { throw new Error("PRIVATE_ERROR"); } });
  await assert.rejects(thrown(), (e: Error) => e instanceof XmsgEndpointError && !e.message.includes("PRIVATE"));
});

test("xmsg endpoints: bounded probe failures are cached and do not expose output", async () => {
  for (const error of [Object.assign(new Error("PRIVATE_ERROR"), { killed: true }),
    Object.assign(new Error("PRIVATE_ERROR"), { code: "ETIMEDOUT" }),
    Object.assign(new Error("PRIVATE_ERROR"), { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" })]) {
    let calls = 0;
    const resolve = createXmsgEndpointResolver({ env: { XDG_RUNTIME_DIR: "/legacy" }, probe: async () => {
      calls++; return { stdout: JSON.stringify(doctorPaths), error };
    } });
    for (let i = 0; i < 2; i++) await assert.rejects(resolve(), (e: Error) => e instanceof XmsgEndpointError && !e.message.includes("PRIVATE"));
    assert.equal(calls, 1);
  }
});

test("xmsg endpoints: leaf registration uses its reported path without sibling guessing", async () => {
  const resolve = createXmsgEndpointResolver({ env: {}, probe: async () => ({ stdout: JSON.stringify({ ...doctorPaths,
    register_socket: null, leaf_register_socket: "/separate/leaf.sock", http_socket: null }) }) });
  assert.deepEqual(await resolve({}, ["registerSocket"]), { agentSocket: "/doctor/agent.sock", registerSocket: "/separate/leaf.sock" });
  await assert.rejects(resolve(), /omitted a required endpoint/);
});

test("xmsg endpoints: unsafe explicit pins and absent legacy runtime refuse", async () => {
  let calls = 0;
  const resolve = createXmsgEndpointResolver({ env: {}, probe: async () => { calls++; return { stdout: "", error: Object.assign(new Error(), { code: "ENOENT" }) }; } });
  await assert.rejects(resolve({ agentSocket: "relative" }), XmsgEndpointError);
  await assert.rejects(resolve({ agentSocket: null } as any), XmsgEndpointError);
  assert.equal(calls, 0);
  await assert.rejects(resolve(), /XDG_RUNTIME_DIR/);
  const bad = createXmsgEndpointResolver({ env: { XMSG_HTTP_SOCK: "relative", XDG_RUNTIME_DIR: "/legacy" }, probe: async () => { throw new Error("unsafe env must not probe"); } });
  await assert.rejects(bad(), XmsgEndpointError);
});


test("xmsg endpoints: registration-only client skips CLI and unused HTTP refuses without retry", async () => {
  const directory = mkdtempSync(`${tmpdir()}/xm-reg-`);
  const registerSocket = `${directory}/register.sock`;
  let calls = 0;
  const sockets = new Set<any>();
  const server = netServer((socket) => {
    sockets.add(socket);
    socket.setEncoding("utf8");
    let buffer = "";
    socket.on("data", (data) => {
      buffer += data;
      while (buffer.includes("\n")) {
        const end = buffer.indexOf("\n");
        const frame = JSON.parse(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
        socket.write(JSON.stringify(frame.harness ? { status: "ok", address: "guard@node", node: "node" } : { action: "timeout" }) + "\n");
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(registerSocket, resolve));
  const resolve = createXmsgEndpointResolver({ env: {}, probe: async () => { calls++; throw new Error("unexpected CLI probe"); } });
  const client = new SocketXmsg({ registerSocket }, "guard", { resolve, required: ["registerSocket"] });
  try {
    await client.register();
    assert.equal(await client.poll(1), null);
    await client.register();
    await assert.rejects(client.list(), /httpSocket is unavailable/);
    await assert.rejects(client.send("target", "text", "key"), /agentSocket is unavailable/);
    assert.equal(calls, 0, "unused operations and reconnect must not discover endpoints");
  } finally { client.close(); for (const socket of sockets) socket.destroy(); server.close(); }
});

test("xmsg endpoints: delayed registration retains discovery refusal without unhandled rejection", async () => {
  let calls = 0;
  const resolve = createXmsgEndpointResolver({ env: {}, probe: async () => {
    calls++; return { stdout: JSON.stringify({ endpoints_usable: false }) };
  } });
  const client = new SocketXmsg({}, "guard", { resolve, required: ["registerSocket"] });
  await new Promise<void>((done) => setImmediate(done));
  assert.equal(calls, 0, "constructor must not start discovery before registration");
  await assert.rejects(client.register(), /doctor refused endpoint resolution/);
  await assert.rejects(client.register(), /doctor refused endpoint resolution/);
  assert.equal(calls, 1);
  client.close();
});

test("xmsg endpoints: options grace deadline also applies after doctor discovery", async () => {
  const directory = mkdtempSync(`${tmpdir()}/xm-grace-`);
  const registerSocket = `${directory}/register.sock`;
  const sockets = new Set<any>();
  const server = netServer((socket) => { sockets.add(socket); });
  await new Promise<void>((resolve) => server.listen(registerSocket, resolve));
  let probes = 0;
  const resolve = createXmsgEndpointResolver({ env: {}, probe: async () => {
    probes++; return { stdout: JSON.stringify({ endpoints_usable: true, register_socket: registerSocket }) };
  } });
  const client = new SocketXmsg({}, "guard", { resolve, required: ["registerSocket"], graceMs: 100 });
  try {
    await assert.rejects(client.register(), (error: Error) => isConnectionError(error) && error.message.includes("no reply within 100 ms"));
    assert.equal(probes, 1);
  } finally { client.close(); for (const socket of sockets) socket.destroy(); server.close(); }
});

test("xmsg endpoints: stale invalidation cannot discard a concurrent reconnect probe", async () => {
  let probes = 0;
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const resolve = createXmsgEndpointResolver({ env: {}, probe: async () => {
    probes++;
    if (probes > 1) await held;
    return { stdout: JSON.stringify({ ...doctorPaths, register_socket: probes === 1 ? "/old/register" : "/new/register" }) };
  } });
  const first = await resolve();
  const stale = await resolve();
  assert.equal(probes, 1);
  resolve.invalidate!(first);
  const reconnects = Array.from({ length: 32 }, () => resolve());
  assert.equal(probes, 2, "one replacement probe starts for concurrent attempts");
  resolve.invalidate!(stale);
  resolve.invalidate!(first);
  const extra = resolve();
  assert.equal(probes, 2, "old transport failures must not discard the new in-flight probe");
  release();
  for (const paths of await Promise.all([...reconnects, extra])) assert.equal(paths.registerSocket, "/new/register");
  resolve.invalidate!(stale);
  assert.equal((await resolve()).registerSocket, "/new/register");
  assert.equal(probes, 2, "no disconnect means no additional probe");
});

test("xmsg endpoints: disconnect reconnects once to the changed path while pins stay fixed", async () => {
  const firstPath = `${mkdtempSync(`${tmpdir()}/xm-old-`)}/register.sock`;
  const nextPath = `${mkdtempSync(`${tmpdir()}/xm-new-`)}/register.sock`;
  const sockets = new Set<any>();
  let dropOld = false;
  let holdOldPoll: (() => void) | undefined;
  let newConnections = 0;
  const server = (address: string) => netServer((socket) => {
    sockets.add(socket);
    if (address === "new@node") newConnections++;
    socket.setEncoding("utf8");
    let buffer = "";
    socket.on("data", (data) => {
      buffer += data;
      while (buffer.includes("\n")) {
        const end = buffer.indexOf("\n");
        const frame = JSON.parse(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
        if (frame.harness) socket.write(JSON.stringify({ status: "ok", address, node: "node" }) + "\n");
        else if (holdOldPoll && address === "old@node") { const held = holdOldPoll; holdOldPoll = undefined; held(); }
        else if (dropOld && address === "old@node") socket.destroy();
        else socket.write(JSON.stringify({ action: "timeout" }) + "\n");
      }
    });
  });
  const old = server("old@node"), next = server("new@node");
  await Promise.all([new Promise<void>((done) => old.listen(firstPath, done)), new Promise<void>((done) => next.listen(nextPath, done))]);
  let target = firstPath, probes = 0;
  const resolve = createXmsgEndpointResolver({ env: {}, probe: async () => {
    probes++; return { stdout: JSON.stringify({ endpoints_usable: true, register_socket: target, http_socket: null }) };
  } });
  const client = new SocketXmsg({}, "guard", { resolve, required: ["registerSocket"] });
  const pinnedOptions = { registerSocket: firstPath };
  const pinned = new SocketXmsg(pinnedOptions, "pinned", { resolve, required: ["registerSocket"] });
  pinnedOptions.registerSocket = nextPath;
  try {
    assert.equal(probes, 0, "construction must not probe");
    await awaitRegister(client, async () => { throw new Error("startup must not wait"); }, () => {});
    assert.equal(client.address, "old@node");
    const pollSeen = new Promise<void>((done) => { holdOldPoll = done; });
    const abandonedPoll = client.poll(1);
    await pollSeen;
    client.close();
    await assert.rejects(abandonedPoll, isConnectionError);
    assert.equal((await client.register()).address, "old@node");
    assert.equal(probes, 1, "intentional close must retain discovery");
    for (let i = 0; i < 3; i++) assert.equal(await client.poll(1), null);
    assert.equal(probes, 1, "messages must not probe");
    dropOld = true;
    const disconnect = await client.poll(1).then(() => undefined, (error) => error);
    assert.ok(isConnectionError(disconnect));
    target = nextPath;
    let waitStarted!: () => void, releaseAbort!: () => void;
    const startedAbort = new Promise<void>((done) => { waitStarted = done; });
    const heldAbort = new Promise<void>((done) => { releaseAbort = done; });
    const controller = new AbortController();
    const aborted = awaitRegister(client, async (ms) => { assert.ok(ms >= 750 && ms <= 1000, `expected jittered <=1000ms, got ${ms}`); waitStarted(); await heldAbort; }, () => {}, controller.signal, { initialError: disconnect });
    await startedAbort;
    assert.equal(probes, 1, "replacement probe must wait for reconnect backoff");
    controller.abort(); releaseAbort();
    await assert.rejects(aborted, /aborted/);
    assert.equal(probes, 1, "abort during backoff must execute zero replacement probes");
    let waited = 0, allWaiting!: () => void, releaseReconnect!: () => void;
    const waiting = new Promise<void>((done) => { allWaiting = done; });
    const heldReconnect = new Promise<void>((done) => { releaseReconnect = done; });
    const reconnects = Array.from({ length: 32 }, () => awaitRegister(client, async (ms) => {
      assert.ok(ms >= 750 && ms <= 1000, `expected jittered <=1000ms, got ${ms}`); if (++waited === 32) allWaiting(); await heldReconnect;
    }, () => {}, undefined, { initialError: disconnect }));
    await waiting;
    assert.equal(probes, 1, "all concurrent reconnects wait before discovery");
    releaseReconnect();
    await Promise.all(reconnects);
    assert.equal(client.address, "new@node");
    assert.equal(probes, 2, "concurrent reconnects execute one replacement probe");
    assert.equal(newConnections, 1, "concurrent registration is single-flight too");
    assert.equal(await client.poll(1), null);
    assert.equal(probes, 2);
    assert.equal((await pinned.register()).address, "old@node", "explicit startup pin is snapshotted");
    await assert.rejects(pinned.poll(1), isConnectionError);
    assert.equal((await pinned.register()).address, "old@node");
    assert.equal((await resolve({}, ["registerSocket"])).registerSocket, nextPath);
    assert.equal(probes, 2, "pinned disconnect must not invalidate another doctor's cache");
  } finally {
    client.close(); pinned.close();
    for (const socket of sockets) socket.destroy();
    old.close(); next.close();
  }
});


test("xmsg endpoints: startup is immediate and failed registrations retain exponential backoff", async () => {
  let calls = 0;
  const waits: number[] = [];
  await awaitRegister({ register: async () => { calls++; } }, async (ms) => { waits.push(ms); }, () => {});
  assert.equal(calls, 1);
  assert.deepEqual(waits, []);
  calls = 0;
  await awaitRegister({ register: async () => {
    if (++calls < 4) throw Object.assign(new Error("refused"), { code: "ECONNREFUSED" });
  } }, async (ms) => { waits.push(ms); }, () => {}, undefined, { startMs: 3, maxMs: 5, random: () => 0 });
  assert.equal(calls, 4);
  assert.deepEqual(waits, [3, 5, 5]);
});

test("awaitRegister applies jitter, enforces per-attempt deadline, and never retries terminal auth errors", async () => {
  const waits: number[] = [];
  let calls = 0;
  let randCalls = 0;
  const seq = [1, 0, 0.5];
  await awaitRegister(
    {
      register: async () => {
        calls++;
        if (calls < 4) throw Object.assign(new Error("refused"), { code: "ECONNREFUSED" });
      },
    },
    async (ms) => { waits.push(ms); },
    () => {},
    undefined,
    { startMs: 100, maxMs: 300, jitter: 0.25, random: () => seq[randCalls++ % seq.length] },
  );
  assert.deepEqual(waits, [75, 200, 263]);

  // Hung register attempt hits bounded attemptTimeoutMs and retries.
  let timedCalls = 0;
  const timedWaits: number[] = [];
  await awaitRegister(
    {
      register: async () => {
        timedCalls++;
        if (timedCalls === 1) await new Promise(() => {});
      },
    },
    async (ms) => { timedWaits.push(ms); },
    () => {},
    undefined,
    { startMs: 10, maxMs: 50, attemptTimeoutMs: 15, random: () => 0 },
  );
  assert.equal(timedCalls, 2);
  assert.deepEqual(timedWaits, [10]);

  // Terminal authority errors are never retried; free-text detail on transient code is retried.
  assert.equal(isTerminalXmsgError(new XmsgError("unavailable", "lease released or denied during restart")), false);
  for (const code of ["denied", "forbidden", "unauthorized", "revoked", "released"]) {
    let termCalls = 0;
    const termWaits: number[] = [];
    const err = new XmsgError(code, `${code} by authority`);
    assert.equal(isTerminalXmsgError(err), true);
    await assert.rejects(
      awaitRegister(
        { register: async () => { termCalls++; throw err; } },
        async (ms) => { termWaits.push(ms); },
        () => {},
      ),
      (caught: unknown) => caught === err,
    );
    assert.equal(termCalls, 1);
    assert.deepEqual(termWaits, []);
  }
});

test("SocketXmsg: poll deadline closes stale socket and drops late reply, and transient/timed-out discovery recovers without caching failure", async () => {
  const dir = mkdtempSync(`${tmpdir()}/genie-socket-deadline-`);
  const registerSocket = `${dir}/register.sock`;
  let connCount = 0;
  let staleSocketClosed = false;
  let releaseLateDiscovery!: () => void;
  const lateDiscoveryHeld = new Promise<void>((done) => { releaseLateDiscovery = done; });
  const sockets: import("node:net").Socket[] = [];
  const server = netServer((sock) => {
    sockets.push(sock);
    const id = ++connCount;
    let buf = "";
    sock.setEncoding("utf8");
    sock.on("close", () => { if (id === 1) staleSocketClosed = true; });
    sock.on("data", (chunk: string) => {
      buf += chunk;
      for (let idx; (idx = buf.indexOf("\n")) >= 0; ) {
        const frame = JSON.parse(buf.slice(0, idx));
        buf = buf.slice(idx + 1);
        if (frame.harness === "svc") {
          sock.write(`${JSON.stringify({ status: "ok", address: `genie-${id}@node`, node: "node", capabilities: [] })}\n`);
        } else if (frame.action === "poll") {
          if (id === 1) {
            // Delay reply past attempt deadline; attempt should close socket before late write.
            setTimeout(() => {
              if (!sock.destroyed) {
                sock.write(`${JSON.stringify({ action: "deliver", messageId: "stale-late-msg", text: "stale" })}\n`);
              }
            }, 60);
          } else {
            sock.write(`${JSON.stringify({ action: "deliver", messageId: "fresh-msg", text: "fresh" })}\n`);
          }
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(registerSocket, resolve));
  let resolveAttempts = 0;
  const client = new SocketXmsg(
    { registerSocket },
    "genie",
    {
      required: ["registerSocket"],
      resolve: async () => {
        resolveAttempts++;
        if (resolveAttempts === 1) {
          await lateDiscoveryHeld;
          return { registerSocket };
        }
        if (resolveAttempts === 2) {
          throw Object.assign(new Error("transient discovery ECONNREFUSED"), { code: "ECONNREFUSED" });
        }
        return { registerSocket };
      },
    },
  );
  try {
    // 1st attempt times out during discovery, 2nd fails discovery transiently, 3rd succeeds.
    await awaitRegister(client, async () => {}, () => {}, undefined, {
      startMs: 5,
      maxMs: 10,
      attemptTimeoutMs: 15,
      random: () => 0,
    });
    assert.equal(resolveAttempts, 3);
    assert.equal(client.address, "genie-1@node");
    // Unblock the 1st timed-out discovery and ensure it cannot overwrite or publish later.
    releaseLateDiscovery();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(client.address, "genie-1@node");

    // Poll on conn #1 hits 15ms deadline, closes socket #1, and drops late reply.
    await assert.rejects(
      withAttemptDeadline((s) => client.poll(1000, s), 15, "xmsg poll"),
      (e: unknown) => isConnectionError(e),
    );
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(staleSocketClosed, true, "timed-out poll must close the underlying socket");

    // Reconnect on conn #2 receives fresh-msg cleanly without seeing stale-late-msg.
    await client.register();
    assert.equal(client.address, "genie-2@node");
    const msg = await withAttemptDeadline((s) => client.poll(1000, s), 200, "xmsg poll");
    assert.deepEqual(msg, { id: "fresh-msg", text: "fresh" });
  } finally {
    client.close();
    for (const s of sockets) s.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("backoff: default sleep removes abort listeners on timer completion and abort (many-retry fixture)", async () => {
  const controller = new AbortController();
  let attempts = 0;
  let maxListenersSeen = 0;
  await backoff(
    async () => {
      maxListenersSeen = Math.max(maxListenersSeen, getEventListeners(controller.signal, "abort").length);
      if (++attempts < 40) throw Object.assign(new Error("transient"), { code: "ECONNREFUSED" });
      return "ok";
    },
    {
      startMs: 1,
      maxMs: 1,
      jitter: 0,
      shouldRetry: isConnectionError,
      onWait: () => {},
      signal: controller.signal,
    },
  );
  assert.equal(attempts, 40);
  assert.ok(maxListenersSeen <= 1, `expected <=1 abort listener during retries, saw ${maxListenersSeen}`);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

test("xmsg endpoints: only the exact unsupported-command reply permits old CLI fallback", async () => {
  const stderr = "error: unrecognized subcommand 'doctor'\n\nUsage: xmsg <COMMAND>\n\nFor more information, try '--help'.\n";
  const logs: string[] = [];
  let probes = 0;
  const resolve = createXmsgEndpointResolver({ env: { XDG_RUNTIME_DIR: "/runtime" }, log: (line) => logs.push(line), probe: async () => {
    probes++; return { stdout: "", stderr, error: Object.assign(new Error("PRIVATE_ERROR"), { code: 2 }) };
  } });
  assert.equal((await resolve()).registerSocket, "/runtime/xmsg/register.sock");
  await resolve();
  assert.equal(probes, 1);
  assert.deepEqual(logs, ["genie: xmsg legacy socket fallback (CLI does not support doctor)"]);
  for (const result of [
    { stdout: "", stderr, error: Object.assign(new Error(), { code: 1 }) },
    { stdout: "", stderr: `PRIVATE_PREFIX\n${stderr}`, error: Object.assign(new Error(), { code: 2 }) },
    { stdout: "PRIVATE_OUTPUT", stderr, error: Object.assign(new Error(), { code: 2 }) },
    { stdout: "", stderr: stderr.replace("'doctor'", "'other'"), error: Object.assign(new Error(), { code: 2 }) },
    { stdout: "", stderr, error: Object.assign(new Error(), { code: 2, killed: true }) },
    { stdout: JSON.stringify({ endpoints_usable: false }), stderr, error: Object.assign(new Error(), { code: 2 }) },
  ]) {
    const unsafeLogs: string[] = [];
    const unsafe = createXmsgEndpointResolver({ env: { XDG_RUNTIME_DIR: "/runtime" }, log: (line) => unsafeLogs.push(line), probe: async () => result });
    await assert.rejects(unsafe(), XmsgEndpointError);
    assert.deepEqual(unsafeLogs, []);
  }
});
