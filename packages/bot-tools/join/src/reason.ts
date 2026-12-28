type Language = Record<string, string>;

/** サーバーが送ってきた切断の理由を、1行の文字列にする。ログイン中はJSONの文字列、そのあとはNBTで届く。 */
export function reasonToText(reason: unknown, language: Language): string {
  const component = typeof reason === "string" ? parseJson(reason) : fromNbt(reason);
  return render(component, language).replace(/§./g, "").replace(/\s+/g, " ").trim();
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** NBTの{ type, value }の入れ子から型の情報を取り除き、JSONのチャット形式と同じ形にする。 */
function fromNbt(tag: unknown): unknown {
  if (!isRecord(tag)) return tag;
  const { type, value } = tag;
  if (type === "compound" && isRecord(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, fromNbt(child)]));
  }
  if (type === "list" && isRecord(value) && Array.isArray(value.value)) {
    return value.value.map((item) => fromNbt({ type: value.type, value: item }));
  }
  return value;
}

function render(component: unknown, language: Language): string {
  if (Array.isArray(component)) return component.map((item) => render(item, language)).join("");
  if (!isRecord(component)) return component === undefined || component === null ? "" : String(component);

  // NBTのリストに文字列とオブジェクトが混ざると、文字列は空のキーに入る。
  const text = component.text ?? component[""];
  const body = text === undefined ? translate(component, language) : render(text, language);
  return body + render(component.extra, language);
}

function translate(component: Record<string, unknown>, language: Language): string {
  const { translate: key, fallback, with: args } = component;
  if (typeof key !== "string") return "";
  const known = Object.hasOwn(language, key) ? language[key] : undefined;
  const format = known ?? (typeof fallback === "string" ? fallback : key);
  const values = Array.isArray(args) ? args : [];
  let next = 0;
  return format.replace(/%(?:(\d+)\$)?s|%%/g, (match, position?: string) => {
    if (match === "%%") return "%";
    return render(values[position ? Number(position) - 1 : next++], language);
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
