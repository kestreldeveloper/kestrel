import { izipayProvider } from './izipay';
import type { CardProvider } from './types';

// The live Provider (D7): izipay. The adapter is in izipay.ts; it keeps the rules this stub stated before a Provider
// was chosen: an answer that says the card was funded from the Provider balance is refused (Kestrel never pays from a
// balance), and invoice, issue and cancel go through assertWritesAllowed() first.

export const liveProvider: CardProvider = izipayProvider;
