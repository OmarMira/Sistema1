import { logger } from '@/lib/logger';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import path from 'path';
import { pathToFileURL } from 'url';
import { db } from './db';
import { civilDateFromParts } from './accounting/civil-date';
import { containsStatementInstruction } from './guardrails';
import { BankProfileRegexError } from './security/bank-profile-regex';
import { prepareProfileMatching, type ProfileMatcher } from './security/bank-profile-parse';
import {
  getAllActiveProfiles,
  BankProfileTyped,
} from './bank-profile-service';

// Force pdfjs-dist to use standard in-thread fake worker mode in Node/Bun to prevent worker thread loader crashes
if (typeof window === 'undefined') {
  try {
    const workerPath = pathToFileURL(
      path.join(process.cwd(), 'node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs'),
    ).href;
    pdfjs.GlobalWorkerOptions.workerSrc = workerPath;
  } catch (err) {
    pdfjs.GlobalWorkerOptions.workerSrc = '';
  }
} else {
  pdfjs.GlobalWorkerOptions.workerSrc = '';
}

// ========== TYPES ==========
export interface ParsedTransaction {
  date: Date;
  description: string;
  amount: number;
  reference?: string;
  originalDateStr?: string;
}

export interface ParseOptions {
  fileName?: string;
  companyId?: string;
  userId?: string;
  /** Server-resolved only; never construct directly from a client payload. */
  approvedProfile?: BankProfileTyped;
  /** Cancels isolated matching when the caller supplies a request signal. */
  signal?: AbortSignal;
}

export interface ParsedPDFResult {
  transactions: ParsedTransaction[];
  bankName?: string;
  accountNo?: string;
  openingBalance?: number;
  closingBalance?: number;
  startDate?: Date;
  endDate?: Date;
  accountHolder?: string;
  mathValid?: boolean;
  mismatch?: number;
  requiresProfileApproval?: boolean;
  suspiciousInstruction?: boolean;
  profilePreview?: {
    profile: BankProfileTyped;
    transactionCount: number;
    openingBalance: number;
    closingBalance: number;
    inflows: number;
    outflows: number;
    mathValid: boolean;
    mismatch: number;
  };
  warnings: string[];
}

interface PdfElement {
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
  page: number;
}

interface LineOfElements {
  y: number;
  text: string;
  elements: PdfElement[];
}

interface ColumnCluster {
  centerX: number;
  rightX: number;
  elements: PdfElement[];
}

// ========== CONFIGURATION ==========
const CLUSTER_TOLERANCE_PX = 15; // Grouping horizontal coordinate deviation
const CURRENCY_REGEX = /(?:^|\s)(-?\$?\s*\(?\d+(?:,\d{3})*(?:\.\d{2})?\)?-?)\s*$/;
const DATE_REGEX =
  /\b(\d{1,2}[/\-.]\d{1,2}[/\-.]\d{2,4}|\d{4}-\d{1,2}-\d{1,2}|\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{2,4}|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{1,2}|\d{1,2}[/-]\d{1,2})\b/i;

// Agnostic keywords to detect transaction sections
const COLUMN_KEYWORDS = {
  date: ['date', 'fecha', 'datum', 'data'],
  description: ['description', 'descripcion', 'desc', 'detail', 'detalle', 'memo'],
  amount: ['amount', 'monto', 'importe', 'balance'],
  debit: ['debit', 'debito', 'withdrawal', 'retiro', 'cargo', 'charge', 'checks', 'cheques'],
  credit: ['credit', 'credito', 'deposit', 'deposito', 'abono', 'payment', 'pagos'],
};

// ========== CLUSTERING ==========
function clusterByXCoordinate(elements: PdfElement[]): ColumnCluster[] {
  const clusters: ColumnCluster[] = [];

  for (const element of elements) {
    let foundCluster = false;

    for (const cluster of clusters) {
      // Cluster right X edge to align right-aligned amount columns
      const distance = Math.abs(element.x + element.width - cluster.rightX);
      if (distance <= CLUSTER_TOLERANCE_PX) {
        cluster.elements.push(element);
        cluster.centerX =
          cluster.elements.reduce((sum, el) => sum + el.x, 0) / cluster.elements.length;
        cluster.rightX =
          cluster.elements.reduce((sum, el) => sum + (el.x + el.width), 0) /
          cluster.elements.length;
        foundCluster = true;
        break;
      }
    }

    if (!foundCluster) {
      clusters.push({
        centerX: element.x,
        rightX: element.x + element.width,
        elements: [element],
      });
    }
  }

  return clusters.sort((a, b) => a.centerX - b.centerX);
}

