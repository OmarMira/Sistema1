if (typeof process === 'undefined' || !process.versions?.node) {
  throw new Error('Requires Node.js runtime (not Edge)');
}

import crypto from 'node:crypto';
import path from 'node:path';
import { RUNTIME_FILES } from './config/paths';
import { createMaintenanceGate } from './backup-maintenance.mjs';
import { createRecoveryJournal, readRecoveryJournal } from './backup-recovery-journal';
import { recoveryFileImage, companyConfigImage, reconcileRecoveryFiles } from './backup-recovery-files';
import { planCompanyLogo, validateCompanyLogo, companyLogoRecoveryTarget } from './backup-assets';
import { recoveryReceiptEvidence } from './backup-recovery-receipt.mjs';
import { Prisma } from '@prisma/client';
import { withCompanyBackupTransaction } from '@/lib/db';
import { ValidationError } from './api-error';
import { captureCompanySnapshot, type BackupData, type BackupManifest, type CompanySnapshotClient } from './backup';
import { sealSnapshot } from './backup-format';
import { publishBackup, readCompanyConfig } from './backup-storage';
import {
  RESTORE_MODELS, delegate, identity, sameConfig, scalarData,
  validateRestoreSource, validateRestoreDestination, type Tables,
} from './backup-validation';
import type { RecoveryArchive } from './journal-hash';

export interface CompanyRestorePreview {
  readonly companyId: string;
  readonly checksum: string;
  readonly counts: Readonly<BackupManifest['recordCounts']>;
  readonly ids: Readonly<Record<string, readonly string[]>>;
  readonly blockers: readonly string[];
  readonly scope: 'database-only; runtime configuration and external assets are not written';
}
export interface CompanyRestoreResult {
  status: 'committed' | 'not_confirmed';
  scope: 'database-only';
  operationId: string;
  safetyFilename: string;
  counts?: BackupManifest['recordCounts'];
  /** A transaction transport failure may mean COMMIT succeeded. Never auto-retry. */
  error?: string;
}

/**
 * Payload/destination admission checks reject the call, they do not fail the
 * server: the HTTP routes map AppError to its status code, so a refused backup
 * must answer 4xx instead of a generic 500. The original message is preserved
 * verbatim so the RESTORE_/BACKUP_ASSET_ contracts (and their logs) are stable.
 * Only the validator call sites use this; the self-generated safety snapshot
 * check right before publication stays a plain error (that one is a server bug).
 */
function validated<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    if (/^(RESTORE|BACKUP_ASSET)[A-Z_]*:/.test(message)) throw new ValidationError(message);
    throw error;
  }
}

async function readDestination(tx: CompanySnapshotClient): Promise<Tables> {
  const tables: Tables = {};
  for (const model of Object.values(RESTORE_MODELS)) {
    if (model === 'SystemConfig') { tables[model] = []; continue; }
    // Do not even read shared-user credentials or security fields.
    const select = model === 'User' ? { id: true, email: true } : undefined;
    const reader = tx[delegate(model) as keyof typeof tx] as unknown as {
      findMany(query: unknown): Promise<Tables[string]>;
    };
    tables[model] = await reader.findMany({ ...(select ? { select } : {}) });
  }
  tables.JournalChainHead = await tx.journalChainHead.findMany();
  return tables;
}
function frozen<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) frozen(child);
    Object.freeze(value);
  }
  return value;
}
function blockers(snapshot: ReturnType<typeof validateRestoreSource>['snapshot'], config: unknown, destination: Tables): string[] {
  const result: string[] = [];
  if (!sameConfig(snapshot.data.companyConfig, config)) result.push('RESTORE_FILES_REQUIRED: target company configuration differs; coordinated file recovery is not implemented');
  if (snapshot.data.company[0].logo || destination.Company[0]?.logo) result.push('RESTORE_ASSETS_REQUIRED: source/destination company logo bytes are not in v2');
  return result;
}

/**
 * Read-only, destination-aware preview. Does not authorize a later restore:
 * restore repeats every check under its own transaction/locks. Caller must
 * authorize the exact company; this module does not establish sessions/RBAC.
 */
