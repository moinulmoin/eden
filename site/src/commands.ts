/** Split a command into unbreakable units: the invocation head stays one
 *  unit, and each flag stays with its value. Line wrapping may only happen
 *  between these units, so a flag never splits from its value. */
export function commandUnits(command: string): string[] {
  const tokens = command.split(" ");
  const units: string[] = [];
  let current: string[] = [];
  for (const token of tokens) {
    if (token.startsWith("-") && current.length > 0) {
      units.push(current.join(" "));
      current = [];
    }
    current.push(token);
  }
  if (current.length > 0) units.push(current.join(" "));
  return units;
}