function clusterDatesByXCoordinate(elements: PdfElement[]): ColumnCluster[] {
  const clusters: ColumnCluster[] = [];

  for (const element of elements) {
    let foundCluster = false;

    for (const cluster of clusters) {
      const distance = Math.abs(element.x - cluster.centerX);
      if (distance <= CLUSTER_TOLERANCE_PX) {
        cluster.elements.push(element);
        cluster.centerX =
          cluster.elements.reduce((sum, el) => sum + el.x, 0) / cluster.elements.length;
        cluster.rightX =
          cluster.elements.reduce((sum, el) => sum + (el.x + el.width), 0) /
          cluster.elements.length;
        foundCluster = true;
        break;
      }
    }

    if (!foundCluster) {
      clusters.push({
        centerX: element.x,
        rightX: element.x + element.width,
        elements: [element],
      });
    }
  }

  return clusters.sort((a, b) => a.centerX - b.centerX);
}

// ========== TOPOLOGY DETECTION ==========
function detectLayoutTopology(clusters: ColumnCluster[]): {
  type: 'SINGLE_AMOUNT_COLUMN' | 'DUAL_AMOUNT_COLUMN';
  debitCluster?: ColumnCluster;
  creditCluster?: ColumnCluster;
  amountCluster?: ColumnCluster;
} {
  const validClusters = clusters.filter((c) => c.elements.length >= 2);

  if (validClusters.length >= 2) {
    return {
      type: 'DUAL_AMOUNT_COLUMN',
      debitCluster: validClusters[0],
      creditCluster: validClusters[1],
    };
  }

  return {
    type: 'SINGLE_AMOUNT_COLUMN',
    amountCluster: validClusters[0] || (clusters.length > 0 ? clusters[0] : undefined),
  };
}

// ========== YEAR RECONSTRUCTION ==========
const PDF_MONTH_NAMES = [
  'jan',
  'feb',
  'mar',
  'apr',
  'may',
  'jun',
  'jul',
  'aug',
  'sep',
  'oct',
  'nov',
  'dec',
];

/**
 * Extracts the civil month (0-based) and day from a year-less date string
 * ("01/10", "01-10", "Jan 5") WITHOUT touching the Date local getters, so the
 * result is timezone-independent. Returns null for unrecognized shapes.
 */
function extractMonthDay(dateStr: string): { month: number; day: number } | null {
  const slash = dateStr.trim().match(/^(\d{1,2})[/\-.](\d{1,2})$/);
  if (slash) {
    const a = Number(slash[1]);
    const b = Number(slash[2]);
    // If the second part > 12 it must be DD/MM, otherwise MM/DD.
    if (b > 12) return { month: b - 1, day: a };
    return { month: a - 1, day: b };
  }
  const text = dateStr.trim().match(/^([a-zA-Z]+)\s+(\d{1,2}),?$/);
  if (text) {
    const idx = PDF_MONTH_NAMES.indexOf(text[1]!.toLowerCase().slice(0, 3));
    if (idx !== -1) return { month: idx, day: Number(text[2]) };
  }
  return null;
}

function reconstructTransactionDates(
  rawTransactions: Array<{
    dateStr: string;
    description: string;
    amount: number;
    reference?: string;
  }>,
  startDate: Date,
  endDate: Date,
): ParsedTransaction[] {
  const result: ParsedTransaction[] = [];
  let currentYear = startDate.getUTCFullYear();
  let lastMonth = startDate.getUTCMonth();

  for (const raw of rawTransactions) {
    const parsedDate = parseDateString(raw.dateStr);
    if (!parsedDate) continue;

    let transactionDate: Date;
    const dateParts = raw.dateStr.split(/[/\-.]/);
    const hasYear = dateParts.length === 3 || /[A-Za-z]+\s+\d{1,2},?\s+\d{4}/.test(raw.dateStr);

    if (hasYear) {
      transactionDate = parsedDate;
    } else {
      const monthDay =
        extractMonthDay(raw.dateStr) ?? { month: parsedDate.getUTCMonth(), day: parsedDate.getUTCDate() };
      const month = monthDay.month;
      const day = monthDay.day;

      // Rollover detection (Dec -> Jan transition)
      if (month < lastMonth && lastMonth === 11 && month === 0) {
        currentYear++;
      }
      lastMonth = month;
      const builtDate = civilDateFromParts(currentYear, month + 1, day);
      if (!builtDate) continue;
      transactionDate = builtDate;
    }

    result.push({
      date: transactionDate,
      description: raw.description,
      amount: raw.amount,
      reference: raw.reference,
    });
  }

  return result;
}