export async function previewCompanyRestore(companyId: string, text: string): Promise<CompanyRestorePreview> {
  const source = validated(() => validateRestoreSource(companyId, text));
  const decision = await withCompanyBackupTransaction(async tx => {
    const current = await readDestination(tx);
    return validated(() => validateRestoreDestination(source.tables, current, companyId));
  }, { isolationLevel: 'RepeatableRead' });
  // Project only the preview, after validating the complete source and destination.
  const auditIds = source.tables.AuditLog
    .filter(row => row.entity !== 'EconomicSuggestionEmission')
    .map(identity);
  return frozen({ companyId, checksum: source.snapshot.manifest.integrity!.digest,
    counts: { ...source.snapshot.manifest.recordCounts, auditLogs: auditIds.length },
    ids: Object.fromEntries(Object.entries(RESTORE_MODELS).map(([section, model]) =>
      [section, model === 'AuditLog' ? auditIds : source.tables[model].map(identity)])),
    blockers: blockers(source.snapshot, readCompanyConfig(companyId), decision.owned),
    scope: 'database-only; runtime configuration and external assets are not written' as const });
}

/**
 * Actual v2 database replacement, intentionally NOT wired to legacy/bootstrap
 * routes. File-changing recoveries fail closed, rather than pretending a DB
 * transaction is a distributed DB/JSON/files transaction. No delayed file jobs
 * or replay exist, so a later configuration edit can never be overwritten here.
 *
 * Cooperating restores serialize across processes via PostgreSQL advisory and
 * Company row locks. Serializable isolation protects the read-set/replacement
 * from conflicting DB writers; serialization errors are surfaced, never retried.
 * Ordinary runtime file writers do not cooperate: configuration equality is a
 * prerequisite check, NOT proof of a coordinated filesystem snapshot.
 */
export async function restoreCompanyBackup(companyId: string, text: string): Promise<CompanyRestoreResult> {
  return restoreDatabase(companyId, text);
}

type PrepareConfiguration = (operationId: string, checksum: string, safetyFilename: string) => void | Promise<void>;

/** Source-reader mode. Only the portable bootstrap recovery selects 'portable'. */
export interface RestoreSourceMode {
  recovery?: 'local' | 'portable';
  /** Digest of the authenticated container bytes (required in portable mode). */
  authenticatedDigest?: string;
  /**
   * Authenticated archive evidence of earlier portable recoveries (audit id ->
   * digest, plus the explicit attribution of rows whose reference the legacy FK
   * erased). Portable mode needs it to certify retained destination audit rows
   * whose source key this machine never had; those rows are preserved, never
   * re-signed.
   */
  auditArchive?: RecoveryArchive;
}

/**
 * Models whose live rows reference a User and must follow an authorized
 * identity mapping. Historical AuditLog rows keep their stored hash and
 * previousHash; only the proven owner reference is remapped, and the archive
 * records exactly which rows changed.
 */
const IDENTITY_MAPPED_MODELS = ['CompanyMember', 'ReconciliationPeriod', 'RuleApplyRecord', 'AuditLog'];

function applyIdentityMap(tables: Tables, identityMap: Readonly<Record<string, string>>): Tables {
  if (Object.keys(identityMap).length === 0) return tables;
  const mapped: Tables = { ...tables };
  for (const model of IDENTITY_MAPPED_MODELS) {
    mapped[model] = (tables[model] ?? []).map((row) => {
      if (typeof row.userId !== 'string') return row;
      const destination = identityMap[row.userId];
      return destination && destination !== row.userId ? { ...row, userId: destination } : row;
    });
  }
  return mapped;
}

