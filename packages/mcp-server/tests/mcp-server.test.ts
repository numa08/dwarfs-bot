// GOAL.mdの「合格条件」を確かめる。先に pnpm server start を実行しておく。
// テスト名の「条件N」は、合格条件の番号を表す。
import assert from "node:assert/strict";
import net from "node:net";
import os from "node:os";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { connectTestRcon, loadTestServer, type TestServer } from "@dwarfs-bot/test-server/connection";
import { openServerLog, type ServerLog } from "@dwarfs-bot/test-server/log";
import type { Rcon } from "@dwarfs-bot/test-server/rcon";
import { resetPlayer } from "@dwarfs-bot/test-server/reset";
import {
  assertDeathPlace,
  BOT_A,
  BOT_B,
  callApi,
  callError,
  callOk,
  connect,
  errorOf,
  fetchWithHeaders,
  freePort,
  join,
  joinPlayer,
  leave,
  openEvents,
  PLAYER,
  players,
  requestJoin,
  requestLeave,
  spawnServer,
  startServer,
  waitFor,
  waitUntilGone,
} from "./harness.ts";

const INSTRUCTIONS =
  "このサーバーのツールは、Minecraftのワールドに参加しているボットを操作します。ツールを呼ぶときは、指示された`lease_id`を必ず渡してください。";
/** 「参加できませんでした」のような、参加に失敗したエラーと区別する。 */
const ALREADY_JOINED = /すでに参加|参加の処理中/;
const JOIN_LIMIT_MS = 30_000;
/** 残るはずのボットが、遅れて切断されないかを見る時間。 */
const SETTLE_MS = 1_500;
/** 参加した直後のkillでは、ボットが死亡しないことがある。 */
const AFTER_JOIN_MS = 1_000;
const options = { timeout: 60_000 };

/** 各ツールを呼ぶときの、`lease_id`を除いた正しい引数。ツールを足したら、ここにも足す。 */
const VALID_ARGS: Record<string, Record<string, unknown>> = {
  get_state: {},
  get_inventory: {},
  say: { text: "こんにちは" },
  walk: { direction: "north", seconds: 1 },
  look_around: {},
  dig: { x: 0, y: -60, z: 2 },
  place: { x: 0, y: -60, z: 2 },
  find_blocks: { name: "oak_log" },
  find_entities: { name: "cow" },
  find_path: { x: 0, y: -60, z: 2 },
  hold_item: { index: 36 },
  consume: {},
  follow_path: { legs: [], steps: [] },
  use_door: { x: 0, y: -60, z: 2 },
  craft: { item: "stick", count: 1, ingredients: ["oak_planks"] },
};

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

/** ここまでにログに出た発言を、発言したボットの名前とともに返す。 */
const spoken = async (log: ServerLog) =>
  (await log.lines()).flatMap((line) => {
    const [, name, text] = /<(\w+)> (.*)$/.exec(line) ?? [];
    return name === undefined ? [] : [{ name, text }];
  });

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
    const names = tools.map((tool) => tool.name);
    assert.deepEqual(names.sort(), Object.keys(VALID_ARGS).sort());
    for (const tool of tools) {
      assert.ok(tool.inputSchema.required?.includes("lease_id"), `${tool.name}のlease_idが必須ではない`);
    }
    const definitions = JSON.stringify(tools);
    for (const bot of [BOT_A, BOT_B]) assert.ok(!definitions.includes(bot), "ツールの定義にBOT_IDSの名前がある");
  },
);

test("条件2: 参加させると、30秒以内にbot_idと同じ名前でlistに現れる", options, async (t) => {
  const mcp = await startServer(t, server, rcon);
  const start = Date.now();
  await join(mcp.url, BOT_A);
  assert.deepEqual(await players(rcon), [BOT_A]);
  assert.ok(Date.now() - start < JOIN_LIMIT_MS);
});

