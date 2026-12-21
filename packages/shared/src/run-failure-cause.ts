const GENERIC_RUN_FAILURE_LINE_RE =
  /^(?:ACP agent reported a terminal [a-z_]+ failure\.|The model provider reported an error\.|Claude Agent encountered an internal error\.)$/i;

function firstNonEmptyLine(value: string | null | undefined): string | null {
  if (!value) return null;
  const line = value.split(/\r?\n/).map((chunk) => chunk.trim()).find(Boolean);
  return line ?? null;
}

export function runFailureMessage(run: {
  errorCode?: string | null;
  error?: string | null;
  stderrExcerpt?: string | null;
}): string | null {
  return run.error ?? null;
}

export function runFailureSummaryLine(run: {
  errorCode?: string | null;
  error?: string | null;
  stderrExcerpt?: string | null;
}): string | null {
  const message = runFailureMessage(run);
  if (message) {
    const lines = message
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    if (lines.length > 0) {
      return lines.find((line) => !GENERIC_RUN_FAILURE_LINE_RE.test(line)) ?? lines[0]!;
    }
  }
  return firstNonEmptyLine(run.stderrExcerpt);
}
