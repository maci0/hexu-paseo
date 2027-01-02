import { describe, expect, it } from "vitest";
import { safeMemoryUsage, serializeCrashError } from "./crash-error.js";

describe("serializeCrashError", () => {
  it("extracts structured fields from Error with empty message", () => {
    const err = Object.assign(new Error(""), {
      code: "EPIPE",
      errno: -32,
      syscall: "write",
      clientId: "plugin:subscriptions",
    });
    const serialized = serializeCrashError(err);
    expect(serialized.type).toBe("Error");
    expect(serialized.message).toBe("");
    expect(serialized.code).toBe("EPIPE");
    expect(serialized.errno).toBe(-32);
    expect(serialized.syscall).toBe("write");
    expect(serialized.stringValue).toBe("Error");
    expect(serialized.details).toMatchObject({ clientId: "plugin:subscriptions" });
    expect(serialized.ownKeys).toContain("code");
  });

  it("serializes RangeError with nested cause and redacts secret properties", () => {
    const rootCause = new TypeError("socket closed");
    const err = new RangeError("Out of memory allocating span", { cause: rootCause });
    Object.assign(err, { token: "super-secret", framesPending: 4 });

    const serialized = serializeCrashError(err);
    expect(serialized.type).toBe("RangeError");
    expect(serialized.message).toBe("Out of memory allocating span");
    expect(serialized.details).toEqual({ framesPending: 4 });
    expect(serialized.cause).toMatchObject({
      type: "TypeError",
      message: "socket closed",
    });
  });

  it("handles circular references, throwing getters, and primitive rejections", () => {
    const circular: Record<string, unknown> = { name: "CustomError", message: "boom" };
    circular.cause = circular;
    Object.defineProperty(circular, "badGetter", {
      enumerable: true,
      get() {
        throw new Error("getter exploded");
      },
    });

    const serialized = serializeCrashError(circular);
    expect(serialized.type).toBe("CustomError");
    expect(serialized.message).toBe("boom");
    expect(serialized.cause).toEqual({ type: "CircularError", message: "[Circular]" });

    expect(serializeCrashError("plain string")).toEqual({
      type: "string",
      message: "plain string",
      stringValue: "plain string",
    });
    expect(serializeCrashError(null)).toEqual({
      type: "Null",
      message: "null",
      stringValue: "null",
    });
    expect(serializeCrashError(undefined)).toEqual({
      type: "Undefined",
      message: "undefined",
      stringValue: "undefined",
    });
  });

  it("returns finite memory usage metrics when available", () => {
    const mem = safeMemoryUsage();
    expect(mem).toBeDefined();
    expect(typeof mem?.rss).toBe("number");
  });
});
