// 開発ループとパーツの検査のテストに共通の処理。リポジトリの写しを一時フォルダに作って動かす。
import { type ChildProcess, execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { root } from "../../src/test-server/connection.ts";
import { filesOf, type Plan, STATE_POINTER } from "./plan.ts";

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "dev-loop-test-")));
const running = new Set<ChildProcess>();
const states = new Set<string>();

function kill(pid: number): void {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // すでに終わっている
  }
}

/** まだ動いている、偽物のClaudeと偽物が残した子プロセスのpid。使い回された別のpidは含めない。 */
export const aliveFakes = (state: string): number[] =>
  filesOf(state, "pid-")
    .map((file) => Number(path.basename(file).slice("pid-".length)))
    .filter((pid) => {
      const ps = spawnSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" });
      return ps.stdout.includes("fake-claude.ts");
    });

process.on("exit", () => {
  for (const child of running) if (child.pid) kill(-child.pid);
  for (const state of states) for (const pid of aliveFakes(state)) kill(pid);
  fs.rmSync(tmp, { recursive: true, force: true });
});
// 中断されたときも、上の後片付けをする。
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => process.exit(1));

export function makeTmp(prefix: string): string {
  return fs.mkdtempSync(path.join(tmp, `${prefix}-`));
}

/** 作業中のリポジトリのファイル。まだコミットしていないものも含める。 */
const sources = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
  cwd: root,
  encoding: "utf8",
})
  .split("\0")
  // 本物のパーツの出来に左右されないように、パーツとそのテストは写さない。
  .filter((file) => file && !/^(src|tests)\/parts\//.test(file) && fs.existsSync(path.join(root, file)));

export function writeFiles(dir: string, files: Record<string, string>): void {
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  }
}

/** リポジトリの写しを作る。gitの管理下には置かない。 */
export function copyRepository(only: (file: string) => boolean = () => true): string {
  const copy = makeTmp("copy");
  for (const file of sources.filter(only)) {
    fs.mkdirSync(path.dirname(path.join(copy, file)), { recursive: true });
    fs.copyFileSync(path.join(root, file), path.join(copy, file));
  }
  fs.symlinkSync(path.join(root, "node_modules"), path.join(copy, "node_modules"));
  return copy;
}

export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: safeEnv(), stdio: ["ignore", "pipe", "pipe"] });
}

/** 写しをリポジトリにし、今の内容をコミットする。 */
export function commitAll(copy: string): void {
  if (!fs.existsSync(path.join(copy, ".git"))) {
    git(copy, "init", "--quiet", "--initial-branch=work");
    git(copy, "config", "user.name", "test");
    git(copy, "config", "user.email", "test@example.invalid");
    // .gitignoreのnode_modules/は、シンボリックリンクには当てはまらない。
    fs.appendFileSync(path.join(copy, ".git/info/exclude"), "\n/node_modules\n");
  }
  git(copy, "add", "--all");
  git(copy, "commit", "--quiet", "--allow-empty", "--message", "テストの準備");
}

const trapDir = makeTmp("trap");
const trapLog = path.join(trapDir, "called");
fs.writeFileSync(path.join(trapDir, "claude"), `#!/bin/sh\necho called >> '${trapLog}'\nexit 97\n`, { mode: 0o755 });
const emptyHome = makeTmp("home");

/** DEV_LOOP_AGENTを無視して、PATHのclaudeを起動したか。 */
export const trapCalled = (): boolean => fs.existsSync(trapLog);

/**
 * 写しの中でコマンドを動かすときの環境変数。
 * 誤って本物のclaudeを起動しないように、PATHの先頭に偽物を置き、HOMEを空のフォルダにし、APIの接続先もつながらない場所にする。
 */
export function safeEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const inherited = Object.entries(process.env).filter(
    ([key]) => !/^(GIT_|ANTHROPIC_|CLAUDE|DEV_LOOP_|NODE_TEST)/.test(key),
  );
  return {
    ...Object.fromEntries(inherited),
    PATH: `${trapDir}${path.delimiter}${process.env.PATH}`,
    HOME: emptyHome,
    ANTHROPIC_BASE_URL: "http://127.0.0.1:9",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    // node_modulesはリンクなので、pnpmが自動でインストールしないようにする。
    pnpm_config_verify_deps_before_run: "false",
    ...extra,
  };
}

export type Finished = { code: number | null; stdout: string; stderr: string; killed: boolean };

/** コマンドを動かし、終わるのを待つ。時間を過ぎたら、子プロセスもまとめて止める。 */
export async function run(
  command: string,
  args: string[],
  { cwd, env = {}, killAfterMs = 60_000 }: { cwd: string; env?: Record<string, string>; killAfterMs?: number },
): Promise<Finished> {
  const child = spawn(command, args, {
    cwd,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: safeEnv(env),
  });
  running.add(child);
  const result: Finished = { code: null, stdout: "", stderr: "", killed: false };
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    result.stdout += chunk;
  });
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    result.stderr += chunk;
  });
  const exited = new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => {
      result.code = code;
      resolve();
    });
  });
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  const timer = setTimeout(() => {
    result.killed = true;
    if (child.pid) kill(-child.pid);
  }, killAfterMs);
  try {
    await exited;
    // 残った子プロセスが出力をつかんでいると、closeは来ない。
    await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 2000).unref())]);
  } finally {
    clearTimeout(timer);
    running.delete(child);
  }
  return result;
}

/** 偽物のClaudeの動きを書いたフォルダと、DEV_LOOP_AGENTに渡す実行ファイルを作る。 */
export function makeAgent(copy: string, plan: Plan): { state: string; agent: string } {
  const state = makeTmp("state");
  states.add(state);
  fs.writeFileSync(path.join(state, "plan.json"), JSON.stringify(plan));
  fs.writeFileSync(path.join(copy, STATE_POINTER), `${state}\n`);
  const agent = path.join(state, "agent");
  const script = path.join(import.meta.dirname, "fake-claude.ts");
  fs.writeFileSync(agent, `#!/bin/sh\nexec '${process.execPath}' '${script}' '${state}' "$@"\n`, { mode: 0o755 });
  return { state, agent };
}

export type FakeServer = { port: number; password: string; close(): void };

/** 接続の確認にだけ答える、偽物のRCONサーバー。本物のサーバーを使わないテストで使う。 */
export async function startFakeServer(): Promise<FakeServer> {
  const password = "fake-rcon-password-for-test";
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
    let buffer: Buffer = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 4 && buffer.length >= 4 + buffer.readInt32LE(0)) {
        const end = 4 + buffer.readInt32LE(0);
        const [id, type, body] = [buffer.readInt32LE(4), buffer.readInt32LE(8), buffer.toString("utf8", 12, end - 2)];
        buffer = buffer.subarray(end);
        const login = type === 3;
        const text = Buffer.from(login ? "\0\0" : "There are 0 of a max of 20 players online: \0\0");
        const reply = Buffer.alloc(12 + text.length);
        reply.writeInt32LE(8 + text.length, 0);
        reply.writeInt32LE(login && body !== password ? -1 : id, 4);
        reply.writeInt32LE(login ? 2 : 0, 8);
        text.copy(reply, 12);
        socket.write(reply);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as net.AddressInfo).port,
    password,
    close: () => {
      for (const socket of sockets) socket.destroy();
      server.close();
    },
  };
}
