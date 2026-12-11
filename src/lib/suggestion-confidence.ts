/** Confidence received from a suggestion is a measurement, not a label-to-score guess. */
export function readSuggestionConfidence(raw: unknown): {
  score: number | null;
  automaticEligible: boolean;
} {
  const unavailable = { score: null, automaticEligible: false };
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw >= 0 && raw <= 1
      ? { score: raw, automaticEligible: true } : unavailable;
  }
  if (typeof raw !== 'string') return unavailable;
  const text = raw.trim();
  // A percent sign makes the unit explicit. Repaired formatting stays advisory:
  // it must never introduce automatic decisions previously rejected by the API.
  const percent = /^(\d+(?:\.\d+)?)\s*%$/.exec(text);
  if (percent) {
    const value = Number(percent[1]);
    return Number.isFinite(value) && value <= 100
      ? { score: value / 100, automaticEligible: false } : unavailable;
  }
  if (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(text)) {
    return readSuggestionConfidence(Number(text));
  }
  // No invented percentage for "high", "alta", booleans, missing values or
  // unmarked 0-100 numbers. A genuine numeric zero remains a valid zero.
  return unavailable;
}