async function restoreDatabase(
  companyId: string,
  text: string,
  prepareConfiguration?: PrepareConfiguration,
  mode?: RestoreSourceMode,
  identityMap: Readonly<Record<string, string>> = {},
): Promise<CompanyRestoreResult> {
  const source = validated(() => validateRestoreSource(companyId, text, mode));
  const operationId = crypto.randomUUID();
  let safetyFilename = '';
  let mutationStarted = false;
  try {
    await withCompanyBackupTransaction(async tx => {
      // Parameterized server-side, transaction-scoped lock; no process mutex.
      await tx.$queryRaw(Prisma.sql`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${companyId}, 729104))`);
      const companies = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`SELECT id FROM "Company" WHERE id = ${companyId} FOR UPDATE`);
      if (companies.length !== 1) throw new Error('RESTORE_IDENTITY: destination company missing');
      const current = await readDestination(tx);
      const decision = validated(() =>
        validateRestoreDestination(
          source.tables, current, companyId, mode?.recovery === 'portable', identityMap,
          { auditArchive: mode?.auditArchive },
        ));
      const owned = decision.owned;
      const config = readCompanyConfig(companyId);
      const refused = blockers(source.snapshot, config, owned).filter(() => !prepareConfiguration);
      if (prepareConfiguration) {
        validateCompanyLogo(source.snapshot.data.company[0].logo, source.snapshot.manifest.companyLogo);
        const logo = source.snapshot.data.company[0].logo;
        if (logo && current.Company.some(row => row.id !== companyId && row.logo === logo)) throw new Error('RESTORE_ASSETS_REQUIRED: logo path shared with another company');
      }
      if (refused.length) throw new Error(refused.join('; '));
      // The same existing snapshot builder enforces export inventory, graph
      // ownership and user-secret exclusion. Every read is in this transaction.
      const safety = await captureCompanySnapshot(tx, companyId, config);
      sealSnapshot(safety.backupData);
      const safetyText = JSON.stringify(safety.backupData, null, 2);
      // The safety copy is a snapshot of THIS installation, so it may contain a
      // retained audit row whose user reference the legacy foreign key erased. Its
      // seal is re-proved with the attribution this transaction already certified
      // (decision.auditProjections); every other local row is still recomputed.
      // Its `AuditLog` references are HISTORICAL EVIDENCE in a portable recovery
      // (the installed schema has no such foreign key): an evidence row may name an
      // actor or company that no longer exists, and that must not make the safety
      // copy un-restorable. Local replacement keeps the strict check.
      //
      // F4: a portable recovery must ALSO read this snapshot under the portable
      // historical-evidence contract, exactly like the source file. The snapshot
      // legitimately carries rows sealed by the SOURCE installation (or by a
      // previous destination key) — retained audit evidence this key can never
      // recompute — so the strict local-key reader refused EVERY second recovery
      // with `RESTORE_CHAIN: audit HMAC/key mismatch`. The bytes are produced in
      // process by this transaction (sealed and read without any I/O or window), so
      // the portable reader is given their own SHA-256 as the authenticated digest
      // instead of a container digest; nothing new is trusted. Local replacement
      // keeps the strict contract unchanged.
      const portableSafety = mode?.recovery === 'portable';
      validateRestoreSource(companyId, safetyText, {
        auditAttribution: decision.auditProjections,
        historicalAuditReferences: portableSafety,
        ...(portableSafety
          ? {
              recovery: 'portable' as const,
              authenticatedDigest: crypto.createHash('sha256').update(safetyText, 'utf8').digest('hex'),
            }
          : {}),
      });
      publishBackup(safety.filename, safetyText);
      safetyFilename = safety.filename;
      // Recheck observed config changes before writes; this is deliberately not
      // described as a lock or crash-consistent cross-resource guarantee.
      if (!sameConfig(config, readCompanyConfig(companyId))) throw new Error('RESTORE_FILES_REQUIRED: configuration changed during safety publication');
      await prepareConfiguration?.(operationId, source.snapshot.manifest.integrity!.digest, safetyFilename);
      mutationStarted = true;
      await replaceRows(tx, applyIdentityMap(source.tables, identityMap), owned, companyId, source.snapshot,
        mode?.recovery === 'portable', decision.auditReuse);
      const head = source.snapshot.data.journalChainHead;
      if (head) await tx.journalChainHead.create({ data: head });
      // Durable commit evidence, atomic with replacement. Unsigned operational
      // event, not a fabricated accounting-chain signature. It is NOT a claim
      // that external files were restored. No auto-recovery replay consumes it.
      await tx.auditLog.create({ data: {
        id: operationId, companyId, userId: null, action: 'COMPANY_RESTORE_COMMITTED',
        entity: 'Backup', entityId: source.snapshot.manifest.id,
        details: JSON.stringify({ scope: 'database-only', safetyFilename,
          checksum: source.snapshot.manifest.integrity!.digest }),
      } });
    }, { isolationLevel: 'Serializable', maxWait: 5000, timeout: 20000 });
    return { status: 'committed', scope: 'database-only', operationId, safetyFilename, counts: source.snapshot.manifest.recordCounts };
  } catch (error) {
    if (!mutationStarted) throw error; // Invalid input/publication failure: no DB writes started.
    return { status: 'not_confirmed', scope: 'database-only', operationId, safetyFilename,
      error: `Database outcome not confirmed; do not auto-retry or replay files. Inspect commit receipt ${operationId} and safety backup. ${error instanceof Error ? error.message : String(error)}` };
  }
}

