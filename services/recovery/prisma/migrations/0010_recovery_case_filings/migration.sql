-- Dépôt groupé du recouvrement (ADR-060, complément du 2026-12-01) : plusieurs dossiers saisis en une
-- fois (50 au plus), un par débiteur et par dette, reliés par le dépôt ; un seul mandat groupé signé
-- par un seul code, un seul débit du portefeuille prépayé pour la somme des frais d'étude des dossiers
-- (jamais remboursés). Chaque pièce justificative est rattachée aux créances qu'elle prouve.

-- CreateTable
CREATE TABLE "case_filings" (
    "id" UUID NOT NULL,
    "sequence" SERIAL NOT NULL,
    "number" TEXT NOT NULL,
    "creditor_type" "PartyType" NOT NULL,
    "creditor_id" UUID NOT NULL,
    "created_by_user_id" UUID NOT NULL,
    "source" TEXT NOT NULL,
    "import_id" UUID,
    "idempotency_key" TEXT,
    "mandate_document_id" UUID,
    "mandate_signature_id" UUID,
    "mandate_signed_at" TIMESTAMPTZ(3),
    "fee_total" INTEGER NOT NULL DEFAULT 0,
    "fee_debit_attempted_at" TIMESTAMPTZ(3),
    "fee_paid_at" TIMESTAMPTZ(3),
    "fee_debit_reference" UUID,
    "version" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "case_filings_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "case_filings_sequence_key" ON "case_filings"("sequence");

-- CreateIndex
CREATE UNIQUE INDEX "case_filings_number_key" ON "case_filings"("number");

-- CreateIndex
CREATE UNIQUE INDEX "case_filings_fee_debit_reference_key" ON "case_filings"("fee_debit_reference");

-- CreateIndex
CREATE INDEX "case_filings_import_id_idx" ON "case_filings"("import_id");

-- CreateIndex
CREATE UNIQUE INDEX "case_filings_creditor_type_creditor_id_idempotency_key_key" ON "case_filings"("creditor_type", "creditor_id", "idempotency_key");

-- AlterTable : dossier d'un dépôt, et débit unique du dépôt recopié sur chacun de ses dossiers.
ALTER TABLE "recovery_cases" ADD COLUMN     "filing_fee_debit_reference" UUID,
ADD COLUMN     "filing_id" UUID;

-- CreateIndex
CREATE INDEX "recovery_cases_filing_id_idx" ON "recovery_cases"("filing_id");

-- AddForeignKey
ALTER TABLE "recovery_cases" ADD CONSTRAINT "recovery_cases_filing_id_fkey" FOREIGN KEY ("filing_id") REFERENCES "case_filings"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AlterTable : pièces qui prouvent chaque créance.
ALTER TABLE "claims" ADD COLUMN     "evidence_file_ids" UUID[] DEFAULT ARRAY[]::UUID[];

-- Dossiers existants : chaque pièce justificative vaut pour toutes les créances de son dossier (règle
-- de compatibilité du formulaire d'un seul dossier).
UPDATE "claims" AS c
SET "evidence_file_ids" = COALESCE(
  (
    SELECT array_agg(d."file_id" ORDER BY d."created_at", d."id")
    FROM "case_documents" AS d
    WHERE d."case_id" = c."case_id" AND d."kind" = 'evidence' AND d."file_id" IS NOT NULL
  ),
  ARRAY[]::UUID[]
);
