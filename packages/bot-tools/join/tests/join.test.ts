// GOAL.mdの合格条件を確かめる。先に pnpm server start を実行しておく。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import net from "node:net";
import path from "node:path";
import { after, before, type TestContext, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { connectTestRcon, loadTestServer, type TestServer } from "@dwarfs-bot/test-server/connection";
import { openServerLog } from "@dwarfs-bot/test-server/log";
import type { Rcon } from "@dwarfs-bot/test-server/rcon";
import type { Bot } from "mineflayer";
import { join } from "../src/join.ts";

const LOCALHOST = "127.0.0.1";
const WAIT_MS = 5_000;
let server: TestServer;
let rcon: Rcon;

before(async () => {
  server = loadTestServer();
  rcon = await connectTestRcon(server);
});
after(() => {
  rcon?.close();
});

/** テスト用サーバーに参加する。テストが終わったら退出させる。 */
async function joinServer(t: TestContext, username: string): Promise<Bot> {
  const bot = await join({ host: server.host, port: server.gamePort, username });
  let connected = true;
  bot.once("end", () => {
    connected = false;
  });
  t.after(async () => {
    // 切断されたあとにquitを呼ぶと、mineflayerのタイマーが残り、テストのプロセスが30秒終わらない。
    if (!connected) return;
    const ended = new Promise<void>((resolve) => bot.once("end", () => resolve()));
    bot.quit();
    await ended;
  });
  return bot;
}

async function players(): Promise<string[]> {
  const reply = await rcon.send("list");
  return (reply.split("online:")[1] ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name !== "");
}

/** RCONは失敗しても文章を返すだけなので、期待した返答かどうかを確かめる。 */
async function run(command: string, expected: RegExp): Promise<void> {
  assert.match(await rcon.send(command), expected, `RCONのコマンドが失敗した: ${command}`);
}

async function waitFor(what: string, done: () => boolean | Promise<boolean>, timeoutMs = WAIT_MS): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error(`時間内に確かめられなかった: ${what}`);
    await sleep(50);
  }
}

/** joinが失敗することと、エラーの文が日本語で、接続先を含まないことを確かめ、文とかかった時間を返す。 */
async function joinError(options: Parameters<typeof join>[0]): Promise<{ message: string; elapsedMs: number }> {
  const start = performance.now();
  const err = await join(options).then(
    (bot) => {
      bot.quit();
      throw new assert.AssertionError({ message: "エラーにならずに参加した" });
    },
    (reason: unknown) => reason,
  );
  const elapsedMs = performance.now() - start;
  assert.ok(err instanceof Error);
  assert.match(err.message, /[ぁ-ん]/);
  assert.ok(!err.message.includes(options.host), `接続先のアドレスが含まれている: ${err.message}`);
  assert.ok(!err.message.includes(String(options.port)), `接続先のポートが含まれている: ${err.message}`);
  return { message: err.message, elapsedMs };
}

/** Minecraftサーバーの代わりに接続を受け付けるTCPサーバーを動かし、ポートを返す。 */
async function listen(t: TestContext, onConnection: (socket: net.Socket) => void): Promise<number> {
  const sockets = new Set<net.Socket>();
  // 相手が閉じても自分からは閉じないように、allowHalfOpenにする。
  const tcp = net.createServer({ allowHalfOpen: true }, (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    onConnection(socket);
  });
  await new Promise<void>((resolve) => tcp.listen(0, LOCALHOST, resolve));
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    tcp.close();
  });
  return (tcp.address() as net.AddressInfo).port;
}

test("参加すると、Botが返った時点でlistに現れている", async (t) => {
  await joinServer(t, "JoinList");
  assert.deepEqual(await players(), ["JoinList"]);
});

test("banされた名前は理由を示すエラーになり、pardonするとすぐに参加できる", async (t) => {
  const username = "JoinBan";
  // 参加したことのない名前は、banしても参加を拒否できないことがある。
  await joinServer(t, username);
  t.after(() => rcon.send(`pardon ${username}`));
  await run(`ban ${username} 荒らしたため`, /Banned JoinBan/);
  await waitFor("banした名前がlistから消える", async () => !(await players()).includes(username));

  const { message, elapsedMs } = await joinError({ host: server.host, port: server.gamePort, username });
  assert.match(message, /ban/i);
  assert.match(message, /荒らしたため/);
  assert.ok(elapsedMs < 30_000, `${elapsedMs}ミリ秒かかった`);
  assert.deepEqual(await players(), []);

  await run(`pardon ${username}`, /Unbanned/);
  await joinServer(t, username);
  assert.deepEqual(await players(), [username]);
});

test("ホワイトリストにない名前は、それを示すエラーになる", async (t) => {
  t.after(() => rcon.send("whitelist off"));
  await run("whitelist on", /now turned on/);

  const { message } = await joinError({ host: server.host, port: server.gamePort, username: "JoinWhite" });
  assert.match(message, /ホワイトリスト/);
  assert.deepEqual(await players(), []);
});

