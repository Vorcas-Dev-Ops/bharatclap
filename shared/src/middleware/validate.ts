// ponytail: shared request validation middleware.
//
// The zod `validate` middleware was copy-pasted into auth-service,
// booking-service and payment-service. Only the top level error message
// differed: auth-service answers with the first issue message so the client
// can show it, the other two answer with a fixed "Validation error".
//
// The middleware itself lives here. Each service keeps its own zod schemas
// and re-exports the variant it needs, so every call site stays unchanged.

import { Request, Response, NextFunction } from 'express';

/** Predicate that recognises a request validation failure. */
export type ValidationErrorPredicate = (error: unknown) => boolean;

/**
 * Structural check for a zod validation error.
 *
 * Every service installs its own physical copy of zod, so `instanceof` against
 * a zod imported here would compare two different class identities and never
 * match. The name and the issue list are the stable part of the contract.
 */
export const isZodValidationError: ValidationErrorPredicate = (error) =>
  !!error &&
  typeof error === 'object' &&
  (error as any).name === 'ZodError' &&
  Array.isArray((error as any).issues);

export interface ValidateMiddlewareOptions {
  /**
   * Answer with the first issue message instead of a fixed message.
   * auth-service uses this so the client can show what went wrong.
   */
  useFirstIssueMessage?: boolean;
  /**
   * Predicate used to recognise a validation error. Defaults to
   * `isZodValidationError`.
   */
  isValidationError?: ValidationErrorPredicate;
}

/**
 * Build a zod request validation middleware.
 *
 * The schema is expected to describe the request envelope, i.e. it has a
 * `body`, `query` and `params` section.
 */
export const createValidateMiddleware = (options: ValidateMiddlewareOptions = {}) => {
  const useFirstIssueMessage = options.useFirstIssueMessage ?? false;
  const isValidationError = options.isValidationError ?? isZodValidationError;

  return (schema: any) =>
    async (req: Request, res: Response, next: NextFunction): Promise<void> => {
      try {
        await schema.parseAsync({
          body: req.body,
          query: req.query,
          params: req.params,
        });
        return next();
      } catch (error: any) {
        if (isValidationError(error)) {
          res.status(400).json({
            message: useFirstIssueMessage
              ? (error as any).issues?.[0]?.message ||
                (error as any).errors?.[0]?.message ||
                'Validation error'
              : 'Validation error',
            errors: ((error as any).errors || []).map((err: any) => ({
              path: err.path.slice(1).join('.'),
              message: err.message,
            })),
          });
          return;
        }
        return next(error);
      }
    };
};

/** Validate with a fixed "Validation error" message. */
export const validate = createValidateMiddleware();

/** Validate and answer with the first issue message. */
export const validateWithFirstIssueMessage = createValidateMiddleware({
  useFirstIssueMessage: true,
});