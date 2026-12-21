/**
 * dsh-oswyn/session/ptc — backward-compatible facade re-exporting from `lib/presets/ptc.js`.
 *
 * @module dsh-oswyn/session/ptc
 */

export {
  collectPtcSubcalls,
  autoCompressPtcSubcalls,
  runPtcAutoPolicies,
  isMixedPtcSubcallFailure
} from '../presets/ptc.js';
