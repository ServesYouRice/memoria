/**
 * Consolidated RFC 7807 Error Handling
 * Following ADR-0001: API Versioning & Error Contract
 *
 * This is the canonical error handling module combining:
 * - Class-based errors with proper inheritance
 * - NextResponse integration for API routes
 * - Zod error conversion
 * - Convenience factory functions
 * - RFC 7807 Problem Details standard
 */

import { NextResponse } from "next/server";
import { ZodError } from "zod";
import { logger } from "@/lib/logger";
import { redactTokenPath } from "@/lib/logger/token-path";
import { getRequestId } from "@/lib/api/request-context";
import * as Sentry from "@sentry/nextjs";

/**
 * RFC 7807 Problem Details interface
 */
export interface ProblemDetail {
  type: string;
  title: string;
  status: number;
  detail?: string;
  instance?: string;
  [key: string]: unknown;
}

/**
 * Validation error structure
 */
export interface ValidationErrorDetail {
  field: string;
  message: string;
  code?: string;
}

/**
 * Base API Error class
 */
export class ApiError extends Error {
  constructor(
    public status: number,
    public type: string,
    public title: string,
    public detail?: string,
    public extensions?: Record<string, unknown>,
  ) {
    super(title);
    this.name = "ApiError";
  }

  toProblemDetail(instance?: string): ProblemDetail {
    return {
      type: this.type,
      title: this.title,
      status: this.status,
      detail: this.detail,
      instance,
      ...this.extensions,
    };
  }
}

/**
 * Common API error classes
 */
export class BadRequestError extends ApiError {
  constructor(detail?: string) {
    super(
      400,
      "https://memoria.local/errors/bad-request",
      "Bad Request",
      detail,
    );
  }
}

export class ValidationError extends ApiError {
  constructor(
    detail: string,
    public errors?: ValidationErrorDetail[],
  ) {
    super(
      400,
      "https://memoria.local/errors/validation",
      "Validation Error",
      detail,
      {
        errors,
      },
    );
  }
}

export class UnauthorizedError extends ApiError {
  constructor(detail = "Authentication required") {
    super(
      401,
      "https://memoria.local/errors/unauthorized",
      "Unauthorized",
      detail,
    );
  }
}

export class ForbiddenError extends ApiError {
  constructor(detail = "You do not have permission to access this resource") {
    super(403, "https://memoria.local/errors/forbidden", "Forbidden", detail);
  }
}

export class NotFoundError extends ApiError {
  constructor(detail = "Resource not found") {
    super(404, "https://memoria.local/errors/not-found", "Not Found", detail);
  }
}

export class ConflictError extends ApiError {
  constructor(detail: string, extensions?: Record<string, unknown>) {
    super(
      409,
      "https://memoria.local/errors/conflict",
      "Conflict",
      detail,
      extensions,
    );
  }
}

export class VersionMismatchError extends ConflictError {
  constructor(expectedVersion: number, actualVersion: number) {
    super("Version mismatch - resource was modified by another request", {
      expectedVersion,
      actualVersion,
    });
  }
}

export class UnprocessableEntityError extends ApiError {
  constructor(detail?: string) {
    super(
      422,
      "https://memoria.local/errors/unprocessable-entity",
      "Unprocessable Entity",
      detail,
    );
  }
}

export class TooManyRequestsError extends ApiError {
  constructor(detail = "Rate limit exceeded", retryAfter?: number) {
    super(
      429,
      "https://memoria.local/errors/too-many-requests",
      "Too Many Requests",
      detail,
      {
        retryAfter,
      },
    );
  }
}

export class InternalServerError extends ApiError {
  constructor(detail = "An unexpected error occurred") {
    super(
      500,
      "https://memoria.local/errors/internal-server-error",
      "Internal Server Error",
      detail,
    );
  }
}

export class ServiceUnavailableError extends ApiError {
  constructor(detail = "This service is temporarily unavailable") {
    super(
      503,
      "https://memoria.local/errors/service-unavailable",
      "Service Unavailable",
      detail,
    );
  }
}

/**
 * Convert Zod errors to ValidationError
 */
export function fromZodError(error: ZodError): ValidationError {
  const errors: ValidationErrorDetail[] = error.issues.map((err) => ({
    field: err.path.join("."),
    message: err.message,
    code: err.code,
  }));

  return new ValidationError("Request validation failed", errors);
}

/**
 * Convenience factory functions for common errors
 * Convert unknown errors to the public problem-details contract.
 */

