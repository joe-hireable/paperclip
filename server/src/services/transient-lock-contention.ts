export const DEADLOCK_DETECTED_CODE = "40P01";
export const LOCK_NOT_AVAILABLE_CODE = "55P03";

export function postgresErrorCode(error: unknown): string | null {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current; depth += 1) {
    if (typeof current === "object" && current !== null && "code" in current) {
      const code = (current as { code?: unknown }).code;
      if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) return code;
    }
    current = typeof current === "object" && current !== null && "cause" in current
      ? (current as { cause?: unknown }).cause
      : null;
  }
  return null;
}

function isTransientLockContention(error: unknown): boolean {
  const code = postgresErrorCode(error);
  return code === DEADLOCK_DETECTED_CODE || code === LOCK_NOT_AVAILABLE_CODE;
}

export async function retryTransientLockContention<T>(write: () => Promise<T>, attempts = 3): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await write();
    } catch (error) {
      if (attempt >= attempts || !isTransientLockContention(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 50 * attempt + Math.floor(Math.random() * 50)));
    }
  }
}

export async function retryDeadlockVictim<T>(transaction: (attempt: number) => Promise<T>, attempts = 3): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await transaction(attempt);
    } catch (error) {
      if (attempt >= attempts || postgresErrorCode(error) !== DEADLOCK_DETECTED_CODE) throw error;
      await new Promise((resolve) => setTimeout(resolve, 50 * attempt + Math.floor(Math.random() * 50)));
    }
  }
}
