/**
 * Render a list of constants as a SQL `IN (...)` literal.
 *
 * Only ever called with compile-time constant lists — never with request
 * input. Quotes are doubled, so a value can never break out of the literal.
 */
export const sqlStringList = (values: readonly string[]): string =>
  values.map((value) => `'${String(value).replace(/'/g, "''")}'`).join(', ');