/**
 * Creates a BadRequestError for invalid client requests
 *
 * @param detail - Optional detailed error message
 * @returns A BadRequestError instance
 * @example
 * ```typescript
 * throw badRequestError('Invalid canvas ID format');
 * ```
 */
export function badRequestError(detail?: string): BadRequestError {
  return new BadRequestError(detail);
}

/**
 * Creates a NotFoundError for missing resources
 *
 * @param resource - The type of resource that wasn't found (e.g., 'Canvas', 'User')
 * @param id - Optional ID of the resource
 * @returns A NotFoundError instance
 * @example
 * ```typescript
 * throw notFoundError('Canvas', canvasId);
 * // Error message: "Canvas with id abc123 was not found."
 * ```
 */
export function notFoundError(resource: string, id?: string): NotFoundError {
  const detail = id ? `${resource} with id ${id} was not found.` : resource;
  return new NotFoundError(detail);
}

/**
 * Creates an UnauthorizedError for authentication failures
 *
 * @param detail - Optional detailed error message
 * @returns An UnauthorizedError instance
 * @example
 * ```typescript
 * throw unauthorizedError('Invalid session token');
 * ```
 */
export function unauthorizedError(detail?: string): UnauthorizedError {
  return new UnauthorizedError(detail);
}

/**
 * Creates a ForbiddenError for authorization failures
 *
 * @param detail - Optional detailed error message
 * @returns A ForbiddenError instance
 * @example
 * ```typescript
 * throw forbiddenError('You do not have permission to delete this canvas');
 * ```
 */
export function forbiddenError(detail?: string): ForbiddenError {
  return new ForbiddenError(detail);
}

/**
 * Creates a ConflictError for resource conflicts
 *
 * @param detail - Detailed error message
 * @returns A ConflictError instance
 * @example
 * ```typescript
 * throw conflictError('Email already exists');
 * ```
 */
export function conflictError(detail: string): ConflictError {
  return new ConflictError(detail);
}

/**
 * Creates a ValidationError from a field error map
 *
 * @param errors - Map of field names to error messages
 * @returns A ValidationError instance with all field errors
 * @example
 * ```typescript
 * throw validationError({
 *   email: ['Invalid email format', 'Email is required'],
 *   password: ['Password too short']
 * });
 * ```
 */
export function validationError(
  errors: Record<string, string[]>,
): ValidationError {
  const errorDetails: ValidationErrorDetail[] = [];
  for (const [field, messages] of Object.entries(errors)) {
    for (const message of messages) {
      errorDetails.push({ field, message });
    }
  }
  return new ValidationError(
    "One or more validation errors occurred.",
    errorDetails,
  );
}

/**
 * Creates a VersionMismatchError for optimistic concurrency control conflicts
 *
 * @param expectedVersion - The version number that was expected
 * @param actualVersion - The actual current version number
 * @returns A VersionMismatchError instance
 * @example
 * ```typescript
 * if (item.version !== requestedVersion) {
 *   throw versionMismatchError(requestedVersion, item.version);
 * }
 * ```
 */
export function versionMismatchError(
  expectedVersion: number,
  actualVersion: number,
): VersionMismatchError {
  return new VersionMismatchError(expectedVersion, actualVersion);
}

/**
 * Problem factory functions (for factory pattern users)
 */
export function createProblem(
  status: number,
  title: string,
  detail?: string,
  type?: string,
  additional?: Record<string, unknown>,
): ProblemDetail {
  return {
    type: type || `https://memoria.local/errors/${status}`,
    title,
    status,
    detail,
    ...additional,
  };
}

export function createValidationProblem(
  errors: ValidationErrorDetail[],
  detail = "One or more validation errors occurred",
): ProblemDetail {
  return {
    type: "https://memoria.local/errors/validation",
    title: "Validation Error",
    status: 400,
    detail,
    errors,
  };
}

/**
 * Problems object for convenient factory creation
 */
