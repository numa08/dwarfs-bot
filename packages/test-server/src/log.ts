// テスト用サーバーのログを読む。チャットの発言はRCONでは読めないので、ログで確かめる。
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { container, dockerArgs } from "./docker.ts";

const MAX_LOG_BYTES = 64 * 1024 * 1024;

export type ServerLog = {
  /** openServerLogを呼んだあとに出た行を、古い順にすべて返す。ログに出るまで少し遅れるので、出るまで繰り返し呼ぶ。 */
  lines(): Promise<string[]>;
};

export async function openServerLog(): Promise<ServerLog> {
  const start = (await readAll()).length;
  return { lines: async () => (await readAll()).slice(start) };
}

async function readAll(): Promise<string[]> {
  const { stdout } = await promisify(execFile)("docker", dockerArgs(["logs", container]), { maxBuffer: MAX_LOG_BYTES });
  // 最後の改行より後ろは、空か書きかけの行なので除く。
  return stdout.split("\n").slice(0, -1);
}
