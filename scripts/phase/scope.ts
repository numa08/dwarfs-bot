// 段階ごとに変更してよい場所の定義。
// 段階スクリプトの事後検査と、CIのコミット単位の検査で共有する。

export const PHASES = ["write-spec", "contract-review", "write-tests", "implement", "verify"] as const;

export type Phase = (typeof PHASES)[number];

export function isPhase(value: string): value is Phase {
  return (PHASES as readonly string[]).includes(value);
}

// 末尾が / のものはそのフォルダ以下すべて、それ以外はそのファイルだけを許可する。
export function allowedPatterns(phase: Phase, tool: string): string[] {
  const base = `packages/bot-tools/${tool}`;
  switch (phase) {
    case "write-spec":
      return [`${base}/GOAL.md`];
    case "contract-review":
    case "verify":
      return [];
    case "write-tests":
      // 新しいツールの package.json 作成と、mcp-server への依存追加を許可する。
      return [
        `${base}/tests/`,
        `${base}/src/tool.ts`,
        `${base}/package.json`,
        "packages/mcp-server/src/main.ts",
        "packages/mcp-server/tests/",
        "packages/mcp-server/package.json",
        "pnpm-lock.yaml",
      ];
    case "implement":
      // ライブラリを使う実装では、依存の追加を許可する。
      return [`${base}/src/`, `${base}/package.json`, "pnpm-lock.yaml"];
  }
}

// 成果物として変更がなければならない段階か。確認だけの段階は変更なしが正しい。
export function requiresChange(phase: Phase): boolean {
  return phase === "write-spec" || phase === "write-tests" || phase === "implement";
}

export function isAllowed(path: string, patterns: string[]): boolean {
  return patterns.some((pattern) => (pattern.endsWith("/") ? path.startsWith(pattern) : path === pattern));
}

export type ScopeResult = {
  ok: boolean;
  violations: string[];
};

export function checkScope(changedFiles: string[], phase: Phase, tool: string): ScopeResult {
  const patterns = allowedPatterns(phase, tool);
  const violations = changedFiles.filter((path) => !isAllowed(path, patterns));
  return { ok: violations.length === 0, violations };
}