test("条件3: 退出させると10秒以内にいなくなり、もう一度参加させると、違うlease_idでまた現れる", options, async (t) => {
  const mcp = await startServer(t, server, rcon);
  const first = await join(mcp.url, BOT_A);
  const start = Date.now();
  await leave(mcp.url, first, BOT_A);
  await waitUntilGone(rcon, BOT_A, start);

  const second = await join(mcp.url, BOT_A);
  assert.notEqual(second, first);
  await assertStays(BOT_A);
});

test("条件4: 参加中のbot_idでの参加はエラーになり、最初のボットは残って退出させられる", options, async (t) => {
  const mcp = await startServer(t, server, rcon);
  const log = await openServerLog();
  const lease = await join(mcp.url, BOT_A);
  assert.match(errorOf(await requestJoin(mcp.url, BOT_A)), ALREADY_JOINED);
  await assertStays(BOT_A);
  assert.equal(await count(log, `${BOT_A} left the game`), 0, "最初のボットが切断された");
  const start = Date.now();
  await leave(mcp.url, lease, BOT_A);
  await waitUntilGone(rcon, BOT_A, start);
});

test("条件4: 同じbot_idでの参加の要求を2つ同時に送ると、片方だけが成功し、参加は1回だけになる", options, async (t) => {
  const mcp = await startServer(t, server, rcon);
  const log = await openServerLog();
  const results = await Promise.all([requestJoin(mcp.url, BOT_A), requestJoin(mcp.url, BOT_A)]);
  const [failed, ...others] = results.filter(({ status }) => status !== 200);
  assert.ok(failed && others.length === 0, `片方だけの成功にならなかった: ${JSON.stringify(results)}`);
  assert.match(errorOf(failed), ALREADY_JOINED);
  await assertStays(BOT_A);
  assert.equal(await count(log, `${BOT_A} joined the game`), 1);
});

test("条件5: 違うbot_idの2体が同時に参加でき、片方を操作しても、もう片方は発言も退出もしない", options, async (t) => {
  const mcp = await startServer(t, server, rcon);
  const client = await connect(t, mcp.url);
  const leaseA = await join(mcp.url, BOT_A);
  await join(mcp.url, BOT_B);
  assert.deepEqual(await players(rcon), [BOT_A, BOT_B]);
  const log = await openServerLog();
  await callOk(client, "say", { lease_id: leaseA, text: "Aの発言" });
  await assertStays(BOT_A, BOT_B);
  assert.deepEqual(await spoken(log), [{ name: BOT_A, text: "Aの発言" }]);

  const start = Date.now();
  await leave(mcp.url, leaseA, BOT_A);
  await waitUntilGone(rcon, BOT_A, start);
  await assertStays(BOT_B);
});

test("条件6: 使えないbot_id、bot_idの未指定、JSONでない本文では、エラーになって参加しない", options, async (t) => {
  const mcp = await startServer(t, server, rcon);
  const log = await openServerLog();
  for (const bot of ["McpTestX", BOT_A.toLowerCase()]) {
    assert.match(errorOf(await requestJoin(mcp.url, bot)), /BOT_IDS/, bot);
  }
  for (const body of ["{}", '{"bot_id":5}', "null", "", "bot_id"]) errorOf(await callApi(mcp.url, "/join", body));
  await sleep(SETTLE_MS);
  const joined = (await log.lines()).filter((line) => line.endsWith("joined the game"));
  assert.deepEqual(joined, []);

  // 上のエラーが、参加そのものの失敗によるものではないことを確かめる。
  await join(mcp.url, BOT_A);
});

