import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripTypeScriptTypes } from "node:module";
import { test } from "node:test";
import { XmsgIo } from "../src/root/io.ts";
import { rootXmsgEndpoints } from "../src/root/main.ts";

// Exercise the real entrypoint with gated dependencies, without exporting a test-only API.
const source = readFileSync(new URL("../src/root/main.ts", import.meta.url), "utf8");
const start = source.indexOf("async function run(");
const end = source.indexOf("\nconst isTestRunner", start);
assert.ok(start >= 0 && end > start, "root entrypoint changed; update the executable fixture");
const declaration = stripTypeScriptTypes(source.slice(start, end));

test("root startup: shutdown handlers precede intake while startup readiness is delayed", async () => {
  for (const signal of ["SIGTERM", "SIGINT"]) {
    let release!: () => void;
    let resumed!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const active = new Promise<void>((resolve) => { resumed = resolve; });
    const signals = new EventEmitter();
    const order: string[] = [];
    let closed = false;
    class Io {
      async register(pump: boolean) { assert.equal(pump, false); order.push("registered"); }
      close() { closed = true; order.push("closed"); }
      resume() { order.push("poll"); signals.emit(signal); resumed(); }
    }
    const root = {
      async start() { order.push("starting"); await gate; order.push("ready"); },
      async run() { order.push("run"); },
      async stop() { order.push("stopped"); },
    };
    const run = new Function("readFileSync", "validateRootConfig", "XmsgIo", "main", "process", "rootXmsgEndpoints", `${declaration}\nreturn run;`)(
      () => JSON.stringify({ xmsg: {} }), () => ({ guardEnable: false }), Io, () => root, signals, rootXmsgEndpoints,
    );
    const running = run({ configPath: "fixture", xmsgDir: "/fixture" });
    try {
      await active;
      assert.ok(order.includes("starting"), "control did not hold startup readiness");
      assert.ok(!order.includes("ready"));
      assert.equal(closed, true, `${signal} before startup readiness was ignored`);
    } finally {
      release();
      await running;
    }
    assert.deepEqual(order, ["registered", "poll", "closed", "starting", "ready", "run", "stopped"]);
  }
});

test("root startup: shutdown handlers precede registration, which may wait on xmsg indefinitely", async () => {
  for (const signal of ["SIGTERM", "SIGINT"]) {
    const signals = new EventEmitter();
    const order: string[] = [];
    class Io {
      closed = false;
      // Registration still waiting on xmsg when the stop arrives; close aborts it.
      async register() {
        signals.emit(signal);
        if (this.closed) throw new Error("aborted");
        order.push("registered");
      }
      close() { this.closed = true; order.push("closed"); }
      resume() { order.push("poll"); }
    }
    const run = new Function("readFileSync", "validateRootConfig", "XmsgIo", "main", "process", "rootXmsgEndpoints", `${declaration}\nreturn run;`)(
      () => JSON.stringify({ xmsg: {} }), () => ({ guardEnable: false }), Io, () => { order.push("main"); }, signals, rootXmsgEndpoints,
    );
    await run({ configPath: "fixture", xmsgDir: "/fixture" });
    assert.deepEqual(order, ["closed"], `${signal} during registration must stop cleanly`);
  }
});

test("startup warns only when a strict route needs an unadvertised capability", async () => {
  const dir = mkdtempSync(join(tmpdir(), "genie-hello-"));
  let hello: object = {};
  const server = createServer((socket) => {
    socket.once("data", () => socket.write(JSON.stringify({
      status: "ok", address: "genie@fixture", node: "fixture", ...hello,
    }) + "\n"));
  });
  await new Promise<void>((ready) => server.listen(join(dir, "register.sock"), ready));
  try {
    for (const [expertRoutes, guard, capabilities, warns] of [
      [undefined, null, undefined, true],
      [["expert"], { target: "svc:guard@fixture" }, undefined, true],
      [["expert"], { target: "guard@fixture" }, undefined, true],
      [[], null, undefined, false],
      [undefined, null, ["strict_service_send"], false],
    ] as const) {
      hello = capabilities === undefined ? {} : { capabilities };
      const logs: string[] = [];
      const io = new XmsgIo({ xmsgDir: dir, expertRoutes, guard, log: (line) => logs.push(line) });
      try {
        await io.register(false);
        assert.equal(logs.some((line) => line.includes("strict_service_send")), warns);
      } finally {
        io.close();
      }
    }
  } finally {
    await new Promise<void>((done) => server.close(() => done()));
    rmSync(dir, { recursive: true, force: true });
  }
});
