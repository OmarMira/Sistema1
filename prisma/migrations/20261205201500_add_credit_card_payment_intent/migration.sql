-- Additive enum value for credit card balance payments (never alters or drops existing rows/values).
ALTER TYPE "TransactionIntent" ADD VALUE IF NOT EXISTS 'CREDIT_CARD_PAYMENT';
