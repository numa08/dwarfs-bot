// GOAL.mdの「今回の合格条件」を確かめる。先に pnpm server start を実行しておく。
// テスト名の「条件N」は、合格条件の番号を表す。
import assert from "node:assert/strict";
import net from "node:net";
import os from "node:os";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { connectTestRcon, loadTestServer, type TestServer } from "@dwarfs-bot/test-server/connection";
import { openServerLog, type ServerLog } from "@dwarfs-bot/test-server/log";
import type { Rcon } from "@dwarfs-bot/test-server/rcon";
import {
  BOT_A,
  BOT_B,
  callError,
  connect,
  fetchWithHeaders,
  freePort,
  join,
  leave,
  players,
  spawnServer,
  startServer,
  startSlowRelay,
  waitFor,
  waitUntilGone,
} from "./harness.ts";

const INSTRUCTIONS =
  "このサーバーでMinecraftのボットを操作するときは、最初に`join`を呼び、最後に`leave`を呼んでください。`join`が返す`lease_id`を控え、ほかのツールを呼ぶときは必ず渡してください。";
/** 「参加できませんでした」のような、参加に失敗したエラーと区別する。 */
const ALREADY_JOINED = /すでに参加|参加の処理中/;
const JOIN_LIMIT_MS = 30_000;
const LEAVE_LIMIT_MS = 10_000;
/** 残るはずのボットが、遅れて切断されないかを見る時間。 */
const SETTLE_MS = 1_500;
/** 参加や退出がサーバーのログに出るまで待つ時間。 */
const LOG_LIMIT_MS = 5_000;
const options = { timeout: 60_000 };

let server: TestServer;
let rcon: Rcon;

before(async () => {
  // .env.testに接続先がなければ、ここで失敗し、MCPサーバーを起動しない。
  server = loadTestServer();
  rcon = await connectTestRcon(server);
});
after(() => {
  rcon?.close();
});

const count = async (log: ServerLog, text: string) => (await log.lines()).filter((line) => line.endsWith(text)).length;

async function assertStays(...names: string[]): Promise<void> {
  await sleep(SETTLE_MS);
  assert.deepEqual(await players(rcon), names);
}

test(
  "条件1: 一覧を取得しただけではボットが現れず、instructionsとツールの定義が仕様どおりになる",
  options,
  async (t) => {
    const mcp = await startServer(t, server, rcon);
    const client = await connect(t, mcp.url);
    const { tools } = await client.listTools();
    await assertStays();

    assert.equal(client.getInstructions(), INSTRUCTIONS);
    assert.deepEqual(tools.map((tool) => tool.name).sort(), ["join", "leave"]);
    const leaveTool = tools.find((tool) => tool.name === "leave");
    assert.deepEqual(leaveTool?.inputSchema.required, ["lease_id"]);
    const definitions = JSON.stringify(tools);
    for (const bot of [BOT_A, BOT_B]) assert.ok(!definitions.includes(bot), "ツールの定義にBOT_IDSの名前がある");
  },
);

test("条件2: joinすると、30秒以内にbot_idと同じ名前でlistに現れる", options, async (t) => {
  const mcp = await startServer(t, server, rcon);
  const client = await connect(t, mcp.url);
  const start = Date.now();
  await join(client, BOT_A);
  assert.deepEqual(await players(rcon), [BOT_A]);
  assert.ok(Date.now() - start < JOIN_LIMIT_MS);
});

test("条件3: leaveすると10秒以内にいなくなり、もう一度joinすると、違うlease_idでまた現れる", options, async (t) => {
  const mcp = await startServer(t, server, rcon);
  const client = await connect(t, mcp.url);
  const first = await join(client, BOT_A);
  const start = Date.now();
  await leave(client, first, BOT_A);
  await waitUntilGone(rcon, BOT_A, start);

  const second = await join(client, BOT_A);
  assert.notEqual(second, first);
  await assertStays(BOT_A);
});

test("条件4: 参加中のbot_idでのjoinはエラーになり、最初のボットは残って退出させられる", options, async (t) => {
  const mcp = await startServer(t, server, rcon);
  const client = await connect(t, mcp.url);
  const log = await openServerLog();
  const lease = await join(client, BOT_A);
  assert.match(await callError(client, "join", { bot_id: BOT_A }), ALREADY_JOINED);
  await assertStays(BOT_A);
  assert.equal(await count(log, `${BOT_A} left the game`), 0, "最初のボットが切断された");
  const start = Date.now();
  await leave(client, lease, BOT_A);
  await waitUntilGone(rcon, BOT_A, start);
});

test("条件4: 同じbot_idでのjoinを2つ同時に送ると、片方だけが成功し、参加は1回だけになる", options, async (t) => {
  const mcp = await startServer(t, server, rcon);
  const clients = [await connect(t, mcp.url), await connect(t, mcp.url)];
  const log = await openServerLog();
  const results = await Promise.all(
    clients.map((client) => client.callTool({ name: "join", arguments: { bot_id: BOT_A } })),
  );
  const failed = results.filter((result) => result.isError);
  assert.equal(failed.length, 1, `片方だけの成功にならなかった: ${JSON.stringify(results.map((r) => r.content))}`);
  assert.match(JSON.stringify(failed[0]?.content), ALREADY_JOINED);
  await assertStays(BOT_A);
  assert.equal(await count(log, `${BOT_A} joined the game`), 1);
});

