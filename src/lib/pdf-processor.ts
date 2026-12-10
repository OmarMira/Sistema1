import { type ParsedPDFResult, type ParseOptions, parsePDF } from './pdf-parser';

export function parsePDFAsync(
  buffer: Buffer,
  options?: ParseOptions,
): Promise<ParsedPDFResult> {
  // PDF/DB/AI orchestration stays in-thread; profile regex matching alone uses
  // bounded workers with bundled, application-owned JS (no runtime .ts path).
  return parsePDF(buffer, options);
}
