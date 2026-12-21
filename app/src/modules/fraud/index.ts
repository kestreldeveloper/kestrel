import { keccak256, toHex } from 'viem';
import { AppError } from '../../lib/errors';
import { logger } from '../../lib/logger';
import { cardCountryAllowed } from './geofence';
import { isSanctioned } from './sanctions';

// One entry point for the fraud checks before anything is built (spec section 7). Refusals say plainly what to do and
// never say which list matched.

export const emailHash = (email: string) => keccak256(toHex(email.trim().toLowerCase()));

export type CheckoutSubject = {
  buyer: string;
  recipientEmail: string;
  ip: string | null;
  country: string | null;
  amountMicros: bigint;
};

/**
 * Country and sanctions, in that order. Velocity is not checked here: the caller reserves the cards (reserveCards)
 * right after this, before any Provider or Relay call, and commits or releases the reservation.
 */
export async function assessCheckout(s: CheckoutSubject): Promise<void> {
  if (!cardCountryAllowed(s.country)) {
    logger.info({ country: s.country ?? 'unknown' }, 'fraud: country refused');
    throw new AppError(
      'FORBIDDEN',
      s.country === null
        ? 'We could not confirm which country you are in, so a card cannot be ordered right now.'
        : 'Cards cannot be ordered from your region.',
    );
  }
  if (await isSanctioned(s.buyer)) {
    logger.warn(
      { buyerTag: keccak256(toHex(s.buyer.toLowerCase())).slice(0, 10) },
      'fraud: paying wallet screened out',
    );
    throw new AppError('FORBIDDEN', 'This wallet cannot be used to order cards.');
  }
}

export async function assessTopup(buyer: string): Promise<void> {
  if (await isSanctioned(buyer))
    throw new AppError('FORBIDDEN', 'This wallet cannot be used to order cards.');
}

export {
  emailWindowId,
  ipWindowId,
  reserveCards,
  reserveTopup,
  type VelocityHold,
  VelocityRefused,
  velocityEmail,
} from './velocity';