test("条件5: 違うbot_idの2体が同時に参加でき、片方が退出しても、もう片方は残る", options, async (t) => {
  const mcp = await startServer(t, server, rcon);
  const client = await connect(t, mcp.url);
  const leaseA = await join(client, BOT_A);
  await join(client, BOT_B);
  assert.deepEqual(await players(rcon), [BOT_A, BOT_B]);
  const start = Date.now();
  await leave(client, leaseA, BOT_A);
  await waitUntilGone(rcon, BOT_A, start);
  await assertStays(BOT_B);
});

test("条件6: 使えないbot_idと、bot_idの未指定では、エラーになって参加しない", options, async (t) => {
  const mcp = await startServer(t, server, rcon);
  const client = await connect(t, mcp.url);
  const log = await openServerLog();
  for (const bot of ["McpTestX", BOT_A.toLowerCase()]) {
    assert.match(await callError(client, "join", { bot_id: bot }), /名前.*確かめ/, bot);
  }
  await callError(client, "join", {});
  await sleep(SETTLE_MS);
  const joined = (await log.lines()).filter((line) => line.endsWith("joined the game"));
  assert.deepEqual(joined, []);

  // 上のエラーが、joinそのものの失敗によるものではないことを確かめる。
  await join(client, BOT_A);
});

test("条件7: 不正なlease_idでのleaveは、joinが必要だと分かるエラーになり、ボットは残る", options, async (t) => {
  const mcp = await startServer(t, server, rcon);
  const client = await connect(t, mcp.url);
  const released = await join(client, BOT_A);
  await leave(client, released, BOT_A);
  await waitUntilGone(rcon, BOT_A);
  await join(client, BOT_A);
  const log = await openServerLog();

  const cases: [name: string, args: Record<string, unknown>][] = [
    ["未指定", {}],
    ["文字列でない値", { lease_id: 5 }],
    ["UUIDでない文字列", { lease_id: "abc" }],
    ["発行していないUUID", { lease_id: crypto.randomUUID() }],
    ["退出済みのボットのlease_id", { lease_id: released }],
  ];
  for (const [name, args] of cases) {
    const text = await callError(client, "leave", args);
    assert.match(text, /join/, name);
    assert.match(text, /lease_id/, name);
  }
  await assertStays(BOT_A);
  assert.equal(await count(log, `${BOT_A} left the game`), 0, "ボットが退出した");
});

test("条件8: kickされたあと、すぐにjoinでき、前のlease_idでは退出させられない", options, async (t) => {
  const mcp = await startServer(t, server, rcon);
  const client = await connect(t, mcp.url);
  const old = await join(client, BOT_A);
  assert.match(await rcon.send(`kick ${BOT_A}`), /Kicked/);
  await waitUntilGone(rcon, BOT_A);
  // listから消えたあと、MCPサーバーが切断に気づくまでの、わずかな遅れだけを許す。
  await sleep(500);
  await join(client, BOT_A);
  assert.match(await callError(client, "leave", { lease_id: old }), /join/);
  await assertStays(BOT_A);
});

test("条件9: banされていると30秒以内にエラーになり、pardonするとjoinできる", options, async (t) => {
  const mcp = await startServer(t, server, rcon);
  const client = await connect(t, mcp.url);
  // 参加したことのない名前は、banしても拒否できないことがある。
  await leave(client, await join(client, BOT_A), BOT_A);
  await waitUntilGone(rcon, BOT_A);
  t.after(() => rcon.send(`pardon ${BOT_A}`));
  assert.match(await rcon.send(`ban ${BOT_A}`), /Banned/);

  const start = Date.now();
  assert.match(await callError(client, "join", { bot_id: BOT_A }), /ban/);
  assert.ok(Date.now() - start < JOIN_LIMIT_MS);
  assert.deepEqual(await players(rcon), []);

  assert.match(await rcon.send(`pardon ${BOT_A}`), /Unbanned/);
  await join(client, BOT_A);
  assert.deepEqual(await players(rcon), [BOT_A]);
});