test(
  "条件7: 不正なlease_idでは、どのツールと/leaveも、lease_idが正しくないと分かるエラーになり、ボットは操作されない",
  options,
  async (t) => {
    const mcp = await startServer(t, server, rcon);
    const client = await connect(t, mcp.url);
    const released = await join(mcp.url, BOT_A);
    await leave(mcp.url, released, BOT_A);
    await waitUntilGone(rcon, BOT_A);
    await join(mcp.url, BOT_A);
    const log = await openServerLog();

    const cases: [name: string, args: Record<string, unknown>][] = [
      ["未指定", {}],
      ["文字列でない値", { lease_id: 5 }],
      ["UUIDでない文字列", { lease_id: "abc" }],
      ["発行していないUUID", { lease_id: crypto.randomUUID() }],
      ["退出済みのボットのlease_id", { lease_id: released }],
    ];
    const { tools } = await client.listTools();
    for (const { name: tool } of tools) {
      const validArgs = VALID_ARGS[tool];
      assert.ok(validArgs, `VALID_ARGSに${tool}の引数がない`);
      for (const [name, args] of cases) {
        const text = await callError(client, tool, { ...validArgs, ...args });
        assert.match(text, /lease_id/, `${tool}: ${name}`);
      }
    }
    for (const [name, args] of cases) {
      assert.match(errorOf(await callApi(mcp.url, "/leave", JSON.stringify(args))), /lease_id/, `/leave: ${name}`);
    }
    await assertStays(BOT_A);
    assert.deepEqual(await spoken(log), []);
    assert.equal(await count(log, `${BOT_A} left the game`), 0, "ボットが退出した");
  },
);

test("条件8: kickされたあと、すぐに参加でき、前のlease_idでは退出させられない", options, async (t) => {
  const mcp = await startServer(t, server, rcon);
  const old = await join(mcp.url, BOT_A);
  assert.match(await rcon.send(`kick ${BOT_A}`), /Kicked/);
  await waitUntilGone(rcon, BOT_A);
  // listから消えたあと、MCPサーバーが切断に気づくまでの、わずかな遅れだけを許す。
  await sleep(500);
  await join(mcp.url, BOT_A);
  assert.match(errorOf(await requestLeave(mcp.url, old)), /lease_id/);
  await assertStays(BOT_A);
});

test("条件9: banされていると30秒以内にエラーになり、pardonすると参加できる", options, async (t) => {
  const mcp = await startServer(t, server, rcon);
  // 参加したことのない名前は、banしても拒否できないことがある。
  await leave(mcp.url, await join(mcp.url, BOT_A), BOT_A);
  await waitUntilGone(rcon, BOT_A);
  t.after(() => rcon.send(`pardon ${BOT_A}`));
  assert.match(await rcon.send(`ban ${BOT_A}`), /Banned/);

  const start = Date.now();
  assert.match(errorOf(await requestJoin(mcp.url, BOT_A)), /ban/);
  assert.ok(Date.now() - start < JOIN_LIMIT_MS);
  assert.deepEqual(await players(rcon), []);

  assert.match(await rcon.send(`pardon ${BOT_A}`), /Unbanned/);
  await join(mcp.url, BOT_A);
  assert.deepEqual(await players(rcon), [BOT_A]);
});

