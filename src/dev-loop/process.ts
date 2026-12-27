// 子プロセスを、孫プロセスもまとめて止められるように、別のプロセスグループで動かす。
import { spawn } from "node:child_process";

const groups = new Set<number>();

function killGroup(pid: number): void {
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // すでに終わっている
  }
}

/** ループ自身が中断されたときも、子を残さない。 */
export function killChildrenOnExit(): void {
  process.on("exit", () => {
    for (const pid of groups) killGroup(pid);
  });
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => process.exit(2));
}

export type Exit = { code: number | null; signal: NodeJS.Signals | null; error: Error | null };

type Options = {
  cwd: string;
  input?: string;
  onStdout(chunk: string): void;
  onStderr(chunk: string): void;
};

export function startGroup(command: string, args: string[], { cwd, input, onStdout, onStderr }: Options) {
  const child = spawn(command, args, { cwd, detached: true, stdio: ["pipe", "pipe", "pipe"] });
  const { pid } = child;
  if (pid) groups.add(pid);
  const kill = () => {
    if (pid && groups.has(pid)) killGroup(pid);
  };

  child.stdout.setEncoding("utf8").on("data", onStdout);
  child.stderr.setEncoding("utf8").on("data", onStderr);
  // 子が入力を読まずに終わってもよい。
  child.stdin.on("error", () => {});
  child.stdin.end(input);

  const done = new Promise<Exit>((resolve) => {
    let error: Error | null = null;
    let timer: NodeJS.Timeout | undefined;
    child.on("error", (err) => {
      error = err;
    });
    child.on("exit", () => {
      kill();
      // グループを抜けた子が出力をつかんでいると、closeが来ない。
      timer = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
      }, 2000);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (pid) groups.delete(pid);
      resolve({ code, signal, error });
    });
  });
  return { kill, done };
}

/** コマンドを動かし、標準出力と標準エラー出力を届いた順にまとめて返す。 */
export async function runCommand(command: string, args: string[], cwd: string) {
  let output = "";
  const append = (chunk: string) => {
    output += chunk;
  };
  const { code, error } = await startGroup(command, args, { cwd, onStdout: append, onStderr: append }).done;
  if (error) throw error;
  return { code, output };
}
