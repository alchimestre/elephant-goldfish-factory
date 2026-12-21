interface DiffLine {
  sign: "-" | "+" | " ";
  line: string;
}

const splitLines = (text: string): string[] => (text === "" ? [] : text.replace(/\n$/, "").split("\n"));

// shortcut: the table holds lines x lines 16-bit cells and counts cap at 65535; fine for memory files, upgrade for large inputs.
export function lineDiff(before: string, after: string): string {
  const oldLines = splitLines(before);
  const newLines = splitLines(after);
  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) prefix += 1;
  let oldEnd = oldLines.length;
  let newEnd = newLines.length;
  while (oldEnd > prefix && newEnd > prefix && oldLines[oldEnd - 1] === newLines[newEnd - 1]) {
    oldEnd -= 1;
    newEnd -= 1;
  }
  return formatHunks(diffLines(oldLines.slice(prefix, oldEnd), newLines.slice(prefix, newEnd)), prefix);
}

function diffLines(oldLines: string[], newLines: string[]): DiffLine[] {
  const width = newLines.length + 1;
  const common = new Uint16Array((oldLines.length + 1) * width);
  for (let row = oldLines.length - 1; row >= 0; row -= 1) {
    for (let column = newLines.length - 1; column >= 0; column -= 1) {
      common[row * width + column] =
        oldLines[row] === newLines[column]
          ? common[(row + 1) * width + column + 1]! + 1
          : Math.max(common[(row + 1) * width + column]!, common[row * width + column + 1]!);
    }
  }
  const lines: DiffLine[] = [];
  let row = 0;
  let column = 0;
  while (row < oldLines.length && column < newLines.length) {
    if (oldLines[row] === newLines[column]) {
      lines.push({ sign: " ", line: oldLines[row]! });
      row += 1;
      column += 1;
    } else if (common[(row + 1) * width + column]! >= common[row * width + column + 1]!) {
      lines.push({ sign: "-", line: oldLines[row++]! });
    } else {
      lines.push({ sign: "+", line: newLines[column++]! });
    }
  }
  for (; row < oldLines.length; row += 1) lines.push({ sign: "-", line: oldLines[row]! });
  for (; column < newLines.length; column += 1) lines.push({ sign: "+", line: newLines[column]! });
  return lines;
}

function formatHunks(lines: DiffLine[], skipped: number): string {
  let oldNumber = skipped + 1;
  let newNumber = skipped + 1;
  let inHunk = false;
  const out: string[] = [];
  for (const { sign, line } of lines) {
    if (sign === " ") {
      inHunk = false;
      oldNumber += 1;
      newNumber += 1;
      continue;
    }
    if (!inHunk) out.push(`@@ -${oldNumber} +${newNumber} @@`);
    inHunk = true;
    out.push(sign + line);
    if (sign === "-") oldNumber += 1;
    else newNumber += 1;
  }
  return out.join("\n");
}
