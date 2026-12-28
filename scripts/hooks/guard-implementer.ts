// サブエージェントtool-implementerがツールを使う直前に、guard-implementer.shから呼ばれる。
// 編集できる場所と、実行できるコマンドを制限する。
// 終了コード2で終わると、ツールの実行が止まり、標準エラー出力の内容がサブエージェントに渡る。
import fs from "node:fs";
import path from "node:path";
import { text } from "node:stream/consumers";

const root = fs.realpathSync(path.join(import.meta.dirname, "../.."));

const ALLOWED_COMMANDS = [
  /^(mise exec -- )?pnpm (check|test|server (start|stop|status))$/,
  /^(mise exec -- )?node --test packages\/bot-tools\/[\w-]+\/tests\/[\w-]+\.test\.ts$/,
  // 読み取り専用のコマンド。ほかのコマンドの実行やファイルへの書き込みにつながる記号は使わせない。
  /^(ls|cat|grep)( [^;&|<>$`(){}\\\r\n]*)?$/,
];

function block(message: string): never {
  console.error(message);
  process.exit(2);
}

/** シンボリックリンクをたどった実際の場所を返す。まだないファイルでは、存在する親フォルダまでをたどる。 */
function realPath(file: string): string {
  if (fs.existsSync(file)) return fs.realpathSync(file);
  return path.join(realPath(path.dirname(file)), path.basename(file));
}

let input: { agent_type?: unknown; tool_name?: unknown; tool_input?: { file_path?: unknown; command?: unknown } };
try {
  input = JSON.parse(await text(process.stdin));
} catch {
  block("hookへの入力を読み取れなかったので止めた");
}

// 操作の内容に名前が含まれるだけの、ほかのセッションやサブエージェントは制限しない。
if (input.agent_type !== "tool-implementer") process.exit(0);

if (input.tool_name === "Bash") {
  const command = input.tool_input?.command;
  if (typeof command !== "string" || !ALLOWED_COMMANDS.some((allowed) => allowed.test(command.trim()))) {
    block(
      "このコマンドは実行できない。使えるのは pnpm check、pnpm test、pnpm server start|stop|status、node --test packages/bot-tools/<名前>/tests/<ファイル>.test.ts と、読み取り用の ls、cat、grep だけ。パイプ、リダイレクト、複数のコマンドの連結は使えない",
    );
  }
} else {
  const file = input.tool_input?.file_path;
  if (typeof file !== "string") block("編集するファイルを読み取れなかったので止めた");
  const relative = path.relative(root, realPath(path.resolve(root, file)));
  if (!/^packages\/bot-tools\/[\w-]+\/src\/./.test(relative)) {
    block(`${file} は編集できない。編集できるのは packages/bot-tools/<名前>/src/ の中だけ`);
  }
}
