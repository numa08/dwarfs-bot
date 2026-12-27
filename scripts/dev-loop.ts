// 実装担当の起動とテストを、合格するか止める条件に当てはまるまで繰り返す。
// 使い方: pnpm dev-loop <パーツの名前>（終了コード 0: 合格、1: 合格しないまま止まった、2: 始められない・判定できない）
import { main } from "../src/dev-loop/main.ts";

await main(process.argv.slice(2));
