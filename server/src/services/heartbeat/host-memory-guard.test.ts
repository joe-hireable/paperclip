import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { getAvailableMemoryMb, assertHostMemoryHeadroom, readMemoryGuardConfig } from "./host-memory-guard.js";

describe("host-memory-guard", () => {
  const originalEnv = process.env.PAPERCLIP_MIN_AVAILABLE_MEMORY_MB;

  afterEach(() => {
    if (originalEnv === undefined) {
      delete process.env.PAPERCLIP_MIN_AVAILABLE_MEMORY_MB;
    } else {
      process.env.PAPERCLIP_MIN_AVAILABLE_MEMORY_MB = originalEnv;
    }
  });

  describe("readMemoryGuardConfig", () => {
    it("returns null when env is not set", () => {
      delete process.env.PAPERCLIP_MIN_AVAILABLE_MEMORY_MB;
      expect(readMemoryGuardConfig()).toBeNull();
    });

    it("returns config when env is a valid number", () => {
      process.env.PAPERCLIP_MIN_AVAILABLE_MEMORY_MB = "2048";
      expect(readMemoryGuardConfig()).toEqual({ minFreeMemoryMb: 2048 });
    });

    it("returns null when env is not a valid number", () => {
      process.env.PAPERCLIP_MIN_AVAILABLE_MEMORY_MB = "not-a-number";
      expect(readMemoryGuardConfig()).toBeNull();
    });

    it("returns null when env is zero", () => {
      process.env.PAPERCLIP_MIN_AVAILABLE_MEMORY_MB = "0";
      expect(readMemoryGuardConfig()).toBeNull();
    });
  });

  describe("getAvailableMemoryMb", () => {
    it("returns a positive number", () => {
      const mb = getAvailableMemoryMb();
      expect(mb).toBeGreaterThan(0);
    });
  });

  describe("assertHostMemoryHeadroom", () => {
    it("returns true when guard is disabled (no env)", () => {
      delete process.env.PAPERCLIP_MIN_AVAILABLE_MEMORY_MB;
      const logger = { warn: vi.fn() };
      expect(assertHostMemoryHeadroom(logger)).toBe(true);
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("returns true when enough memory is available", () => {
      process.env.PAPERCLIP_MIN_AVAILABLE_MEMORY_MB = "1";
      const logger = { warn: vi.fn() };
      expect(assertHostMemoryHeadroom(logger)).toBe(true);
    });

    it("returns false and logs when memory is below threshold", () => {
      process.env.PAPERCLIP_MIN_AVAILABLE_MEMORY_MB = "999999999";
      const logger = { warn: vi.fn() };
      expect(assertHostMemoryHeadroom(logger)).toBe(false);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ thresholdMb: 999999999 }),
        expect.stringContaining("host memory below threshold"),
      );
    });
  });
});
