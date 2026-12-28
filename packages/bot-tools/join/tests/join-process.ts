// 条件9のテストが、別のNode.jsのプロセスとして動かす。参加したら「参加」、切断されたら「切断」と標準出力に書く。
// 使い方: node join-process.ts <host> <port> <username>
import { join } from "../src/join.ts";

const [host = "", port, username = ""] = process.argv.slice(2);
const bot = await join({ host, port: Number(port), username });
bot.once("end", () => console.log("切断"));
console.log("参加");
// 接続がなくなってもプロセスが自然に終わらないようにする。落ちたときだけ終わる。
setInterval(() => {}, 1_000);
