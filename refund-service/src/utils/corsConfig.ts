// ponytail: the CORS mechanics and the allowlist live in @bharatclap/shared —
// this file only binds the shared policy to the `cors` middleware, so the
// behaviour is unchanged.
import cors, { CorsOptions } from 'cors';
import { buildPublicApiCorsOptions } from '@bharatclap/shared';

export const getCorsOptions = (): CorsOptions => buildPublicApiCorsOptions();

export const corsMiddleware = cors(getCorsOptions());
