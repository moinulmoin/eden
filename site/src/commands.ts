export type CommandUnit =
  | {
      kind: "text";
      text: string;
      /** True for the words of the invocation head, which may wrap separately. */
      head: boolean;
    }
  | { kind: "break" };

/** Split a command into render units: every word of the invocation head is
 *  its own unit so the head may wrap at its spaces on narrow screens, each
 *  flag stays glued to its value as one unbreakable unit, and a shell `\`
 *  continuation becomes a hard line break. Line wrapping may only happen
 *  between units, so a flag never splits from its value. */
export function commandUnits(command: string): CommandUnit[] {
  const tokens = command
    .replace(/\\\n\s*/g, " \\ \n ")
    .split(" ")
    .filter((token) => token !== "");
  const units: CommandUnit[] = [];
  let current: string[] = [];
  const flush = () => {
    if (current.length === 0) return;
    const isHead = units.length === 0 && !current[0]!.startsWith("-");
    if (isHead && current.length > 1) {
      for (const word of current) units.push({ kind: "text", text: word, head: true });
    } else {
      units.push({ kind: "text", text: current.join(" "), head: isHead });
    }
    current = [];
  };
  for (const token of tokens) {
    if (token === "\n") {
      flush();
      units.push({ kind: "break" });
      continue;
    }
    if (token.startsWith("-") && token !== "--" && current.length > 0) {
      flush();
    }
    current.push(token);
  }
  flush();
  return units;
}
