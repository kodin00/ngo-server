import type { FastifyInstance } from "fastify";
import { ZodError } from "zod";

export class AppError extends Error {
  constructor(public readonly statusCode: number, public readonly code: string, message: string, public readonly details?: unknown) {
    super(message);
  }
}

export function installErrorHandler(app: FastifyInstance) {
  app.setErrorHandler((error, request, reply) => {
    const normalized = error instanceof Error ? error : new Error(String(error));
    if (error instanceof AppError) {
      return reply.status(error.statusCode).send({ code: error.code, message: error.message, ...(error.details === undefined ? {} : { details: error.details }) });
    }
    if (error instanceof ZodError) {
      return reply.status(400).send({ code: "VALIDATION_ERROR", message: "Request validation failed", details: error.flatten() });
    }
    const fastifyError = normalized as typeof normalized & { statusCode?: number; code?: string; validation?: unknown };
    if (fastifyError.validation || fastifyError.statusCode === 400) {
      return reply.status(400).send({ code: "VALIDATION_ERROR", message: normalized.message, details: fastifyError.validation });
    }
    request.log.error(normalized);
    return reply.status(fastifyError.statusCode && fastifyError.statusCode < 500 ? fastifyError.statusCode : 500).send({
      code: fastifyError.code ?? "INTERNAL_ERROR",
      message: fastifyError.statusCode && fastifyError.statusCode < 500 ? normalized.message : "An unexpected error occurred",
    });
  });
  app.setNotFoundHandler((_request, reply) => reply.status(404).send({ code: "NOT_FOUND", message: "Route not found" }));
}
