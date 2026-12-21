import { expect, test } from "vitest";
import { readCardLink } from "../kestrel/live/CardLink";

test("only a complete private link is read", () => {
  const id = `ord_${"a".repeat(32)}`;
  const token = "T_-9".repeat(10) + "abc";
  expect(readCardLink(`#${id}.${token}`)).toEqual({ orderId: id, token });
  for (const h of ["", "#", `#${id}`, `#${id}.${token}x`, `#${id}.short`, `#ord_x.${token}`])
    expect(readCardLink(h)).toBeNull();
});