export interface CoordinatedRestoreResult extends Omit<CompanyRestoreResult, 'status' | 'scope'> {
  status: 'committed' | 'aborted' | 'reconciliation_required';
  scope: 'database-and-company-config';
}

/** Internal service entry point, not HTTP authority. Keeps admission closed on
 * any uncertain commit/file outcome. Logos require exact checksummed archive
 * bytes and a trusted installed target mapping; legacy missing bytes fail closed.
 */
export async function restoreCompanyBackupCoordinated(
  companyId: string,
  text: string,
  mode?: RestoreSourceMode,
  identityMap: Readonly<Record<string, string>> = {},
): Promise<CoordinatedRestoreResult> {
  const source = validated(() => validateRestoreSource(companyId, text, mode));
  validated(() => validateCompanyLogo(source.snapshot.data.company[0].logo, source.snapshot.manifest.companyLogo));
  const runtime = path.dirname(RUNTIME_FILES.companyConfig);
  const journalRoot = path.join(runtime, 'backup-recovery');
  const gate = createMaintenanceGate(path.join(runtime, 'backup-maintenance'));
  // This transition is requested BY an admitted operation, so its own
  // normal-operation lease must not deadlock the drain it is starting. Only that
  // one lease identity is excluded; every other request stays fenced while the
  // marker is up (they are refused at admission long before reaching here).
  const owner = gate.beginMaintenance({ excludeCurrentOperation: true });
  let journalStarted = false;
  let intentOperationId = '';
  let intentSafetyFilename = '';
  let result: CompanyRestoreResult | undefined;
  try {
    await owner.drain({ timeoutMs: 5000 });
    return await owner.runRecovery(async () => {
      result = await restoreDatabase(companyId, text, async (operationId, checksum, safetyFilename) => {
        const before = recoveryFileImage(RUNTIME_FILES.companyConfig);
        const after = companyConfigImage(before, companyId, source.snapshot.data.companyConfig);
        const logo = await planCompanyLogo(source.snapshot.data.company[0].logo, source.snapshot.manifest.companyLogo);
        intentOperationId = operationId;
        intentSafetyFilename = safetyFilename;
        journalStarted = true;
        createRecoveryJournal(journalRoot, { operationId, companyId, checksum, maintenanceId: owner.id, safetyFilename,
          ...(source.snapshot.manifest.companyLogo ? { logoUrl: source.snapshot.manifest.companyLogo.url } : {}),
          files: [...(before === after ? [] : [{ key: 'company-config', before, after }]), ...(logo ? [logo.file] : [])] });
      }, mode, identityMap);
      if (result.status !== 'committed') return { ...result, status: 'reconciliation_required' as const,
        scope: 'database-and-company-config' as const };
      const journal = readRecoveryJournal(journalRoot, result.operationId);
      const targets: Record<string, string> = { 'company-config': RUNTIME_FILES.companyConfig };
      if (journal.logoUrl) targets['company-logo'] = await companyLogoRecoveryTarget(journal.logoUrl);
      const outcome = reconcileRecoveryFiles(journal, targets, 'committed');
      if (outcome !== 'complete') return { ...result, status: 'reconciliation_required' as const,
        scope: 'database-and-company-config' as const, error: 'File generation changed; maintenance remains closed.' };
      return { ...result, status: 'committed' as const, scope: 'database-and-company-config' as const };
    }).then(value => {
      // runRecovery has settled: ownership cannot be released from inside it.
      if (value.status === 'committed') owner.release();
      return value;
    });
  } catch (error) {
    if (!journalStarted) {
      // No recovery intent exists, so the marker this operation published must not
      // fence the application. Release exactly that marker: the owner refuses if
      // its identity is no longer the published one, and any other live lease
      // keeps the fence up. A crash leaves no owner at all and therefore always
      // stays closed for the operator. Nothing is auto-recovered by guessing.
      try {
        await owner.drain({ timeoutMs: 5000 });
        owner.release();
      } catch {
        // Ambiguity stays blocking: the marker is never removed speculatively.
      }
      throw error;
    }
    return { status: 'reconciliation_required', scope: 'database-and-company-config',
      operationId: result?.operationId ?? intentOperationId, safetyFilename: result?.safetyFilename ?? intentSafetyFilename,
      error: `Recovery intent exists; maintenance remains closed. ${error instanceof Error ? error.message : String(error)}` };
  }
}