// ========== MATHEMATICAL VALIDATION ==========
function validateMathematicalConsistency(
  openingBalance: number,
  closingBalance: number,
  transactions: ParsedTransaction[],
): { valid: boolean; difference: number } {
  const credits = transactions.filter((t) => t.amount > 0).reduce((sum, t) => sum + t.amount, 0);
  const debits = Math.abs(
    transactions.filter((t) => t.amount < 0).reduce((sum, t) => sum + t.amount, 0),
  );

  const calculatedClosing = openingBalance + credits - debits;
  const difference = Math.abs(calculatedClosing - closingBalance);

  return {
    valid: difference < 0.01,
    difference,
  };
}

// ========== PROFILE-GUIDED PARSER SUPPORT ==========
function parseAmountWithProfileFormat(
  val: string,
  format: { decimalSeparator: string; thousandsSeparator: string },
): number {
  let cleaned = val.replace(/[^0-9.,()+\\-]/g, '');

  let isNegative = false;
  if (cleaned.startsWith('(') && cleaned.endsWith(')')) {
    isNegative = true;
    cleaned = cleaned.slice(1, -1);
  } else if (cleaned.startsWith('-') || cleaned.endsWith('-')) {
    isNegative = true;
    cleaned = cleaned.replace(/-/g, '');
  }

  const { decimalSeparator, thousandsSeparator } = format;
  if (thousandsSeparator) {
    cleaned = cleaned.split(thousandsSeparator).join('');
  }
  if (decimalSeparator && decimalSeparator !== '.') {
    cleaned = cleaned.split(decimalSeparator).join('.');
  }

  const num = parseFloat(cleaned);
  if (isNaN(num)) return 0;
  return isNegative ? -num : num;
}