test("応答しない接続先は制限時間で打ち切り、接続を残さず、同じ名前ですぐに参加できる", async (t) => {
  let accepted = 0;
  let open = 0;
  const port = await listen(t, (socket) => {
    accepted++;
    open++;
    socket.resume();
    // 送信側だけが閉じられたのか、接続全体が閉じられたのかは、書き込まないと区別できない。
    // 接続全体が閉じられていれば、書き込みが失敗してcloseになる。
    let timer: NodeJS.Timeout | undefined;
    socket.on("end", () => {
      timer = setInterval(() => socket.write("\x80"), 100);
    });
    socket.on("close", () => {
      clearInterval(timer);
      open--;
    });
  });
  const username = "JoinSilent";

  const { message, elapsedMs } = await joinError({ host: LOCALHOST, port, username, timeoutMs: 1_000 });
  assert.match(message, /1秒/);
  assert.match(message, /join/);
  assert.ok(elapsedMs >= 990 && elapsedMs <= 3_000, `${elapsedMs}ミリ秒かかった`);
  assert.ok(accepted > 0, "接続していない");
  await waitFor("相手から見た接続が0になる", () => open === 0, 1_000);

  await joinServer(t, username);
  assert.deepEqual(await players(), [username]);
});

test("理由を示さず切断する接続先は、時間切れを待たずにエラーになる", async (t) => {
  const port = await listen(t, (socket) => {
    socket.resume();
    socket.end();
  });
  const { message, elapsedMs } = await joinError({ host: LOCALHOST, port, username: "JoinClosed" });
  assert.match(message, /理由.*示され/);
  assert.ok(elapsedMs < WAIT_MS, `${elapsedMs}ミリ秒かかった`);
});

test("誰も待ち受けていないポートは、時間切れを待たずにエラーになる", async () => {
  const unused = net.createServer();
  await new Promise<void>((resolve) => unused.listen(0, LOCALHOST, resolve));
  const { port } = unused.address() as net.AddressInfo;
  await new Promise<void>((resolve) => unused.close(() => resolve()));

  const { message, elapsedMs } = await joinError({ host: LOCALHOST, port, username: "JoinRefused" });
  assert.match(message, /ECONNREFUSED/);
  assert.ok(elapsedMs < WAIT_MS, `${elapsedMs}ミリ秒かかった`);
});

test("空の名前は、接続せずにエラーになる", async (t) => {
  let accepted = 0;
  const port = await listen(t, () => accepted++);
  const { message } = await joinError({ host: LOCALHOST, port, username: "", timeoutMs: 1_000 });
  assert.match(message, /名前.*空/);
  await sleep(200);
  assert.equal(accepted, 0);
});

test("参加後に通信エラーが起きても、プロセスは動き続け、標準エラー出力に1行書く", async (t) => {
  const username = "JoinReset";
  let toBot: net.Socket | undefined;
  const port = await listen(t, (socket) => {
    toBot = socket;
    const toServer = net.connect(server.gamePort, server.host);
    toServer.on("error", () => {});
    socket.on("close", () => toServer.destroy());
    toServer.on("close", () => socket.destroy());
    socket.pipe(toServer).pipe(socket);
  });

  const script = path.join(import.meta.dirname, "join-process.ts");
  const child = spawn(process.execPath, [script, LOCALHOST, String(port), username]);
  t.after(() => child.kill("SIGKILL"));
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (text: string) => (stdout += text));
  child.stderr.setEncoding("utf8").on("data", (text: string) => (stderr += text));
  const waitForOutput = (text: string) =>
    waitFor(`子プロセスが「${text}」と書く`, () => {
      assert.equal(child.exitCode, null, `プロセスが終わった: ${stderr}`);
      return stdout.includes(text);
    });

  await waitForOutput("参加");
  assert.deepEqual(await players(), [username]);
  toBot?.resetAndDestroy();
  await waitForOutput("切断");
  await sleep(1_000);

  assert.equal(child.exitCode, null, `プロセスが終わった: ${stderr}`);
  assert.equal(child.signalCode, null);
  const lines = stderr.split("\n").filter((line) => line.includes(username));
  assert.equal(lines.length, 1, `標準エラー出力: ${stderr}`);
  // リセットされた瞬間にボットが書き込んでいると、EPIPEになる。
  assert.match(lines[0] ?? "", /ECONNRESET|EPIPE/);
});

test("死亡しても自動で復活し、同じBotで発言できる", async (t) => {
  const username = "JoinKill";
  const bot = await joinServer(t, username);
  // 参加した直後のkillは、サーバーが成功と返してもボットが死亡しないことがある。
  await sleep(1_000);
  const log = await openServerLog();
  const logged = (text: string) => async () => (await log.lines()).some((line) => line.includes(text));

  await run(`kill ${username}`, /Killed JoinKill/);
  await waitFor("死亡がログに出る", logged(`${username} was killed`));
  await waitFor("体力が20に戻る", async () =>
    /entity data: 20\.0f/.test(await rcon.send(`data get entity ${username} Health`)),
  );

  const message = `復活した ${crypto.randomUUID()}`;
  bot.chat(message);
  await waitFor("発言がログに出る", logged(`<${username}> ${message}`));
});
