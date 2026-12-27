// パーツをテスト用サーバーで動かし、合否と理由を出す。
// 使い方: pnpm part-test <テストの定義ファイル>（終了コード 0: 合格、1: 不合格、2: 始められない・判定できない）
import { main } from "../src/part-test/main.ts";

await main(process.argv[2]);
