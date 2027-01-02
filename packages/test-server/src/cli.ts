// テスト用サーバーの起動と停止。worktreeごとに1つずつ動かせる。
// 使い方: pnpm server start | stop | status
import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { connectTestRcon, envFile } from "./connection.ts";
import { COLIMA_PROFILE, container, dockerArgs, hasColima } from "./docker.ts";
import type { Rcon } from "./rcon.ts";
import { setUpWorld } from "./reset.ts";

const IMAGE = "itzg/minecraft-server:2026.12.1-java25";
const MINECRAFT_VERSION = "26.1";
const FIRST_PORT = 25600;
const PORT_PAIRS = 50;
const START_TIMEOUT_MS = 90_000;

const docker = (args: string[], env: Record<string, string> = {}) =>
  execFileSync("docker", dockerArgs(args), {
    encoding: "utf8",
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

const colimaRunning = () => spawnSync("colima", ["status", "--profile", COLIMA_PROFILE]).status === 0;
/** Colimaを使う環境では、Colimaが起動していればDockerを呼べる。Colimaがない環境では常に呼べる。 */
const dockerReady = () => !hasColima || colimaRunning();
const containerRunning = () => docker(["ps", "--quiet", "--filter", `name=^${container}$`]) !== "";

function isFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
  });
}

async function freePorts(): Promise<[number, number]> {
  // 複数のworktreeで同時に起動しても同じポートを選びにくいように、worktreeごとに違う番号から探す。
  const start = Number.parseInt(container.slice(-8), 16);
  for (let i = 0; i < PORT_PAIRS; i++) {
    const port = FIRST_PORT + ((start + i) % PORT_PAIRS) * 2;
    if ((await isFree(port)) && (await isFree(port + 1))) return [port, port + 1];
  }
  throw new Error("空いているポートがない");
}

async function waitForRcon(): Promise<Rcon> {
  const deadline = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (!containerRunning()) throw new Error("サーバーが起動中に終了した");
    try {
      return await connectTestRcon();
    } catch {
      await sleep(500);
    }
  }
  throw new Error("サーバーが時間内に起動しなかった");
}

async function start(): Promise<void> {
  if (hasColima && !colimaRunning()) {
    console.log("Colimaを起動する");
    execFileSync(
      "colima",
      [
        "start",
        "--profile",
        COLIMA_PROFILE,
        "--cpus",
        "4",
        "--memory",
        "4",
        "--disk",
        "20",
        "--mount",
        "none",
        "--activate=false",
      ],
      { stdio: ["ignore", "ignore", "inherit"] },
    );
  }
  if (containerRunning()) {
    if (fs.existsSync(envFile)) return status();
    throw new Error(".env.testがないのにサーバーが動いている。pnpm server stop で止めてから起動する");
  }

  const [gamePort, rconPort] = await freePorts();
  const password = crypto.randomBytes(16).toString("hex");
  const settings: Record<string, string> = {
    EULA: "TRUE",
    VERSION: MINECRAFT_VERSION,
    MEMORY: "1G",
    ONLINE_MODE: "false",
    MODE: "survival",
    DIFFICULTY: "normal",
    LEVEL_TYPE: "FLAT",
    GENERATE_STRUCTURES: "false",
    SPAWN_MONSTERS: "false",
    SPAWN_PROTECTION: "0",
    PAUSE_WHEN_EMPTY_SECONDS: "0",
    VIEW_DISTANCE: "8",
    SIMULATION_DISTANCE: "8",
  };
  docker(
    [
      "run",
      "--detach",
      "--rm",
      "--name",
      container,
      "--publish",
      `127.0.0.1:${gamePort}:25565`,
      "--publish",
      `127.0.0.1:${rconPort}:25575`,
      ...Object.entries(settings).flatMap(([key, value]) => ["--env", `${key}=${value}`]),
      "--env",
      "RCON_PASSWORD",
      IMAGE,
    ],
    { RCON_PASSWORD: password },
  );
  try {
    fs.writeFileSync(
      envFile,
      `TEST_GAME_PORT=${gamePort}\nTEST_RCON_PORT=${rconPort}\nTEST_RCON_PASSWORD=${password}\n`,
      { mode: 0o600 },
    );
    const rcon = await waitForRcon();
    await setUpWorld(rcon);
    rcon.close();
  } catch (err) {
    if (containerRunning()) console.error(docker(["logs", "--tail", "20", container]));
    stop();
    throw err;
  }
  status();
}

/** コンテナは--rmで起動しているので、止めるとワールドも消える。 */
function stop(): void {
  if (dockerReady() && containerRunning()) docker(["rm", "--force", "--volumes", container]);
  fs.rmSync(envFile, { force: true });
  console.log(`停止した: ${container}`);
}

function status(): void {
  if (dockerReady() && containerRunning()) {
    console.log(`動いている: ${container} ${docker(["port", container, "25565"])}`);
  } else {
    console.log("動いていない");
  }
}

const commands: Record<string, () => void | Promise<void>> = { start, stop, status };
const command = commands[process.argv[2] ?? ""];
if (!command) {
  console.error("使い方: pnpm server start | stop | status");
  process.exit(2);
}
await command();