/** Resume a recorded operation only; never create a replacement DB transaction.
 * The advisory lock is acquired under ReadCommitted before querying the receipt,
 * so an absent receipt cannot be an old snapshot of a still-committing restore.
 * A process-crash recovery lock is intentionally NOT stolen here.
 */
export async function reconcileCompanyBackupRecovery(companyId: string, operationId: string): Promise<CoordinatedRestoreResult> {
  const runtime = path.dirname(RUNTIME_FILES.companyConfig);
  const journal = readRecoveryJournal(path.join(runtime, 'backup-recovery'), operationId);
  if (journal.companyId !== companyId || !journal.maintenanceId) throw new Error('RECOVERY_IDENTITY: journal ownership mismatch');
  const gate = createMaintenanceGate(path.join(runtime, 'backup-maintenance'));
  const owner = gate.resumeMaintenance(journal.maintenanceId);
  await owner.drain({ timeoutMs: 5000 });
  const base = { operationId, safetyFilename: journal.safetyFilename ?? '', scope: 'database-and-company-config' as const };
  try {
    const decision = await owner.runRecovery(async () => {
      const evidence = await withCompanyBackupTransaction(async tx => {
        await tx.$queryRaw(Prisma.sql`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${companyId}, 729104))`);
        const receipt = await tx.auditLog.findUnique({ where: { id: operationId } });
        return recoveryReceiptEvidence(journal, receipt);
      }, { isolationLevel: 'ReadCommitted', maxWait: 5000, timeout: 20000 });
      const targets: Record<string, string> = { 'company-config': RUNTIME_FILES.companyConfig };
      if (journal.logoUrl) targets['company-logo'] = await companyLogoRecoveryTarget(journal.logoUrl);
      return reconcileRecoveryFiles(journal, targets, evidence);
    });
    if (decision === 'blocked') return { ...base, status: 'reconciliation_required', error: 'Receipt or file generation could not be verified; maintenance remains closed.' };
    owner.release();
    if (decision === 'aborted') return { ...base, status: 'aborted', error: 'Database replacement did not commit; original files restored and maintenance reopened. Start a new explicitly confirmed operation.' };
    return { ...base, status: 'committed' };
  } catch (error) {
    return { ...base, status: 'reconciliation_required', error: `Maintenance remains closed. ${error instanceof Error ? error.message : String(error)}` };
  }
}

