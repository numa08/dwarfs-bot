// このworktreeのテスト用サーバーが動くコンテナと、Dockerの呼び出し方。
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import { root } from "./connection.ts";

export const COLIMA_PROFILE = "dwarfs-bot";
export const container = `dwarfs-bot-test-${crypto.createHash("sha256").update(root).digest("hex").slice(0, 8)}`;

/** Colimaのコマンドがあるか。Macの開発機では true、GitHub Actionsのubuntu-latestでは false。 */
export const hasColima = spawnSync("colima", ["version"]).status === 0;

/** Colimaがあるときは、毎回このプロジェクト用のColimaを指定する。ないときはDockerの既定の接続先を使う。 */
export const dockerArgs = (args: string[]): string[] =>
  hasColima ? ["--context", `colima-${COLIMA_PROFILE}`, ...args] : args;
