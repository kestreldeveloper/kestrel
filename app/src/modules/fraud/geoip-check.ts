import { sendAlert } from '../../lib/alerts';
import { geofenceDaysLeft, geofenceState, geoipSettings, geoSettings } from './geofence';

export const GEOIP_CHECK_EVERY_MS = 6 * 3_600_000;

/**
 * The country database goes stale after GEOIP_MAX_AGE_DAYS; in production an unknown country refuses every card
 * order. Warn GEOIP_WARN_DAYS ahead (a new month needs `provision.sh --geoip`); critical once it is off.
 */
export async function geoipPass(now = Date.now()): Promise<'ok' | 'warning' | 'critical'> {
  const state = geofenceState(now);
  if (!state.on) {
    const refusing = geoSettings.cardFailClosed;
    await sendAlert(
      'fraud:geoip',
      refusing ? 'critical' : 'warning',
      refusing
        ? `Country database ${state.reason}: every card order is refused until provision.sh --geoip runs.`
        : `Country database ${state.reason}: country checks are off.`,
      { reason: state.reason },
    );
    return refusing ? 'critical' : 'warning';
  }
  const left = geofenceDaysLeft(now);
  if (left !== null && left <= geoipSettings.warnDays) {
    await sendAlert(
      'fraud:geoip',
      'warning',
      `Country database goes stale in ${left} days: run provision.sh --geoip.`,
      {
        daysLeft: left,
      },
    );
    return 'warning';
  }
  return 'ok';
}
