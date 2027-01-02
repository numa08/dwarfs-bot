// ツールの引数と結果、前後の出来事を、あとから調べられるように、1行に1つのJSONでファイルに残す。
import fs from "node:fs";
import path from "node:path";

/** 1行を書き足す。atは自動で入る。 */
export type WriteLog = (type: string, fields: Record<string, unknown>) => void;

/** このリポジトリの一番上のフォルダ */
const REPOSITORY = path.join(import.meta.dirname, "../../..");

/** 座標やプレイヤーの名前が入るので、公開しているこのリポジトリの中なら、エラーを投げる。 */
export function checkLogDir(dir: string): void {
  if (!path.isAbsolute(dir)) throw new Error(`LOG_DIRを、絶対パスにしてください: ${dir}`);
  // シンボリックリンクや、大文字と小文字の違いを通しても、中を指していれば見つける。
  let existing = dir;
  while (!fs.existsSync(existing)) existing = path.dirname(existing);
  const fromRepository = path.relative(fs.realpathSync.native(REPOSITORY), fs.realpathSync.native(existing));
  if (fromRepository.split(path.sep)[0] !== "..") {
    throw new Error(`LOG_DIRを、このリポジトリの外にしてください: ${dir}`);
  }
}

/** 新しいファイルを作る。作れなければ、エラーを投げる。作ったあとに書けなくなったら、onFailureを1回だけ呼ぶ。 */
export function createLog(dir: string, redact: (text: string) => string, onFailure: (err: unknown) => void): WriteLog {
  const startedAt = new Date().toISOString().replace(/[-:.]/g, "");
  const file = path.join(dir, `${startedAt}-${process.pid}.jsonl`);
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, "", { flag: "wx", mode: 0o600 });
  } catch (err) {
    throw new Error(`LOG_DIRにファイルを作れません: ${err instanceof Error ? err.message : err}`, { cause: err });
  }
  let broken = false;
  return (type, fields) => {
    if (broken) return;
    const line = JSON.stringify({ at: new Date().toISOString(), type, ...fields });
    try {
      // 強制終了されても、そこまでの行が残るように、1行ごとに開いて書く。
      fs.appendFileSync(file, `${redact(line)}\n`, { mode: 0o600 });
    } catch (err) {
      broken = true;
      onFailure(err);
    }
  };
}
