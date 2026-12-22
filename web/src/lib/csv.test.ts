import { expect, it } from "vitest";
// @ts-expect-error plain JavaScript module, no types
import { toCSV } from "../kestrel/workspace.js";

const cell = (v: unknown) => (toCSV([{ c: v }]) as string).split("\r\n").slice(1).join("\r\n");

it("makes text a spreadsheet would run as a formula inert", () => {
  expect(cell('=HYPERLINK("http://x","y")')).toBe(`"'=HYPERLINK(""http://x"",""y"")"`);
  for (const v of ["=1+1", "+1+1", "-2+3", "-cmd|' /C calc'!A0", "@SUM(A1)", "\t=1+1", "\r=1+1"])
    expect(cell(v)).toBe(`"'${v}"`);
  expect(toCSV([{ "=x": 1 }])).toBe(`"'=x"\r\n"1"`);
});

it("leaves numbers and ordinary text as they are", () => {
  for (const v of ["-12.50", "-5", "250.00", "0", "Design fee", "a-b=c", "", "ord_1"])
    expect(cell(v)).toBe(`"${v}"`);
  expect(cell(-12.5)).toBe('"-12.5"');
  expect(cell(null)).toBe('""');
});
