import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { AppError, installErrorHandler } from "../../src/lib/errors.js";

describe("HTTP error contract", () => {
  it("serializes domain errors consistently", async () => {
    const app = Fastify();
    installErrorHandler(app);
    app.get("/conflict", async () => { throw new AppError(409, "CONFLICT", "Already exists", { field: "username" }); });
    const response = await app.inject({ method: "GET", url: "/conflict" });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({ code: "CONFLICT", message: "Already exists", details: { field: "username" } });
    await app.close();
  });

  it("serializes Zod failures without leaking internals", async () => {
    const app = Fastify();
    installErrorHandler(app);
    app.post("/validate", async (request) => z.object({ id: z.string().uuid() }).parse(request.body));
    const response = await app.inject({ method: "POST", url: "/validate", payload: { id: "bad" } });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ code: "VALIDATION_ERROR", message: "Request validation failed" });
    await app.close();
  });

  it("uses the same public shape for unknown routes", async () => {
    const app = Fastify();
    installErrorHandler(app);
    const response = await app.inject({ method: "GET", url: "/missing" });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ code: "NOT_FOUND", message: "Route not found" });
    await app.close();
  });
});
