// ponytail: the single canonical Express type augmentation for the monorepo.
//
// Every service carried its own copy of `src/types/express.d.ts`:
//
//   - auth-service and booking-service re-declared `ParamsDictionary` with an
//     index signature that conflicts with the one `@types/express-serve-static-core`
//     already ships. The merge is silently dropped (skipLibCheck hides the
//     conflict), so `req.params` kept the original `string | string[]` type
//     and the copies did nothing.
//   - admin-service, catalog-service and notification-service added
//     `Express.Request.user`, provider-service added `Express.Request.provider`.
//
// The augmentation now lives here and is loaded through the package entry
// point, so every service sees the same request object. The dead
// `ParamsDictionary` copy is gone with it.

// The import is TYPE-ONLY on purpose.
//
// `express-serve-static-core` is a @types-only package: express 5 does not
// ship it at runtime, so a plain `import 'express-serve-static-core'` compiles
// to `require("express-serve-static-core")` and every service that loads
// @bharatclap/shared dies with "Cannot find module 'express-serve-static-core'"
// — the service cannot boot and every suite that imports the shared package
// fails. `import type {}` is erased by the compiler, so the augmentation still
// applies to the type checker (the `Express` namespace is declared globally by
// @types/express-serve-static-core) and nothing is required at runtime.
import type {} from 'express-serve-static-core';

declare global {
  namespace Express {
    interface Request {
      /** Populated by the service auth middleware after a successful login. */
      user?: any;
      /** Populated by the provider auth middleware after a successful login. */
      provider?: any;
    }
  }
}

export {};