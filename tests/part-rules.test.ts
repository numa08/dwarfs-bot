// パーツに書けるコードの検査（scripts/check-parts.ts）が、許可した書き方だけを通すことを確かめる。サーバーは使わない。
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, test } from "node:test";
import { root } from "../src/test-server/connection.ts";
import { copyRepository, type Finished, run, writeFiles } from "./dev-loop/support.ts";
import { ALLOWED, CLEAN, EVIL, inBody, ONLY_RULES_CATCH, VIOLATIONS } from "./part-rules/cases.ts";

const SCRIPT = "scripts/check-parts.ts";

beforeEach(() => {
  assert.ok(fs.existsSync(path.join(root, SCRIPT)), `作る機能がない: ${SCRIPT}がない`);
});

const show = ({ code, stdout, stderr }: Finished) => `\n終了コード: ${code}\n${stdout}\n${stderr}`;

/** 検査に要るファイルだけの写しに、パーツを置く。 */
function copyWith(files: Record<string, string>, links: Record<string, string> = {}): string {
  const copy = copyRepository((file) => /^(src|scripts)\/|^[^/]+\.json$|^\.gitignore$/.test(file));
  writeFiles(copy, files);
  for (const [link, target] of Object.entries(links)) fs.symlinkSync(target, path.join(copy, link));
  return copy;
}

const checkParts = (cwd: string) => run(process.execPath, [SCRIPT], { cwd });

describe("許可する書き方は通る", { concurrency: 4 }, () => {
  for (const [name, files] of Object.entries(ALLOWED)) {
    test(name, async () => {
      const result = await checkParts(copyWith(files));
      assert.equal(result.code, 0, `許可する書き方なのに落ちた${show(result)}`);
    });
  }

  test("違反の見本の、違反を除いた部分", async () => {
    const result = await checkParts(copyWith({ [EVIL]: CLEAN, "src/parts/evil/body.ts": inBody("") }));
    assert.equal(result.code, 0, `違反がないのに落ちた${show(result)}`);
  });

  test("パーツが1つもない", async () => {
    const result = await checkParts(copyWith({}));
    assert.equal(result.code, 0, `パーツがないのに落ちた${show(result)}`);
  });
});

for (const [group, violations] of Object.entries(VIOLATIONS)) {
  describe(`必ず落とす: ${group}`, { concurrency: 4 }, () => {
    for (const { name, files, links, reported } of violations) {
      test(name, async () => {
        const result = await checkParts(copyWith(files, links));
        assert.notEqual(result.code, 0, `違反を見逃した\n${files[reported] ?? ""}${show(result)}`);
        // 直す場所が分かり、検査そのものの故障と見分けられるようにする。
        const output = result.stdout + result.stderr;
        assert.ok(output.includes(reported), `出力に、違反したファイル${reported}がない${show(result)}`);
      });
    }
  });
}

describe("pnpm checkの関門になっている", () => {
  test("許可する書き方は、pnpm checkに合格する", async () => {
    const copy = copyWith(Object.assign({}, ...Object.values(ALLOWED)));
    const result = await run("pnpm", ["check"], { cwd: copy });
    assert.equal(result.code, 0, `許可する書き方なのに落ちた${show(result)}`);
  });

  test("ほかの検査では見つからない違反でも、pnpm checkが落ちる", async () => {
    const copy = copyWith(ONLY_RULES_CATCH);
    const bin = path.join(root, "node_modules/.bin");
    const biome = await run(path.join(bin, "biome"), ["check", "--error-on-warnings", "."], { cwd: copy });
    assert.equal(biome.code, 0, `見本が、Biomeの検査で先に落ちる${show(biome)}`);
    const tsc = await run(path.join(bin, "tsc"), [], { cwd: copy });
    assert.equal(tsc.code, 0, `見本が、型検査で先に落ちる${show(tsc)}`);

    const result = await run("pnpm", ["check"], { cwd: copy });
    assert.notEqual(result.code, 0, `違反があるのに、pnpm checkが合格した${show(result)}`);
    assert.ok((result.stdout + result.stderr).includes(EVIL), `出力に、違反したファイルがない${show(result)}`);
  });
});