test("条件10: 期限が切れたボットだけが10秒以内にいなくなり、joinし直せる", options, async (t) => {
  const leaseMs = 12_000;
  const mcp = await startServer(t, server, rcon, { LEASE_SECONDS: String(leaseMs / 1_000) });
  const client = await connect(t, mcp.url);
  const leaseA = await join(client, BOT_A);
  const expiresAt = Date.now() + leaseMs;
  // Aの退出が期限から10秒近く遅れても、Bの期限が先に来ないように、10秒空ける。
  await sleep(10_000);
  await join(client, BOT_B);
  assert.deepEqual(await players(rcon), [BOT_A, BOT_B], "期限より前にいなくなった");

  await sleep(Math.max(0, expiresAt - Date.now()));
  await waitUntilGone(rcon, BOT_A, expiresAt);
  assert.deepEqual(await players(rcon), [BOT_B]);
  // listから消えたあと、MCPサーバーが退出の完了に気づくまでの遅れを許す。
  await sleep(500);
  assert.match(await callError(client, "leave", { lease_id: leaseA }), /join/);
  await join(client, BOT_A);
  assert.deepEqual(await players(rcon), [BOT_A, BOT_B]);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  test(`条件11: 参加中に${signal}で止めると、プロセスが終わり、10秒以内に2体ともいなくなる`, options, async (t) => {
    const mcp = await startServer(t, server, rcon);
    const client = await connect(t, mcp.url);
    await join(client, BOT_A);
    await join(client, BOT_B);
    assert.deepEqual(await players(rcon), [BOT_A, BOT_B]);
    const start = Date.now();
    mcp.signal(signal);
    await mcp.exited;
    await waitUntilGone(rcon, BOT_A, start);
    await waitUntilGone(rcon, BOT_B, start);
  });
}

test("条件11: joinの処理中にSIGINTかSIGTERMで止めると、プロセスが終わり、ボットが残らない", options, async (t) => {
  // 10秒待つのを1回で済ませるため、2つのシグナルを、別々のMCPサーバーとボットで同時に確かめる。
  const cases = [
    ["SIGINT", BOT_A],
    ["SIGTERM", BOT_B],
  ] as const;
  await Promise.all(
    cases.map(async ([signal, bot]) => {
      const relay = await startSlowRelay(t, server, 400);
      const mcp = await startServer(t, server, rcon, { MC_PORT: String(relay.port) });
      const client = await connect(t, mcp.url);
      let returned: unknown;
      client.callTool({ name: "join", arguments: { bot_id: bot } }).then(
        (result) => {
          returned = result.content;
        },
        () => {}, // 止めると、返答を待っていた呼び出しは失敗する。
      );
      await waitFor(
        "joinがテスト用サーバーへの接続を始める",
        () => {
          assert.equal(returned, undefined, `接続する前にjoinが返った: ${JSON.stringify(returned)}`);
          return relay.connections() > 0;
        },
        LOG_LIMIT_MS,
      );
      await sleep(800);
      assert.equal(returned, undefined, "止める前にjoinが終わった");
      mcp.signal(signal);
      await mcp.exited;
    }),
  );
  await sleep(LEAVE_LIMIT_MS);
  assert.deepEqual(await players(rcon), []);
});

for (const name of ["MC_HOST", "MC_PORT", "BOT_IDS"]) {
  test(`条件12: ${name}が空なら、その名前を示して、0以外の終了コードで終わる`, options, async (t) => {
    const child = spawnServer(server, await freePort(), { [name]: "" });
    t.after(() => child.kill("SIGKILL"));
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (text: string) => {
      stderr += text;
    });
    const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
    await waitFor("設定が足りないMCPサーバーが終わる", () => child.exitCode !== null, 5_000);
    await closed;
    assert.notEqual(child.exitCode, 0);
    assert.match(stderr, new RegExp(name));
  });
}

test("条件13: 許可していないOriginやHostでのjoinは403になり、ボットが現れない", options, async (t) => {
  const mcp = await startServer(t, server, rcon);
  const request = async (headers: Record<string, string>) => {
    let status = 0;
    const client = await connect(
      t,
      mcp.url,
      fetchWithHeaders(headers, (value) => {
        status = value;
      }),
    );
    await client.callTool({ name: "join", arguments: { bot_id: BOT_A } }).catch(() => {});
    return status;
  };
  const rejected: Record<string, string>[] = [{ origin: "https://example.com" }, { host: "example.com" }];
  for (const headers of rejected) {
    assert.equal(await request(headers), 403, JSON.stringify(headers));
    await assertStays();
  }
  // 403が、リクエストそのものの誤りによるものではないことを確かめる。
  assert.equal(await request({ origin: "http://localhost:8080" }), 200);
  assert.deepEqual(await players(rcon), [BOT_A]);
});

test("条件13: 127.0.0.1以外の、このマシンのIPv4アドレスからは接続できない", options, async (t) => {
  const address = Object.values(os.networkInterfaces())
    .flatMap((entries) => entries ?? [])
    .find((entry) => entry.family === "IPv4" && !entry.internal)?.address;
  if (address === undefined) return t.skip("127.0.0.1以外のIPv4アドレスがない");
  const mcp = await startServer(t, server, rcon);
  const connected = await new Promise<boolean>((resolve) => {
    const socket = net.connect({ port: mcp.port, host: address, timeout: 3_000 });
    const finish = (result: boolean) => {
      socket.destroy();
      resolve(result);
    };
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
    socket.once("timeout", () => finish(false));
  });
  assert.equal(connected, false);
});