test("条件10: 期限が切れたボットだけが10秒以内にいなくなり、参加し直せる", options, async (t) => {
  const leaseMs = 12_000;
  const mcp = await startServer(t, server, rcon, { LEASE_SECONDS: String(leaseMs / 1_000) });
  const leaseA = await join(mcp.url, BOT_A);
  const expiresAt = Date.now() + leaseMs;
  // Aの退出が期限から10秒近く遅れても、Bの期限が先に来ないように、10秒空ける。
  await sleep(10_000);
  await join(mcp.url, BOT_B);
  assert.deepEqual(await players(rcon), [BOT_A, BOT_B], "期限より前にいなくなった");

  await sleep(Math.max(0, expiresAt - Date.now()));
  await waitUntilGone(rcon, BOT_A, expiresAt);
  assert.deepEqual(await players(rcon), [BOT_B]);
  // listから消えたあと、MCPサーバーが退出の完了に気づくまでの遅れを許す。
  await sleep(500);
  assert.match(errorOf(await requestLeave(mcp.url, leaseA)), /lease_id/);
  await join(mcp.url, BOT_A);
  assert.deepEqual(await players(rcon), [BOT_A, BOT_B]);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  test(
    `条件11: 参加中にMCPサーバーを${signal}で止めると、プロセスが終わり、10秒以内に2体ともいなくなる`,
    options,
    async (t) => {
      const mcp = await startServer(t, server, rcon);
      await join(mcp.url, BOT_A);
      await join(mcp.url, BOT_B);
      assert.deepEqual(await players(rcon), [BOT_A, BOT_B]);
      const start = Date.now();
      mcp.signal(signal);
      await mcp.exited;
      await waitUntilGone(rcon, BOT_A, start);
      await waitUntilGone(rcon, BOT_B, start);
    },
  );
}

const invalidEnvs: [name: string, value: string, message: RegExp][] = [
  ["MC_HOST", "", /MC_HOST/],
  ["MC_PORT", "", /MC_PORT/],
  ["BOT_IDS", "", /BOT_IDS/],
  ...["5m", "0", "-1", "1.5", "2147484"].map((value): [string, string, RegExp] => [
    "LEASE_SECONDS",
    value,
    /LEASE_SECONDSが1以上2147483以下の整数/,
  ]),
];
for (const [name, value, message] of invalidEnvs) {
  test(`条件12: ${name}が「${value}」なら、理由を示して、0以外の終了コードで終わる`, options, async (t) => {
    const child = spawnServer(server, await freePort(), { [name]: value });
    t.after(() => child.kill("SIGKILL"));
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (text: string) => {
      stderr += text;
    });
    const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
    await waitFor("設定が誤っているMCPサーバーが終わる", () => child.exitCode !== null, 5_000);
    await closed;
    assert.notEqual(child.exitCode, 0);
    assert.match(stderr, message);
  });
}

test("条件13: 許可していないOriginやHostでは、参加もツールも403になり、ボットが現れない", options, async (t) => {
  const mcp = await startServer(t, server, rcon);
  const requestTool = async (headers: Record<string, string>) => {
    let status = 0;
    const client = await connect(
      t,
      mcp.url,
      fetchWithHeaders(headers, (value) => {
        status = value;
      }),
    );
    await client.callTool({ name: "get_state", arguments: { lease_id: crypto.randomUUID() } }).catch(() => {});
    return status;
  };
  const body = JSON.stringify({ bot_id: BOT_A });
  const requestJoinWith = async (headers: Record<string, string>) =>
    (await callApi(mcp.url, "/join", body, { headers })).status;
  const rejected: Record<string, string>[] = [{ origin: "https://example.com" }, { host: "example.com" }];
  for (const headers of rejected) {
    assert.equal(await requestTool(headers), 403, `ツール: ${JSON.stringify(headers)}`);
    assert.equal(await requestJoinWith(headers), 403, `参加: ${JSON.stringify(headers)}`);
    await assertStays();
  }
  // 403が、リクエストそのものの誤りによるものではないことを確かめる。
  const allowed = { origin: "http://localhost:8080" };
  assert.equal(await requestTool(allowed), 200);
  assert.equal(await requestJoinWith(allowed), 200);
  assert.deepEqual(await players(rcon), [BOT_A]);
});

