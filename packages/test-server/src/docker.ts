// このworktreeのテスト用サーバーが動くコンテナと、Dockerの呼び出し方。
import crypto from "node:crypto";
import { root } from "./connection.ts";

export const COLIMA_PROFILE = "dwarfs-bot";
export const container = `dwarfs-bot-test-${crypto.createHash("sha256").update(root).digest("hex").slice(0, 8)}`;

/** Dockerの既定の接続先は変えず、毎回このプロジェクト用のColimaを指定する。 */
export const dockerArgs = (args: string[]): string[] => ["--context", `colima-${COLIMA_PROFILE}`, ...args];
