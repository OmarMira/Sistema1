-- Issue #152: 20261019000200_email_verified_at_legacy_user created
-- "User"."emailVerifiedAt" as TIMESTAMPTZ(3), but prisma/schema.prisma declares
-- it as DateTime (timestamp(3)). `migrate deploy` and `db push` therefore
-- disagreed, and whichever ran second silently rewrote the column type.
-- Converging the deployed column on the schema makes both provisioning paths
-- agree; nothing else about the column, its index or its rows changes.

-- AlterTable
ALTER TABLE "User" ALTER COLUMN "emailVerifiedAt" SET DATA TYPE TIMESTAMP(3);
