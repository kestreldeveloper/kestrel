/** The limits a buyer meets, as the server sets them by default (batchFacts.test.ts compares them with its config). */
export const LIMITS = {
  batchRows: 200,
  walletCards: 10,
  walletUsd: 2000,
  emailCards: 3,
  networkCards: 20,
  orgCards: 50,
};

export const DAILY_LIMITS =
  `Daily limits also apply: ${LIMITS.walletCards} cards and $${LIMITS.walletUsd.toLocaleString("en-US")} per paying wallet, ` +
  `${LIMITS.emailCards} cards per recipient email, ${LIMITS.networkCards} cards per network and ` +
  `${LIMITS.orgCards} cards per organization. The Provider’s own daily limit can be lower. ` +
  "A batch over any of them is refused as a whole, before payment.";

/** Said before a batch is paid: what that payment buys, and what it does not. */
export const TWO_PAYMENTS =
  "The batch payment has the cards issued with a zero balance. " +
  "Each card then needs its own second payment to load its balance.";

export const LOAD_WHERE =
  "Once a card is issued, open its order page from its row in the batch and load it there, " +
  "from the wallet that paid the batch.";