function parsePDFWithProfile(
  linesOfElements: LineOfElements[],
  pageWidth: number,
  profile: BankProfileTyped,
  matcher: ProfileMatcher,
): ParsedTransaction[] {
  const transactions: ParsedTransaction[] = [];
  const rules = profile.config.rules;
  const anchorRegex = matcher(rules.anchor.regex);
  const anchorRange = rules.anchor.columnRange;
  const descRange = rules.columns.description;
  const layoutType = profile.config.layoutType;
  const PROFILE_CURRENCY_REGEX = /^-?\$?\s*\(?\d+(?:[.,]\d+)*\)?-?$/;

  const continuationRegexes = (rules.continuationMarkers || []).map((m) => matcher(m, 'i'));
  const sectionContRegex = rules.sectionContinuationRegex
    ? matcher(rules.sectionContinuationRegex, 'i')
    : null;
  const totalRegexes = (rules.totalLinePatterns || []).map((p) => matcher(p, 'i'));

  for (const line of linesOfElements) {
    const lineText = line.text.trim();
    if (!lineText) continue;

    // Check stopSectionRegex
    if (rules.stopSectionRegex) {
      if (matcher(rules.stopSectionRegex, 'i').test(line.text)) {
        break; // Detener parsing
      }
    }

    // Ignore continuation markers & headers
    const isContinuation =
      continuationRegexes.some((r) => r.test(lineText)) ||
      (sectionContRegex && sectionContRegex.test(lineText));
    if (isContinuation) {
      continue;
    }

    // Ignore total lines
    const isTotal = totalRegexes.some((r) => r.test(lineText));
    if (isTotal) {
      continue;
    }

    // Find anchor date element
    const dateEl = line.elements.find((el) => {
      const relX = el.x / pageWidth;
      const textClean = el.text.trim();
      const match = relX >= anchorRange[0] && relX <= anchorRange[1] && anchorRegex.test(textClean);
      return match;
    });

    if (!dateEl) {
      continue;
    }

    // Find amount element
    let amount = 0;
    let amountEl: PdfElement | undefined;

    if (layoutType === 'SINGLE_AMOUNT_COLUMN' && rules.columns.amount) {
      const amountRange = rules.columns.amount;
      amountEl = line.elements.find((el) => {
        const relX = (el.x + el.width) / pageWidth;
        const textClean = el.text.trim();
        const match =
          relX >= amountRange[0] &&
          relX <= amountRange[1] &&
          PROFILE_CURRENCY_REGEX.test(textClean) &&
          !anchorRegex.test(textClean);
        return match;
      });

      if (amountEl) {
        amount = parseAmountWithProfileFormat(amountEl.text.trim(), profile.config.numberFormat);
      }
    } else if (layoutType === 'DUAL_AMOUNT_COLUMN') {
      const debitRange = rules.columns.debit;
      const creditRange = rules.columns.credit;

      const debitEl = debitRange
        ? line.elements.find((el) => {
            const relX = (el.x + el.width) / pageWidth;
            const textClean = el.text.trim();
            const match =
              relX >= debitRange[0] &&
              relX <= debitRange[1] &&
              PROFILE_CURRENCY_REGEX.test(textClean) &&
              !anchorRegex.test(textClean);
            return match;
          })
        : null;

      const creditEl = creditRange
        ? line.elements.find((el) => {
            const relX = (el.x + el.width) / pageWidth;
            const textClean = el.text.trim();
            const match =
              relX >= creditRange[0] &&
              relX <= creditRange[1] &&
              PROFILE_CURRENCY_REGEX.test(textClean) &&
              !anchorRegex.test(textClean);
            return match;
          })
        : null;

      if (debitEl) {
        amount = -Math.abs(
          parseAmountWithProfileFormat(debitEl.text.trim(), profile.config.numberFormat),
        );
        amountEl = debitEl;
      } else if (creditEl) {
        amount = Math.abs(
          parseAmountWithProfileFormat(creditEl.text.trim(), profile.config.numberFormat),
        );
        amountEl = creditEl;
      }
    }

    if (!amountEl) {
      continue;
    }

    // Extract description elements (between date and amount or in the description column)
    const descElements = line.elements.filter((el) => {
      const relX = el.x / pageWidth;
      const textClean = el.text.trim();
      if (textClean === dateEl.text.trim() || textClean === amountEl!.text.trim()) return false;
      return relX >= descRange[0] && relX <= descRange[1];
    });

    const description = descElements
      .sort((a, b) => a.x - b.x)
      .map((el) => el.text)
      .join(' ')
      .trim()
      .replace(/^[-_\s:.]+|[-_\s:.]+$/g, '')
      .trim();

    if (description.length > 1) {
      let reference: string | undefined;
      const zelleMatch = description.match(/Conf#\s*([a-zA-Z0-9]+)/i);
      const achMatch = description.match(/ID:\s*([a-zA-Z0-9]+)/i);
      if (zelleMatch) {
        reference = zelleMatch[1];
      } else if (achMatch) {
        reference = achMatch[1];
      }

      const rawDateStr = dateEl.text.trim();
      const dateVal = parseDateString(rawDateStr);
      if (dateVal) {
        transactions.push({
          date: dateVal,
          description,
          amount,
          reference,
          originalDateStr: rawDateStr,
        });
      }
    }
  }

  return transactions;
}

function extractMetadataWithProfile(fullText: string, profile: BankProfileTyped, matcher: ProfileMatcher) {
  let accountNo: string | undefined;
  let openingBalance = 0;
  let closingBalance = 0;

  const meta = profile.config.rules.metadata;

  for (const rule of meta.accountNumber || []) {
    const match = matcher(rule.regex, 'i').exec(fullText);
    if (match && match[rule.captureGroup]) {
      accountNo = match[rule.captureGroup]!.trim().replace(/\s+/g, ' ');
      break;
    }
  }

  for (const rule of meta.initialBalance || []) {
    const match = matcher(rule.regex, 'i').exec(fullText);
    if (match && match[rule.captureGroup]) {
      openingBalance = parseAmountWithProfileFormat(
        match[rule.captureGroup]!.trim(),
        profile.config.numberFormat,
      );
      break;
    }
  }

  for (const rule of meta.finalBalance || []) {
    const match = matcher(rule.regex, 'i').exec(fullText);
    if (match && match[rule.captureGroup]) {
      closingBalance = parseAmountWithProfileFormat(
        match[rule.captureGroup]!.trim(),
        profile.config.numberFormat,
      );
      break;
    }
  }

  return { accountNo, openingBalance, closingBalance };
}

interface ProfileParseResult {
  transactions: ParsedTransaction[];
  accountNo?: string;
  openingBalance: number;
  closingBalance: number;
  mathValid: boolean;
  mismatch: number;
  warnings: string[];
}

async function runParseWithProfile(
  linesOfElements: LineOfElements[],
  pageWidth: number,
  fullText: string,
  profile: BankProfileTyped,
  signal?: AbortSignal,
): Promise<ProfileParseResult> {
  const matcher = await prepareProfileMatching(profile.config, linesOfElements, fullText, signal);
  const warnings: string[] = [];
  const transactions = parsePDFWithProfile(linesOfElements, pageWidth, profile, matcher);
  const { accountNo, openingBalance, closingBalance } = extractMetadataWithProfile(
    fullText,
    profile,
    matcher,
  );

  const meta = profile.config.rules.metadata;
  let initialMatch = false;
  let finalMatch = false;

  for (const rule of meta.initialBalance || []) {
    if (matcher(rule.regex, 'i').test(fullText)) {
      initialMatch = true;
      break;
    }
  }
  for (const rule of meta.finalBalance || []) {
    if (matcher(rule.regex, 'i').test(fullText)) {
      finalMatch = true;
      break;
    }
  }

  if (!initialMatch || !finalMatch) {
    warnings.push('No se pudo extraer el saldo inicial o final de la configuración del perfil.');
  }

  const mathValidation = validateMathematicalConsistency(
    openingBalance,
    closingBalance,
    transactions,
  );
  if (process.env.NODE_ENV === 'development') {
    logger.info('Math validation', {
      valid: mathValidation.valid,
      difference: mathValidation.difference,
    });
  }
  const mathValid =
    !warnings.some((w) => w.includes('No se pudo extraer el saldo')) && mathValidation.valid;
  if (!mathValid && !warnings.some((w) => w.includes('No se pudo extraer el saldo'))) {
    warnings.push(
      `Mathematical mismatch detected: difference $${mathValidation.difference.toFixed(2)}`,
    );
  }
  if (process.env.NODE_ENV === 'development') {
    logger.info('Final result', { mathValid, warnings });
  }

  return {
    transactions,
    accountNo,
    openingBalance,
    closingBalance,
    mathValid,
    mismatch: mathValidation.difference,
    warnings,
  };
}

// ========== MAIN PARSER ==========
export async function parsePDF(buffer: Buffer, options?: ParseOptions): Promise<ParsedPDFResult> {
  const loadingTask = pdfjs.getDocument({
    data: new Uint8Array(buffer),
    useWorkerFetch: false,
    useSystemFonts: true,
  });

  const pdf = await loadingTask.promise;

  let allElements: PdfElement[] = [];
  const linesOfElements: LineOfElements[] = [];
  let fullText = '';
  let pageWidth = 612;

  // pdfjs-dist does not export TextItem — define the subset we access
  interface RawTextItem {
    str: string;
    transform: number[];
    width: number;
    height: number;
  }

  for (let pageNum = 1; pageNum <= pdf.numPages; pageNum++) {
    const page = await pdf.getPage(pageNum);
    const textContent = await page.getTextContent();
    const items = textContent.items as RawTextItem[];
    const linesMap = new Map<number, PdfElement[]>();

    const viewport = page.getViewport ? page.getViewport({ scale: 1.0 }) : null;
    if (viewport && viewport.width) {
      pageWidth = viewport.width;
    } else if (page.view && page.view[2]) {
      pageWidth = page.view[2];
    }

    for (const item of items) {
      if (!item.str || item.str.trim() === '') continue;
      const y = Math.round(item.transform[5]! * 2) / 2;
      if (!linesMap.has(y)) {
        linesMap.set(y, []);
      }
      linesMap.get(y)!.push({
        text: item.str,
        x: item.transform[4]!,
        y: item.transform[5]!,
        width: item.width || 0,
        height: item.height || 0,
        page: pageNum,
      });
    }

    const sortedY = Array.from(linesMap.keys()).sort((a, b) => b - a);
    let pageText = '';

    for (const y of sortedY) {
      const lineItems = linesMap.get(y)!;
      lineItems.sort((a, b) => a.x - b.x);
      const lineStr = lineItems.map((item) => item.text).join(' ');
      pageText += lineStr + '\n';

      allElements = allElements.concat(lineItems);
      linesOfElements.push({
        y,
        text: lineStr,
        elements: lineItems,
      });
    }

    fullText += pageText + '\n';
  }

  // 1. Extract Period and Base Year
  let startDate = new Date();
  let endDate = new Date();

  const datePatternStr =
    '(?:[A-Za-z]+\\s+\\d{1,2},\\s+\\d{4}|\\d{1,2}[/\\.-]\\d{1,2}[/\\.-]\\d{2,4})';
  const rangeRegex = new RegExp(
    `(${datePatternStr})\\s*(?:to|through|through\\s+the|a|\\-|\\–)\\s*(${datePatternStr})`,
    'i',
  );
  const rangeMatch = fullText.match(rangeRegex);

  if (rangeMatch) {
    const s = parseDateString(rangeMatch[1]!);
    const e = parseDateString(rangeMatch[2]!);
    if (s) startDate = s;
    if (e) endDate = e;
  } else {
    // Fallback statement boundary matching
    const startBalMatch = fullText.match(
      /(?:Beginning|Starting|Opening|Previous|Saldo inicial|Saldo anterior)\s+balance\s+on\s+([A-Za-z]+\s+\d{1,2},?\s+\d{4}|\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4})/i,
    );
    const endBalMatch = fullText.match(
      /(?:Ending|Closing|New|Saldo final)\s+balance\s+on\s+([A-Za-z]+\s+\d{1,2},?\s+\d{4}|\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4})/i,
    );
    if (startBalMatch) {
      const s = parseDateString(startBalMatch[1]!);
      if (s) startDate = s;
    }
    if (endBalMatch) {
      const e = parseDateString(endBalMatch[1]!);
      if (e) endDate = e;
    }
  }

  // 2. Try to match active profile by fingerprints — collect ALL matches and try them in priority order
  let matchedProfile: BankProfileTyped | null = null;
  let transactions: ParsedTransaction[] = [];
  let accountNo: string | undefined;
  let openingBalance = 0;
  let closingBalance = 0;
  let mathValid = false;
  let mismatch = 0;
  const warnings: string[] = [];
  const suspiciousInstruction = containsStatementInstruction(fullText);
  if (suspiciousInstruction) {
    warnings.push('El extracto contiene texto que parece dar instrucciones a la IA; revisalo. El texto original se conserva.');
    // Never log the statement, account numbers, file name, or matched text.
    logger.warn('Potential instruction-like text detected in a bank statement');
  }
  let accountHolder: string | undefined;

  try {
    // S1 (Wave 5): profiles are resolved for the importing company. Fingerprint
    // matching sees the company's own profiles first plus the global seeds.
    // Learned profiles remain proposals until a separate human decision.
    const profileCompanyId = options?.companyId ?? null;
    const activeProfiles = options?.approvedProfile
      ? [options.approvedProfile]
      : await getAllActiveProfiles(profileCompanyId);
    // Sort: profiles that DON'T require review (official/verified) first
    const sorted = [...activeProfiles].sort((a, b) => {
      if (a.requiresReview === b.requiresReview) return 0;
      return a.requiresReview ? 1 : -1;
    });

    const matchingProfiles: BankProfileTyped[] = [];
    for (const p of sorted) {
      const anyMatch = options?.approvedProfile
        ? p.isActive && !p.requiresReview
        : p.fingerprints.some((fp) => fullText.toLowerCase().includes(fp.toLowerCase().trim()));
      if (anyMatch) matchingProfiles.push(p);
    }

    // Try each matching profile — first one that extracts transactions wins
    for (const p of matchingProfiles) {
      const result = await runParseWithProfile(linesOfElements, pageWidth, fullText, p, options?.signal);
      if (result.transactions.length > 0) {
        matchedProfile = p;
        transactions = result.transactions;
        accountNo = result.accountNo;
        openingBalance = result.openingBalance;
        closingBalance = result.closingBalance;
        mathValid = result.mathValid;
        mismatch = result.mismatch;
        warnings.push(...result.warnings);
        break;
      }
    }

    // If no profile extracted transactions, try LLM self-healing on the first matching one
    if (!options?.approvedProfile && !matchedProfile && matchingProfiles.length > 0) {
      try {
        const { createProfileFromPdf } = await import('./bank-profile-onboarding');
        const healedProfile = await createProfileFromPdf({
          fullText,
          pageWidth,
          blocksWithCoordinates: allElements.map((el) => ({
            text: el.text,
            x: el.x,
            y: el.y,
            width: el.width,
            page: el.page,
          })),
          firstPageSample: fullText.slice(0, 2000),
        }, profileCompanyId);

        if (healedProfile) {
          const parseResult = await runParseWithProfile(
            linesOfElements,
            pageWidth,
            fullText,
            healedProfile,
            options?.signal,
          );
          if (parseResult.transactions.length > 0) {
            matchedProfile = healedProfile;
            transactions = parseResult.transactions;
            accountNo = parseResult.accountNo;
            openingBalance = parseResult.openingBalance;
            closingBalance = parseResult.closingBalance;
            mathValid = parseResult.mathValid;
            mismatch = parseResult.mismatch;
            warnings.push(...parseResult.warnings);
          }
        }
      } catch (error) {
        if (error instanceof BankProfileRegexError) throw error;
        // Preserve the existing handling of unrelated AI failures.
      }
    }

    // If still no profile found, try invisible onboarding (LLM from scratch)
    if (!options?.approvedProfile && !matchedProfile && matchingProfiles.length === 0) {
      try {
        const { createProfileFromPdf } = await import('./bank-profile-onboarding');
        const newProfile = await createProfileFromPdf({
          fullText,
          pageWidth,
          blocksWithCoordinates: allElements.map((el) => ({
            text: el.text,
            x: el.x,
            y: el.y,
            width: el.width,
            page: el.page,
          })),
          firstPageSample: fullText.slice(0, 2000),
        }, profileCompanyId);

        if (newProfile) {
          const parseResult = await runParseWithProfile(linesOfElements, pageWidth, fullText, newProfile, options?.signal);
          matchedProfile = newProfile;
          transactions = parseResult.transactions;
          accountNo = parseResult.accountNo;
          openingBalance = parseResult.openingBalance;
          closingBalance = parseResult.closingBalance;
          mathValid = parseResult.mathValid;
          mismatch = parseResult.mismatch;
          warnings.push(...parseResult.warnings);
        }
      } catch (onboardErr) {
        if (onboardErr instanceof BankProfileRegexError) throw onboardErr;
        warnings.push(
          `No se encontró un perfil bancario. El extracto requiere alineación manual — el sistema no pudo determinar el layout automáticamente.`,
        );
      }
    }
  } catch (err) {
    // A failed safety boundary aborts this file, not a fallback or AI retry.
    if (err instanceof BankProfileRegexError) throw err;
    logger.error('Error fetching active profiles', { error: err });
  }

  // An arithmetic match is not approval. Do not return importable movements
  // from a learned or previously pending profile until the approval flow exists.
  const requiresProfileApproval = matchedProfile?.requiresReview === true;
  const profilePreview = requiresProfileApproval && matchedProfile ? {
    profile: matchedProfile,
    transactionCount: transactions.length,
    openingBalance,
    closingBalance,
    inflows: transactions.reduce((sum, transaction) => sum + Math.max(transaction.amount, 0), 0),
    outflows: transactions.reduce((sum, transaction) => sum + Math.max(-transaction.amount, 0), 0),
    mathValid,
    mismatch,
  } : undefined;
  if (requiresProfileApproval) {
    transactions = [];
    warnings.push('El formato del extracto requiere aprobación antes de importar movimientos.');
  }

  // Post-processing: reconstruct dates and warn on math mismatch
  if (transactions.length > 0) {
    transactions = reconstructTransactionDates(
      transactions.map((t) => ({
        dateStr: t.originalDateStr || t.date.toISOString(),
        description: t.description,
        amount: t.amount,
        reference: t.reference,
      })),
      startDate,
      endDate,
    );

    if (!mathValid) {
      warnings.push(
        'La reconciliación matemática falló. Las transacciones se importaron igual para revisión manual.',
      );
    }
  }

  if (!accountHolder) {
    const isAddressLine = (l: string): boolean => {
      if (!l) return false;
      if (/p\.?o\.?\s*box/i.test(l)) return true;
      if (/\b\d{5}(?:-\d{4})?\b/.test(l)) return true;
      return /\b(?:street|st|avenue|ave|road|rd|drive|dr|lane|ln|court|ct|boulevard|blvd|highway|hwy|suite|ste|apt|apartment|unit|zip|fl)\b/i.test(
        l,
      );
    };

    const isHeaderOrServiceLine = (l: string): boolean => {
      if (!l) return false;
      if (/\b(?:LLC|INC|CORP|L\.L\.C\.|I\.N\.C\.|CO|CO\.)\b/i.test(l)) return false;
      if (
        /(?:service|information|info\b|phone|hours|contact|support|online|website|mobile|app\b|email|call\b|help\b|customer|client|member)/i.test(
          l,
        )
      )
        return true;
      if (
        /(?:statement|summary|activity|period|date|balance|page\b|checks\b|deposits|withdrawals|fees|interest|ref\b|id\b|transaction)/i.test(
          l,
        )
      )
        return true;
      if (/\b[a-zA-Z0-9.-]+\.(?:com|org|net|edu|gov|us|info|biz)\b/i.test(l)) return true;
      const matchedBank = matchedProfile ? matchedProfile.bankName : 'Bank';
      if (l.toLowerCase().includes(matchedBank.toLowerCase())) return true;
      return /\b(?:\+?1[-. ]?)?\(?[0-9]{3}\)?[-. ]?[0-9]{3}[-. ]?[0-9]{4}\b/.test(l);
    };

    const holderMatch = fullText.match(
      /(?:Account Holder|Account statement for|Name|Client|Titular|Customer Name|Customer\b(?! Service| Support| Info| Phone)|Para|Titular de la cuenta):\s*([^\n\r]+)/i,
    );
    if (holderMatch) {
      const val = holderMatch[1]!.trim();
      if (!isAddressLine(val) && !isHeaderOrServiceLine(val)) {
        accountHolder = val;
      }
    }

    // Fallback: buscar nombre de empresa sin label (ej: BOA pone "LQ&OM LLC" suelto)
    if (!accountHolder) {
      const lines = fullText.split('\n');
      const summaryIdx = lines.findIndex((l) => /Account summary|Beginning balance/i.test(l));
      const searchStart = Math.max(0, summaryIdx - 8);
      const searchEnd = summaryIdx > 0 ? summaryIdx : Math.min(20, lines.length);

      for (let i = searchStart; i < searchEnd && !accountHolder; i++) {
        const line = lines[i]!.trim();
        if (!line) continue;
        if (isAddressLine(line)) continue;
        if (isHeaderOrServiceLine(line)) continue;
        if (/\b(?:Account summary|Beginning balance|Account number|Page\b)\b/i.test(line)) continue;
        if (
          /\b(?:LLC|INC|CORP|L\.L\.C\.|I\.N\.C\.|CO|CO\.|LTD|LTDA|SA|S\.A\.|S\\s*A\b)\b/i.test(line)
        ) {
          accountHolder = line.replace(/!.*$/, '').trim();
        }
      }
    }
  }

  // Validate LLM-extracted data against raw text (catches hallucinations)
  if (transactions.length > 0) {
    const { validateLlmOutput } = await import('./llm-output-validator');
    const validationErrors = validateLlmOutput(fullText, transactions);
    for (const ve of validationErrors) {
      warnings.push(ve);
    }
  }

  // Create db audit log if mismatch is detected
  if (!requiresProfileApproval && !mathValid && options?.companyId && options?.userId) {
    try {
      await db.auditLog.create({
        data: {
          companyId: options.companyId,
          userId: options.userId,
          action: 'PDF_PARSE_MATH_MISMATCH',
          entity: 'BankStatement',
          details: JSON.stringify({
            mismatch,
            fileName: options.fileName || 'unknown.pdf',
            parsedData: {
              openingBalance,
              closingBalance,
            },
          }),
        },
      });
      logger.info('AuditLog created for math mismatch', { mismatch });
    } catch (auditErr) {
      logger.error('Failed to create audit log for math mismatch', { error: auditErr });
    }
  }

  return {
    transactions,
    bankName: matchedProfile ? matchedProfile.bankName : undefined,
    accountNo,
    openingBalance,
    closingBalance,
    startDate,
    endDate,
    accountHolder,
    mathValid,
    mismatch,
    requiresProfileApproval,
    suspiciousInstruction,
    profilePreview,
    warnings,
  };
}