async function replaceRows(
  tx: CompanySnapshotClient,
  source: Tables,
  owned: Tables,
  companyId: string,
  snapshot: BackupData,
  /**
   * Portable recovery: the destination's audit rows are evidence, not company
   * state. They are never deleted (not even the rows carrying the restored
   * company id) and never re-signed; validateRestoreDestination already certified
   * every id collision as the same authenticated event or refused the restore.
   */
  preserveDestinationAudit = false,
  /**
   * Portable recovery: incoming audit ids whose event the destination already
   * retains verbatim. Inserting them again would duplicate history and fail the
   * primary key, so they are REUSED as stored (byte-identical).
   */
  reusedAudit: ReadonlyMap<string, string> = new Map(),
): Promise<void> {
  // The schema's two nullable self-references need a separate unlink/link pass.
  // Validation has already rejected foreign inbound references and cycles.
  for (const [model, field] of [['GlAccount', 'parentId'], ['CompanyKnowledge', 'mergedIntoId']]) {
    for (const row of owned[model]) {
      if (row[field] != null) await modelWriter(tx, model).update({ where: { id: row.id }, data: { [field]: null } });
    }
  }
  await tx.journalChainHead.deleteMany({ where: { companyId } });
  const models = Object.values(RESTORE_MODELS).filter(m =>
    !['Company', 'User', 'SystemConfig'].includes(m));
  // Deletion and insertion are different sets in portable mode: preserved audit
  // rows are never deleted, but the incoming source rows are still inserted.
  const deletable = models.filter(m => !(preserveDestinationAudit && m === 'AuditLog'));
  for (const model of [...deletable].reverse()) {
    if (!owned[model].length) continue;
    const key = model === 'DetectionConfig' ? 'companyId' : 'id';
    await modelWriter(tx, model).deleteMany({ where: { [key]: { in: owned[model].map(row => row[key]) } } });
  }
  await tx.company.update({ where: { id: companyId }, data: scalarData('Company', source.Company[0], snapshot) as Prisma.CompanyUncheckedUpdateInput });
  // Journal rows carry their original scalar ids/timestamps in the validated
  // snapshot. No nested writes or generated return values are used here. Batch
  // only these measured hot models; keep other models' create semantics intact.
  // 500 rows keeps parameters bounded even for the wider JournalEntry schema.
  const journalBatchSize = 500;
  for (const model of models) {
    if (model === 'JournalEntry' || model === 'JournalLine') {
      for (let offset = 0; offset < source[model].length; offset += journalBatchSize) {
        const data = source[model].slice(offset, offset + journalBatchSize)
          .map(row => scalarData(model, row, snapshot));
        // No skipDuplicates: any conflicting row must abort the SAME transaction.
        const written = await modelWriter(tx, model).createMany({ data });
        if (written.count !== data.length) throw new Error(`RESTORE_INSERT_COUNT: ${model}`);
      }
      continue;
    }
    for (const row of source[model]) {
      // A retained row already IS this event (certified in the same transaction
      // by validateRestoreDestination): reuse it, never re-insert or rewrite it.
      if (model === 'AuditLog' && reusedAudit.has(String(row.id))) continue;
      const data = scalarData(model, row, snapshot);
      if (model === 'GlAccount') data.parentId = null;
      if (model === 'CompanyKnowledge') data.mergedIntoId = null;
      await modelWriter(tx, model).create({ data });
    }
  }
  for (const [model, field] of [['GlAccount', 'parentId'], ['CompanyKnowledge', 'mergedIntoId']]) {
    for (const row of source[model]) {
      if (row[field] != null) await modelWriter(tx, model).update({ where: { id: row.id }, data: { [field]: row[field] } });
    }
  }
}

// Dynamic access is isolated here; inventory/schema validation occurs before
// this writer is ever used. No arbitrary backup-controlled model names.
function modelWriter(tx: CompanySnapshotClient, model: string) {
  return tx[delegate(model) as keyof typeof tx] as unknown as {
    update(query: unknown): Promise<unknown>;
    create(query: unknown): Promise<unknown>;
    createMany(query: unknown): Promise<{ count: number }>;
    deleteMany(query: unknown): Promise<unknown>;
  };
}
