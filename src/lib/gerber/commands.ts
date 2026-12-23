/**
 * Split a Gerber file into one canonical command per entry, for both parsers.
 *
 * Exporters may put several commands on a line, several parameters in one
 * `%...%` block, shorten G01/D01 to G1/D1, or omit a repeated operation code.
 * Reading those literally used to drop arcs or misplace the decimal point.
 */
export function readGerberCommands(text: string): string[] {
  const out: string[] = [];
  let inMacro = false;
  let extended = null as string | null;
  let operation = '';
  let hasUnits = false;

  function parameters(body: string) {
    for (const raw of body.split('*')) {
      let part = raw.trim();
      if (!part) continue;
      const format = part.match(/^FS([LTD])?[AI]?(?:N\d)?(?:G\d)?X(\d)(\d)Y(\d)(\d)/i);
      if (format) part = `FS${format[1]?.toUpperCase() === 'T' ? 'T' : 'L'}AX${format[2]}${format[3]}Y${format[4]}${format[5]}`;
      else if (/^MO/i.test(part)) hasUnits = true;
      out.push(`%${part}*%`);
    }
  }

  function words(line: string) {
    for (const raw of line.split('*')) {
      let word = raw.trim().replace(/^N\d+/, '');
      if (!word || /^G0?4(?!\d)/.test(word)) continue;
      word = word.replace(/G([1-3])(?!\d)/g, 'G0$1').replace(/D([1-3])$/, 'D0$1');
      const op = word.match(/D0[1-3]$/);
      if (op) operation = op[0];
      else if (operation && /[XYIJ][+-]?[\d.]/.test(word)) word += operation;
      // G70/G71 are the unit codes of files that predate %MO.
      if (!hasUnits && /G7[01](?!\d)/.test(word)) out.push(/G70(?!\d)/.test(word) ? '%MOIN*%' : '%MOMM*%');
      out.push(`${word}*`);
    }
  }

  function read(line: string) {
    while (line) {
      if (/^G0?4(?!\d)/.test(line)) {
        // Comments may contain stars. Only resume at something that is clearly a command.
        const end = line.indexOf('*');
        line = end < 0 ? '' : line.slice(end + 1).trim();
        if (!/^(?:%|[GDXY][+-]?\d)/.test(line)) return;
        continue;
      }
      if (line[0] !== '%') {
        const next = line.indexOf('%');
        words(next < 0 ? line : line.slice(0, next));
        line = next < 0 ? '' : line.slice(next);
        continue;
      }
      if (/^%AM/i.test(line)) {
        out.push(line);
        inMacro = !line.endsWith('%');
        return;
      }
      const end = line.indexOf('%', 1);
      if (end < 0) { extended = line.slice(1); return; }
      parameters(line.slice(1, end));
      line = line.slice(end + 1).trim();
    }
  }

  for (const raw of text.split(/\r\n?|\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (inMacro) {
      out.push(line);
      if (line.endsWith('%')) inMacro = false;
    } else if (extended !== null) {
      const end = line.indexOf('%');
      // A block that never closes must not swallow the drawing after it.
      if (end === 0 && line.length > 1 || /^[GDXY][+-]?\d/.test(line)) {
        parameters(extended);
        extended = null;
        read(line);
      } else if (end < 0) extended += line;
      else {
        parameters(extended + line.slice(0, end));
        extended = null;
        read(line.slice(end + 1).trim());
      }
    } else read(line);
  }
  if (extended !== null) parameters(extended);
  return out;
}
