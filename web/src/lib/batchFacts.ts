/** The limits a buyer meets, as the server sets them by default (batchFacts.test.ts compares them with its config). */
export const LIMITS = {
  batchRows: 200,
  walletCards: 10,
  walletUsd: 2000,
  emailCards: 3,
  // the Provider issues 50 cards a day to Kestrel as a whole; these are the shares of it (izipay-daily.ts)
  dayCards: 50,
  newBuyerCards: 5,
  paidOrgCards: 25,
};

export const DAILY_LIMITS =
  `Daily limits also apply: ${LIMITS.walletCards} cards and $${LIMITS.walletUsd.toLocaleString("en-US")} per paying wallet, ` +
  `${LIMITS.emailCards} cards per recipient email, ${LIMITS.newBuyerCards} cards per network for a first order and ` +
  `${LIMITS.paidOrgCards} for an organization that has paid before. ` +
  `The Provider issues at most ${LIMITS.dayCards} cards a day to all buyers together. ` +
  "A batch over any of them is refused as a whole, before payment.";

/** Said before a batch is paid: what that payment buys, and what it does not. */
export const TWO_PAYMENTS =
  "The batch payment has the cards issued with a zero balance. " +
  "Each card then needs its own second payment to load its balance.";

export const LOAD_WHERE =
  "Once a card is issued, open its order page from its row in the batch and load it there, " +
  "from the wallet that paid the batch.";
