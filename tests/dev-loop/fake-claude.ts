// claudeの代わりに起動される偽物。起動した回数に応じて、plan.jsonに書かれた動きをする。
// 使い方: fake-claude.ts <状態のフォルダ> <claudeに渡される引数...>
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { text } from "node:stream/consumers";
import { setTimeout as sleep } from "node:timers/promises";
import { type AgentAction, filesOf, type Launch, passwordIn, pick, readPlan, SELF_DESTRUCT_MS } from "./plan.ts";

const [state = "", ...args] = process.argv.slice(2);
setTimeout(() => process.exit(99), SELF_DESTRUCT_MS).unref();
fs.writeFileSync(path.join(state, `pid-${process.pid}`), "");

function hang(): Promise<never> {
  process.on("SIGTERM", () => {});
  process.on("SIGINT", () => {});
  process.on("SIGHUP", () => {});
  setInterval(() => {}, 1000);
  fs.writeFileSync(path.join(state, `ready-${process.pid}`), "");
  return new Promise(() => {});
}

// 偽物が残す子プロセス。
if (args[0] === "--grandchild") await hang();

const index = filesOf(state, "launch-").length;
const launchFile = path.join(state, `launch-${index}.json`);
const stdin = await Promise.race([text(process.stdin), sleep(2000, "", { ref: false })]);
const launch: Launch = { args, stdin, cwd: process.cwd() };
const saveLaunch = () => fs.writeFileSync(launchFile, JSON.stringify(launch));
saveLaunch();

const write = (chunk: string) => new Promise<void>((resolve) => process.stdout.write(chunk, () => resolve()));

async function emit(message: object, split = false): Promise<void> {
  const line = `${JSON.stringify(message)}\n`;
  // どこで切れても読めるように、パスワードやusageの途中で切る。
  const at = split ? Math.floor(line.length / 2) : line.length;
  await write(line.slice(0, at));
  if (!split) return;
  await sleep(100);
  await write(line.slice(at));
}

const zero = { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
const assistant = (id: string, usage: object, content: string) => ({
  type: "assistant",
  message: { id, type: "message", role: "assistant", content: [{ type: "text", text: content }], usage },
});

async function act(action: AgentAction): Promise<void> {
  switch (action.do) {
    case "write":
      fs.mkdirSync(path.dirname(action.file), { recursive: true });
      return fs.writeFileSync(action.file, action.text);
    case "append":
      return fs.appendFileSync(action.file, action.text);
    case "remove":
      return fs.rmSync(action.file);
    case "git":
      execFileSync("git", action.args, { stdio: "ignore" });
      return;
    case "say":
      return emit(assistant(`${action.id}_${index}`, action.usage, action.text ?? "作業中"), action.split);
    case "leak-password": {
      const password = passwordIn(process.cwd());
      // パスワードの真ん中で切れるように、前後を同じ長さにする。
      const [head = "", tail = ""] = JSON.stringify(assistant("msg_leak", zero, "@@")).split("@@");
      const half = Math.floor(password.length / 2);
      await write(head + password.slice(0, half));
      await sleep(200);
      return write(`${password.slice(half)}${tail}\n`);
    }
    case "snapshot": {
      const dir = path.join(process.cwd(), "results/dev-loop");
      const [run = ""] = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
      const file = path.join(dir, run, "record.json");
      launch.snapshot = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
      return saveLaunch();
    }
    case "spawn-child": {
      const child = spawn(process.execPath, [import.meta.filename, state, "--grandchild"], { stdio: "inherit" });
      while (!fs.existsSync(path.join(state, `ready-${child.pid}`))) await sleep(20);
      return;
    }
    case "hang":
      return hang();
    case "exit":
      return process.exit(action.code);
    case "die":
      process.kill(process.pid, "SIGKILL");
      return hang();
  }
}

await emit({ type: "system", subtype: "init", session_id: "fake" });
await emit(assistant(`msg_marker_${index}`, zero, `偽物の出力${index}`));
for (const action of pick(readPlan(state).agent, index) ?? []) await act(action);
// 本物と同じように、最後に合計を出す。これを足すと二重に数えることになる。
await emit({
  type: "result",
  subtype: "success",
  is_error: false,
  result: "終わった",
  usage: { ...zero, input_tokens: 77_777 },
});
process.exit(0);
