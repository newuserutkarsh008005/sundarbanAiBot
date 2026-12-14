/**
 * An expected, client-facing error. Throw (or pass to next()) from any route
 * or service; the error handler turns it into a consistent JSON response.
 */
export class AppError extends Error {
  /**
   * @param {number} statusCode HTTP status to return.
   * @param {string} code Stable machine-readable code, e.g. "NOT_FOUND".
   * @param {string} message Human-readable message safe to show clients.
   * @param {unknown} [details] Optional structured details (e.g. field errors).
   * @param {{headers?: Record<string,string>}} [options] Extra response headers (e.g. Retry-After).
   */
  constructor(statusCode, code, message, details, options = {}) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
    this.headers = options.headers;
  }
}