test("参加と退出のAPIは、POST以外には405を、ほかのパスには404を返す", options, async (t) => {
  const mcp = await startServer(t, server, rcon);
  assert.equal((await callApi(mcp.url, "/join", "", { method: "GET" })).status, 405);
  assert.equal((await callApi(mcp.url, "/nosuch", "{}")).status, 404);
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

test("条件14: 操作を続けたボットは最初の期限を過ぎても残り、操作をやめると期限のあと10秒以内にいなくなる", {
  timeout: 90_000,
}, async (t) => {
  const leaseMs = 8_000;
  const intervalMs = 5_000;
  const mcp = await startServer(t, server, rcon, { LEASE_SECONDS: String(leaseMs / 1_000) });
  const client = await connect(t, mcp.url);
  const lease = await join(mcp.url, BOT_A);
  let lastCall = Date.now();
  await join(mcp.url, BOT_B);
  const otherExpiresAt = Date.now() + leaseMs;
  const otherGone = sleep(leaseMs).then(() => waitUntilGone(rcon, BOT_B, otherExpiresAt));
  // 途中で先に失敗したときに、処理されないエラーにならないようにする。
  otherGone.catch(() => {});

  const operations: [name: string, call: () => Promise<unknown>][] = [
    ["get_state", () => callOk(client, "get_state", { lease_id: lease })],
    ["say", () => callOk(client, "say", { lease_id: lease, text: "期限を延ばす" })],
    ["エラーになるsay", () => callError(client, "say", { lease_id: lease, text: "" })],
  ];
  for (const [name, call] of operations) {
    // 同じ操作を2回続ける。1回目で延びなければ、2回目より前に退出する。
    for (let i = 0; i < 2; i++) {
      await sleep(Math.max(0, lastCall + intervalMs - Date.now()));
      assert.ok((await players(rcon)).includes(BOT_A), `${name}の${i + 1}回目より前に退出した`);
      lastCall = Date.now();
      await call();
    }
  }
  await otherGone;

  const expiresAt = lastCall + leaseMs;
  await sleep(Math.max(0, expiresAt - 1_000 - Date.now()));
  assert.deepEqual(await players(rcon), [BOT_A], "最後の操作からの期限より前に退出した");
  await sleep(expiresAt - Date.now());
  await waitUntilGone(rcon, BOT_A, expiresAt);
});

test("条件15: get_stateの値が、RCONで変えた位置と持ち物に一致する", options, async (t) => {
  const mcp = await startServer(t, server, rcon);
  const client = await connect(t, mcp.url);
  const lease = await join(mcp.url, BOT_A);
  // resetPlayerは、位置、体力、空腹度、持ち物がこのとおりになったことを、RCONで確かめる。
  const position = { x: 10.25, y: -60, z: -3.5 };
  await resetPlayer(rcon, BOT_A, position);
  assert.match(await rcon.send(`give ${BOT_A} minecraft:stone 100`), /^Gave/);
  assert.match(await rcon.send(`clear ${BOT_A} minecraft:stone 0`), /^Found 100 /);
  // 変えた値がボットに届くまでの、わずかな遅れを許す。
  await sleep(500);
  assert.deepEqual(await callOk(client, "get_state", { lease_id: lease }), {
    dead: false,
    position,
    health: 20,
    food: 20,
    items: [{ name: "stone", count: 100 }],
    armor: { head: null, chest: null, legs: null, feet: null },
    offHand: null,
  });
});

test("条件15: sayの発言が、ボットの名前とともにログに出る", options, async (t) => {
  const mcp = await startServer(t, server, rcon);
  const client = await connect(t, mcp.url);
  const lease = await join(mcp.url, BOT_A);
  const log = await openServerLog();
  assert.deepEqual(await callOk(client, "say", { lease_id: lease, text: "こんにちは\n2行目" }), { bot_id: BOT_A });
  await sleep(SETTLE_MS);
  assert.deepEqual(await spoken(log), [
    { name: BOT_A, text: "こんにちは" },
    { name: BOT_A, text: "2行目" },
  ]);
});

test("条件15: sayに送れない文章を渡すと、理由の分かるエラーになり、発言しない", options, async (t) => {
  const mcp = await startServer(t, server, rcon);
  const client = await connect(t, mcp.url);
  const lease = await join(mcp.url, BOT_A);
  const log = await openServerLog();
  assert.match(await callError(client, "say", { lease_id: lease, text: "" }), /空/);
  assert.match(await callError(client, "say", { lease_id: lease, text: "/time set 14000" }), /コマンド/);
  await assertStays(BOT_A);
  assert.deepEqual(await spoken(log), []);
});

test("条件16: 死亡しても復活し、同じlease_idで操作を続けられる", options, async (t) => {
  const mcp = await startServer(t, server, rcon);
  const client = await connect(t, mcp.url);
  const lease = await join(mcp.url, BOT_A);
  await sleep(AFTER_JOIN_MS);
  const log = await openServerLog();
  assert.match(await rcon.send(`kill ${BOT_A}`), /^Killed/);
  await waitFor("死亡がログに出る", async () => (await count(log, `${BOT_A} was killed`)) === 1, 5_000);
  await waitFor(
    "ボットが復活する",
    async () => /: 20\.0f$/.test(await rcon.send(`data get entity ${BOT_A} Health`)),
    5_000,
  );

  // 復活した体力がボットに届くまでの、わずかな遅れを許す。
  await sleep(500);
  const state = (await callOk(client, "get_state", { lease_id: lease })) as { dead: boolean; health: number };
  assert.deepEqual({ dead: state.dead, health: state.health }, { dead: false, health: 20 });
  await callOk(client, "say", { lease_id: lease, text: "復活した" });
  await assertStays(BOT_A);
  assert.deepEqual(await spoken(log), [{ name: BOT_A, text: "復活した" }]);
});

const DEATH = /was blown up|blew up|killed|died|slain/;

test(
  "条件17: ほかのプレイヤーの発言が、ログと同じ名前と内容で届き、死亡に似せた発言もchatになる",
  options,
  async (t) => {
    const mcp = await startServer(t, server, rcon);
    const stream = await openEvents(t, mcp.url, await join(mcp.url, BOT_A));
    const player = await joinPlayer(t, server);
    const log = await openServerLog();
    player.chat("こんにちは");
    await sleep(300);
    player.chat(`${BOT_A} was killed`);
    await sleep(SETTLE_MS);
    const said = await spoken(log);
    assert.equal(said.length, 2, "発言がログに出ていない");
    assert.deepEqual(
      stream.events,
      said.map(({ name, text }) => ({ type: "chat", data: { player: name, text } })),
    );

    await rcon.send("team add mcpTest");
    t.after(() => rcon.send("team remove mcpTest"));
    await rcon.send('team modify mcpTest prefix "[VIP] "');
    await rcon.send(`team join mcpTest ${PLAYER}`);
    player.chat("飾り付き");
    await sleep(SETTLE_MS);
    assert.deepEqual(stream.events.at(-1), { type: "chat", data: { player: PLAYER, text: "飾り付き" } });
  },
);

test("条件17: 自分の発言、/tell、/me、ほかのプレイヤーの死亡と進捗は届かない", options, async (t) => {
  const mcp = await startServer(t, server, rcon);
  const client = await connect(t, mcp.url);
  const lease = await join(mcp.url, BOT_A);
  const player = await joinPlayer(t, server);
  await rcon.send(`advancement revoke ${PLAYER} everything`);
  const stream = await openEvents(t, mcp.url, lease);
  const log = await openServerLog();
  await callOk(client, "say", { lease_id: lease, text: "自分の発言" });
  player.chat(`/tell ${BOT_A} ないしょ`);
  await sleep(300);
  player.chat("/me 手を振る");
  assert.match(await rcon.send(`advancement grant ${PLAYER} only minecraft:story/mine_stone`), /^Granted/);
  assert.match(await rcon.send(`kill ${PLAYER}`), /^Killed/);
  await waitFor("死亡がログに出る", async () => (await count(log, `${PLAYER} was killed`)) === 1, 5_000);
  // 届かなかったのが、接続の問題ではないことを確かめる。
  await sleep(SETTLE_MS);
  player.chat("最後の発言");
  await stream.waitFor("chat");
  await sleep(SETTLE_MS);
  assert.deepEqual(stream.events, [{ type: "chat", data: { player: PLAYER, text: "最後の発言" } }]);
});

test("条件17: 死亡と復活が1回ずつ順に届き、死因はログと、場所はサーバーの記録と一致する", options, async (t) => {
  const mcp = await startServer(t, server, rcon);
  const stream = await openEvents(t, mcp.url, await join(mcp.url, BOT_A));
  await sleep(AFTER_JOIN_MS);
  await resetPlayer(rcon, BOT_A, { x: 10.25, y: -60, z: -3.5 });
  await sleep(500);
  const log = await openServerLog();
  await rcon.send(`damage ${BOT_A} 100 minecraft:explosion`);
  await stream.waitFor("respawn");
  await sleep(SETTLE_MS);
  assert.deepEqual(
    stream.events.map(({ type }) => type),
    ["death", "respawn"],
  );
  const { message, ...place } = stream.events[0]?.data ?? {};
  assert.match(String(message), DEATH);
  assert.equal(await count(log, `: ${message}`), 1, `死因がログと一致しない: ${message}`);
  await assertDeathPlace(rcon, BOT_A, place);

  t.after(() => rcon.send("gamerule show_death_messages true"));
  await rcon.send("gamerule show_death_messages false");
  await rcon.send(`damage ${BOT_A} 100 minecraft:explosion`);
  await waitFor("2回目の復活が届く", () => stream.events.length === 4, 5_000);
  assert.equal(stream.events[2]?.type, "death");
  assert.equal(stream.events[2]?.data.message, undefined);
  await assertDeathPlace(rcon, BOT_A, stream.events[2]?.data ?? {});
});

test("条件17: 進捗が届き、ネザーとの往復では死亡も復活も届かない", options, async (t) => {
  const mcp = await startServer(t, server, rcon);
  const lease = await join(mcp.url, BOT_A);
  await sleep(AFTER_JOIN_MS);
  await rcon.send(`advancement revoke ${BOT_A} everything`);
  const stream = await openEvents(t, mcp.url, lease);
  const log = await openServerLog();
  assert.match(await rcon.send(`advancement grant ${BOT_A} only minecraft:story/mine_stone`), /^Granted/);
  const { data } = await stream.waitFor("advancement");
  assert.equal(await count(log, `: ${data.message}`), 1, `進捗がログと一致しない: ${data.message}`);

  // ネザーは自然に生成された地形なので、埋まったり落ちたりして死亡しないように、天井の岩盤の上に立たせる。
  await rcon.send(`execute in minecraft:the_nether run tp ${BOT_A} 0.5 128 0.5`);
  await waitFor("ネザーに入った進捗が届く", () => stream.events.length >= 2, 10_000);
  await sleep(2_000);
  await rcon.send(`execute in minecraft:overworld run tp ${BOT_A} 0.5 -60 0.5`);
  await sleep(2_000);
  assert.deepEqual(
    stream.events.map(({ type }) => type),
    ["advancement", "advancement"],
  );
});

test("条件18: 片方のボットの死亡は、もう片方のGET /eventsには届かない", options, async (t) => {
  const mcp = await startServer(t, server, rcon);
  const streamA = await openEvents(t, mcp.url, await join(mcp.url, BOT_A));
  const streamB = await openEvents(t, mcp.url, await join(mcp.url, BOT_B));
  await sleep(AFTER_JOIN_MS);
  assert.match(await rcon.send(`kill ${BOT_A}`), /^Killed/);
  await streamA.waitFor("death");
  await sleep(SETTLE_MS);
  assert.deepEqual(streamB.events, []);
});

for (const reconnect of [false, true]) {
  const how = reconnect ? "GET /eventsを何度もつなぎ直して" : "GET /eventsをつないだままにして";
  test(`条件19（LEASE-7）: ${how}も期限は延びず、いなくなるとleftが届いて応答が終わる`, options, async (t) => {
    const leaseMs = 8_000;
    const mcp = await startServer(t, server, rcon, { LEASE_SECONDS: String(leaseMs / 1_000) });
    const lease = await join(mcp.url, BOT_A);
    const expiresAt = Date.now() + leaseMs;
    let stream = await openEvents(t, mcp.url, lease);
    while (Date.now() < expiresAt - 1_500) {
      await sleep(1_000);
      if (!reconnect) continue;
      stream.cut();
      stream = await openEvents(t, mcp.url, lease);
    }
    assert.ok((await players(rcon)).includes(BOT_A), "期限より前にいなくなった");
    await sleep(expiresAt - Date.now());
    await waitUntilGone(rcon, BOT_A, expiresAt);
    await stream.waitFor("left");
    await waitFor("応答が終わる", () => stream.ended(), 2_000);
  });
}

test("条件19: kickと/leaveでも、leftが届いて応答が終わる", options, async (t) => {
  const mcp = await startServer(t, server, rcon);
  const leaseA = await join(mcp.url, BOT_A);
  const streamA = await openEvents(t, mcp.url, leaseA);
  const streamB = await openEvents(t, mcp.url, await join(mcp.url, BOT_B));
  await leave(mcp.url, leaseA, BOT_A);
  assert.match(await rcon.send(`kick ${BOT_B}`), /Kicked/);
  for (const stream of [streamA, streamB]) {
    await stream.waitFor("left");
    await waitFor("応答が終わる", () => stream.ended(), 2_000);
    assert.deepEqual(stream.events, [{ type: "left", data: {} }]);
  }
});

test("条件20: 接続が切れてもボットは残り、切れている間の発言は、つなぎ直しても届かない", options, async (t) => {
  const mcp = await startServer(t, server, rcon);
  const lease = await join(mcp.url, BOT_A);
  const player = await joinPlayer(t, server);
  (await openEvents(t, mcp.url, lease)).cut();
  await sleep(500);
  player.chat("切れている間の発言");
  await sleep(SETTLE_MS);
  assert.ok((await players(rcon)).includes(BOT_A), "ボットがいなくなった");
  const stream = await openEvents(t, mcp.url, lease);
  player.chat("つなぎ直したあとの発言");
  await stream.waitFor("chat");
  await sleep(SETTLE_MS);
  assert.deepEqual(stream.events, [{ type: "chat", data: { player: PLAYER, text: "つなぎ直したあとの発言" } }]);
});

test(
  "条件21: 不正なlease_id、GET以外、許可していないOriginとHostでは、GET /eventsにつながらない",
  options,
  async (t) => {
    const mcp = await startServer(t, server, rcon);
    const released = await join(mcp.url, BOT_A);
    await leave(mcp.url, released, BOT_A);
    await waitUntilGone(rcon, BOT_A);
    const lease = await join(mcp.url, BOT_A);
    const get = (headers: Record<string, string>, path = "/events") =>
      callApi(mcp.url, path, "", { method: "GET", headers });
    for (const invalid of ["", "abc", crypto.randomUUID(), released]) {
      assert.match(errorOf(await get(invalid === "" ? {} : { "lease-id": invalid })), /lease_id/, invalid);
    }
    assert.match(errorOf(await get({}, `/events?lease_id=${lease}`)), /lease_id/);
    assert.equal((await callApi(mcp.url, "/events", "", { headers: { "lease-id": lease } })).status, 405);
    const rejected: Record<string, string>[] = [{ origin: "https://example.com" }, { host: "example.com" }];
    for (const headers of rejected) {
      assert.equal((await get({ "lease-id": lease, ...headers })).status, 403);
    }
    // 正しければつながることを確かめる。
    await openEvents(t, mcp.url, lease);
  },
);
