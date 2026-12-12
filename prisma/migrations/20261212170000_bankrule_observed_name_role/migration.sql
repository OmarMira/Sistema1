-- Persist the name role the operator already confirmed while reviewing a movement
-- group, so a created rule can remember "this name is the payee".
--
-- Additive and nullable: no existing BankRule row is read, rewritten or
-- backfilled, and nothing consumes the column yet. The enum labels mirror the
-- ObservedNameRole union in src/lib/services/movement-group-interpretation.ts.
CREATE TYPE "ObservedNameRole" AS ENUM ('PAYER', 'PAYEE', 'MENTIONED_ONLY', 'MIXED', 'UNKNOWN');

-- AlterTable
ALTER TABLE "BankRule" ADD COLUMN "observedNameRole" "ObservedNameRole";
