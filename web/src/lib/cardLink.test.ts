import { expect, test } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CardArt } from "../kestrel/live/CardArt";
import { readCardLink } from "../kestrel/live/CardLink";

test("only a complete private link is read", () => {
  const id = `ord_${"a".repeat(32)}`;
  const token = "T_-9".repeat(10) + "abc";
  expect(readCardLink(`#${id}.${token}`)).toEqual({ orderId: id, token });
  for (const h of ["", "#", `#${id}`, `#${id}.${token}x`, `#${id}.short`, `#ord_x.${token}`])
    expect(readCardLink(h)).toBeNull();
});

test("the card shows no figure before it is opened, and all of them after", () => {
  const card = { network: "visa_online", amountMicros: "5000000" };
  const closed = renderToStaticMarkup(createElement(CardArt, card));
  expect(closed).not.toContain("4242");
  expect(closed).toContain('aria-hidden="true"');
  const figures = { number: "4000 0000 0000 4242", expiry: "12/28", cvv: "123" };
  const open = renderToStaticMarkup(createElement(CardArt, { ...card, figures }));
  for (const s of ["4000 0000 0000 4242", "12/28", ">123<", "$5.00", "VISA"])
    expect(open).toContain(s);
  expect(open).not.toContain("aria-hidden");
});
