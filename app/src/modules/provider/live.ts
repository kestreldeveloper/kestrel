import { assertWritesAllowed } from './http';
import { type CardProvider, ProviderError } from './types';

// The live Provider. Its endpoint mapping lands once the Provider is chosen (BACKLOG C1) and a sandbox key exists;
// until then every call refuses with not_sent, so nothing can leave this process by mistake. Rules it must keep:
// an answer that says the card was funded from the Provider balance is refused (Kestrel never pays from a balance),
// and invoice, issue and cancel go through assertWritesAllowed() first.

const notChosen = (): never => {
  throw new ProviderError('not_sent', 'unavailable', 'PROVIDER_NOT_CHOSEN');
};

export const liveProvider: CardProvider = {
  kind: 'live',
  catalog: async () => notChosen(),
  quote: async () => notChosen(),
  createInvoice: async () => {
    assertWritesAllowed();
    return notChosen();
  },
  invoiceState: async () => notChosen(),
  issue: async () => {
    assertWritesAllowed();
    return notChosen();
  },
  status: async () => notChosen(),
  resend: async () => notChosen(),
  cancel: async () => {
    assertWritesAllowed();
    return notChosen();
  },
};
