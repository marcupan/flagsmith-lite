/**
 * Error response resolution — pure logic extracted from Fastify error handler.
 * Determines statusCode, error code, and user-facing message from any thrown error.
 */

/**
 * Given an unknown error, resolve the HTTP status, machine-readable code,
 * and user-facing message. No I/O — safe to unit-test.
 */
export function resolveErrorResponse(error: unknown): {
  statusCode: number;
  code: string;
  message: string;
} {
  if (error == null || typeof error !== "object") {
    return { statusCode: 500, code: "INTERNAL_ERROR", message: "Internal server error" };
  }

  const statusCode = (error as { statusCode?: number }).statusCode ?? 500;

  // Driver errors carry their own `code` (ECONNREFUSED, SQLSTATE). Never expose it on 5xx:
  // the error handler logs the original error, the client gets a stable public code.
  if (statusCode >= 500) {
    return { statusCode, code: "INTERNAL_ERROR", message: "Internal server error" };
  }

  return {
    statusCode,
    code: (error as { code?: string }).code ?? "VALIDATION_ERROR",
    message: (error as Error).message,
  };
}
