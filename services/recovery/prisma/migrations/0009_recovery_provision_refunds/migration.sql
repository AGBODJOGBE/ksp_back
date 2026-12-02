-- Reste des provisions rendu à la main au créancier par la finance (ADR-060, point 10) : référence du
-- virement, jour du remboursement et note, idempotent par (auteur, clé). La part rendue de chaque
-- provision est dans "provisions"."refunded_amount" ; aucune écriture chez wallet.

-- CreateTable
CREATE TABLE "provision_refunds" (
    "id" UUID NOT NULL,
    "case_id" UUID NOT NULL,
    "amount" INTEGER NOT NULL,
    "reference" TEXT NOT NULL,
    "refunded_on" DATE NOT NULL,
    "note" TEXT,
    "recorded_by" UUID NOT NULL,
    "idempotency_key" TEXT NOT NULL,
    "recorded_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "provision_refunds_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "provision_refunds_case_id_idx" ON "provision_refunds"("case_id");

-- CreateIndex
CREATE UNIQUE INDEX "provision_refunds_recorded_by_idempotency_key_key" ON "provision_refunds"("recorded_by", "idempotency_key");

-- AddForeignKey
ALTER TABLE "provision_refunds" ADD CONSTRAINT "provision_refunds_case_id_fkey" FOREIGN KEY ("case_id") REFERENCES "recovery_cases"("id") ON DELETE CASCADE ON UPDATE CASCADE;
