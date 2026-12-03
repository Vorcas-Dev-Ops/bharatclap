/**
 * faceVerifierFactory.ts — picks the verifier for this deployment.
 *
 * FACE_VERIFICATION_MODE = mock | vendor | manual (default: mock in dev,
 * vendor in production). 'manual' means there is no automated verifier at all
 * — passes can only originate from an authorized admin override, which writes
 * its own audit record (Phase 2.1 A.1), so getFaceVerifier() returns null and
 * the capture endpoint refuses automated verification.
 */

import axios from 'axios';
import { IFaceVerifier } from './IFaceVerifier';
import { MockFaceVerifier } from './MockFaceVerifier';
import { VendorFaceVerifier, VendorHttpClient } from './VendorFaceVerifier';

export const faceVerificationMode = (): 'mock' | 'vendor' | 'manual' => {
  const raw = (process.env.FACE_VERIFICATION_MODE || '').trim().toLowerCase();
  if (raw === 'mock' || raw === 'vendor' || raw === 'manual') return raw;
  return process.env.NODE_ENV === 'production' ? 'vendor' : 'mock';
};

let cached: IFaceVerifier | null | undefined;

/** Injectable axios-shaped transport into the vendor's minimal http contract. */
const axiosHttpClient: VendorHttpClient = {
  async post(url, body, config) {
    const res = await axios.post(url, body, { timeout: config.timeout, headers: config.headers, validateStatus: () => true });
    return { status: res.status, data: res.data };
  },
};

export const getFaceVerifier = (opts: { force?: boolean; http?: VendorHttpClient } = {}): IFaceVerifier | null => {
  const mode = faceVerificationMode();
  if (mode === 'manual') return null;

  if (!opts.force && cached !== undefined) return cached;

  const verifier: IFaceVerifier =
    mode === 'mock' ? new MockFaceVerifier() : new VendorFaceVerifier({ http: opts.http ?? axiosHttpClient });

  if (!opts.http) cached = verifier;
  return verifier;
};

/** Test seam: clear the memoized verifier after changing env. */
export const resetFaceVerifierCache = (): void => {
  cached = undefined;
};
