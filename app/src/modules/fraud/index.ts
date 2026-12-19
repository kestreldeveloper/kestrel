import { keccak256, toHex } from 'viem';
import { AppError } from '../../lib/errors';
import { logger } from '../../lib/logger';
import { cardCountryAllowed } from './geofence';
import { isSanctioned } from './sanctions';
import { checkVelocity, recordVelocity, type VelocitySubject } from './velocity';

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

export async function assessCheckout(s: CheckoutSubject): Promise<VelocitySubject> {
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
  const v: VelocitySubject = { buyer: s.buyer, emailHash: emailHash(s.recipientEmail), ip: s.ip };
  const refused = await checkVelocity(v, s.amountMicros);
  if (refused) {
    logger.info({ refused }, 'fraud: velocity limit');
    throw new AppError(
      'RATE_LIMITED',
      'Daily card limit reached for this wallet, email or network. Try again tomorrow.',
    );
  }
  return v;
}

export async function assessTopup(buyer: string): Promise<void> {
  if (await isSanctioned(buyer))
    throw new AppError('FORBIDDEN', 'This wallet cannot be used to order cards.');
}

export { recordVelocity };