// ========== HELPER PARSERS ==========
function parseDateString(val: string): Date | null {
  const dateStr = val.split(/[T\s]/)[0]!.trim();

  if (/^\d{4}-\d{1,2}-\d{1,2}$/.test(dateStr)) {
    const parts = dateStr.split('-').map(Number);
    return civilDateFromParts(parts[0]!, parts[1]!, parts[2]!);
  }

  const slashMatch = dateStr.match(/^(\d{1,2})[/\-.](\d{1,2})[/\-.](\d{2,4})$/);
  if (slashMatch) {
    const a = Number(slashMatch[1]);
    const b = Number(slashMatch[2]);
    let year = Number(slashMatch[3]);
    if (year < 100) {
      year += 2000;
    }

    if (a > 12) return civilDateFromParts(year, b, a);
    if (b > 12) return civilDateFromParts(year, a, b);
    return civilDateFromParts(year, a, b);
  }

  const monthNames = [
    'jan',
    'feb',
    'mar',
    'apr',
    'may',
    'jun',
    'jul',
    'aug',
    'sep',
    'oct',
    'nov',
    'dec',
  ];
  // Text-month formats are matched against the FULL value: the time-stripping
  // split above truncates them ("Jan 5, 2025" -> "Jan"), which would otherwise
  // fall through to the local-timezone fallback and lose UTC-midnight.
  const textMatch = val.trim().match(/^([a-zA-Z]+)\s+(\d{1,2}),?\s+(\d{4})$/);
  if (textMatch) {
    const monthIdx = monthNames.indexOf(textMatch[1]!.toLowerCase().slice(0, 3));
    if (monthIdx !== -1) {
      return civilDateFromParts(Number(textMatch[3]), monthIdx + 1, Number(textMatch[2]));
    }
  }

  const reverseTextMatch = val.trim().match(/^(\d{1,2})\s+([a-zA-Z]+)\s+(\d{4})$/);
  if (reverseTextMatch) {
    const monthIdx = monthNames.indexOf(reverseTextMatch[2]!.toLowerCase().slice(0, 3));
    if (monthIdx !== -1) {
      return civilDateFromParts(
        Number(reverseTextMatch[3]),
        monthIdx + 1,
        Number(reverseTextMatch[1]),
      );
    }
  }

  const fallback = new Date(val);
  return isNaN(fallback.getTime()) ? null : fallback;
}

function parseAmountString(val: string): number {
  let cleaned = val.replace(/[^0-9.,()+\\-]/g, '');

  if (cleaned.startsWith('(') && cleaned.endsWith(')')) {
    cleaned = '-' + cleaned.slice(1, -1);
  }

  if (cleaned.includes(',') && cleaned.includes('.')) {
    const lastComma = cleaned.lastIndexOf(',');
    const lastDot = cleaned.lastIndexOf('.');
    if (lastComma > lastDot) {
      cleaned = cleaned.replace(/\./g, '').replace(',', '.');
    } else {
      cleaned = cleaned.replace(/,/g, '');
    }
  } else if (cleaned.endsWith(',')) {
    cleaned = cleaned.slice(0, -1);
  } else if (cleaned.includes(',') && !cleaned.includes('.')) {
    cleaned = cleaned.replace(',', '.');
  }

  cleaned = cleaned.replace(/(?<!^)-/g, '');

  const num = parseFloat(cleaned);
  return isNaN(num) ? 0 : num;
}