export const Problems = {
  BadRequest: (detail?: string) =>
    createProblem(400, "Bad Request", detail || "Invalid request"),

  Unauthorized: (detail?: string) =>
    createProblem(
      401,
      "Unauthorized",
      detail || "Authentication required",
      "https://memoria.local/errors/unauthorized",
    ),

  Forbidden: (detail?: string) =>
    createProblem(
      403,
      "Forbidden",
      detail || "You do not have permission to access this resource",
      "https://memoria.local/errors/forbidden",
    ),

  NotFound: (detail?: string) =>
    createProblem(
      404,
      "Not Found",
      detail || "Resource not found",
      "https://memoria.local/errors/not-found",
    ),

  Conflict: (detail?: string) =>
    createProblem(
      409,
      "Conflict",
      detail,
      "https://memoria.local/errors/conflict",
    ),

  UnprocessableEntity: (detail?: string) =>
    createProblem(
      422,
      "Unprocessable Entity",
      detail,
      "https://memoria.local/errors/unprocessable-entity",
    ),

  TooManyRequests: (detail?: string, retryAfter?: number) =>
    createProblem(
      429,
      "Too Many Requests",
      detail || "Rate limit exceeded",
      "https://memoria.local/errors/too-many-requests",
      { retryAfter },
    ),

  InternalServerError: (detail?: string) =>
    createProblem(
      500,
      "Internal Server Error",
      detail || "An unexpected error occurred",
      "https://memoria.local/errors/internal-server-error",
    ),

  ServiceUnavailable: (detail?: string) =>
    createProblem(
      503,
      "Service Unavailable",
      detail,
      "https://memoria.local/errors/service-unavailable",
    ),
} as const;

/**
 * NextResponse error handler (for Next.js API routes)
 */
function captureServerError(error: unknown, requestId: string | undefined) {
  Sentry.withScope((scope) => {
    if (requestId) scope.setTag("request_id", requestId);
    Sentry.captureException(error);
  });
}

/** The text a client may see for an unexpected (non-ApiError) failure. */
export function internalErrorMessage(error: unknown): string {
  return process.env.NODE_ENV === "development" && error instanceof Error
    ? error.message
    : "An unexpected error occurred.";
}

/**
 * Log and report a server failure that a handler turns into its own response
 * format instead of going through errorResponse (for example JSON-RPC).
 */
export function reportServerError(error: unknown, instance?: string): void {
  const requestId = getRequestId();
  logger.error({ error, instance, requestId }, "API Error");
  captureServerError(error, requestId);
}

export function errorResponse(
  error: unknown,
  instance?: string,
): NextResponse<ProblemDetail> {
  let safeInstance = instance;
  const requestId = getRequestId();
  if (instance) {
    try {
      safeInstance = new URL(instance, "http://localhost").pathname;
    } catch {
      safeInstance = undefined;
    }
  }
  logger.error(
    {
      error,
      // Share, embed and invitation addresses carry their token in the path.
      instance: safeInstance && redactTokenPath(safeInstance),
      requestId,
    },
    "API Error",
  );

  if (error instanceof ApiError) {
    // A 5xx ApiError is a server failure (a broken response contract, an
    // unavailable dependency), so it is reported like any other. 4xx errors
    // describe the caller's request and are not.
    if (error.status >= 500) captureServerError(error, requestId);
    const problemDetail = { ...error.toProblemDetail(safeInstance), requestId };
    return NextResponse.json(problemDetail, {
      status: error.status,
      headers: {
        "Content-Type": "application/problem+json",
        ...(requestId ? { "x-request-id": requestId } : {}),
      },
    });
  }

  if (error instanceof ZodError) {
    const validationErr = fromZodError(error);
    const problemDetail = {
      ...validationErr.toProblemDetail(safeInstance),
      requestId,
    };
    return NextResponse.json(problemDetail, {
      status: 400,
      headers: {
        "Content-Type": "application/problem+json",
        ...(requestId ? { "x-request-id": requestId } : {}),
      },
    });
  }

  // Generic error handler - don't leak details in production
  const problemDetail: ProblemDetail = {
    type: "https://memoria.local/errors/internal-server-error",
    title: "Internal Server Error",
    status: 500,
    detail:
      process.env.NODE_ENV === "development"
        ? (error as Error).message
        : "An unexpected error occurred.",
    instance: safeInstance,
    requestId,
  };

  captureServerError(error, requestId);

  return NextResponse.json(problemDetail, {
    status: 500,
    headers: {
      "Content-Type": "application/problem+json",
      ...(requestId ? { "x-request-id": requestId } : {}),
    },
  });
}

/**
 * Generic Response error handler (for middleware or non-Next.js contexts)
 */
export function problemToResponse(problem: ProblemDetail): Response {
  return new Response(JSON.stringify(problem), {
    status: problem.status,
    headers: {
      "Content-Type": "application/problem+json",
    },
  });
}

/**
 * Handle API errors (backward compatibility alias)
 */
export const handleApiError = errorResponse;
