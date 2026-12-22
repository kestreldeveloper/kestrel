/**
 * What the checkout does when the price lock of the quote on screen ends. Every quote takes a slot of the Provider's
 * daily card limit, so a page asks for one on its own only once per quote the buyer asked for; after that the buyer has
 * to ask. `requoted`: the quote on screen is already one the page asked for on its own.
 */
export const atLockEnd = (requoted: boolean): "requote" | "expired" =>
  requoted ? "expired" : "requote";
