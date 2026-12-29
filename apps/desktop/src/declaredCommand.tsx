import { Fragment } from "react";

// Display only. Beacon passes a vector to the runner, never a shell command.
// Reserve bare words for plain tokens. Quoting also distinguishes a literal
// backslash followed by "t" from an actual tab in one argument.
function displayWord(value: string): string {
  if (/^[A-Za-z0-9_./:@+=-]+$/.test(value)) return value;
  return JSON.stringify(value).replace(/[\p{Cc}\p{Cf}\p{Z}]/gu, (char) => {
    if (char === " ") return char;
    // JSON already escapes ASCII controls. Make remaining invisible separators
    // and format controls visible, including direction overrides.
    return char.split("").map((unit) =>
      `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`,
    ).join("");
  });
}

export function commandText(argv: readonly string[]) {
  if (!argv.length) return "No command recorded";
  const words = argv.map(displayWord);
  if (words.every((word) => /^[ -~]+$/.test(word))) return words.join(" ");

  // Adjacent right-to-left words can swap places in a single text run.
  // Keep the declared token order while letting each word read naturally.
  return words.map((word, index) => (
    <Fragment key={index}>
      {index > 0 && " "}<bdi dir="ltr">{word}</bdi>
    </Fragment>
  ));
}

export function argumentCount(argv: readonly string[]): string {
  if (!argv.length) return "Argument count unavailable";
  return argv.length === 2 ? "1 argument" : `${argv.length - 1} arguments`;
}
