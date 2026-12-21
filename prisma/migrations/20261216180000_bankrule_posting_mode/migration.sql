-- "Clasificar sin asentar": a BankRule can classify future matching movements
-- for the accountant report WITHOUT creating a journal entry. Additive and
-- defaulted: every existing rule keeps `post` (behavior unchanged), and no
-- existing row is read or rewritten beyond the column default.
CREATE TYPE "BankRulePostingMode" AS ENUM ('post', 'classify_only');

-- AlterTable
ALTER TABLE "BankRule" ADD COLUMN "postingMode" "BankRulePostingMode" NOT NULL DEFAULT 'post';
