-- Débit de la provision d'un devis marqué avant l'appel à wallet (revue de l'argent du 2026-12-02) :
-- posé à l'accord du créancier, levé avec la provision enregistrée ou au remboursement du débit. Un
-- devis qui n'attend plus de décision avec cette marque est rapproché par la tâche du contentieux
-- (même clé rejouée chez wallet, puis débit rendu) : aucun argent ne reste sur le compte des
-- provisions sans provision enregistrée.

-- AlterTable
ALTER TABLE "fee_quotes" ADD COLUMN     "debit_requested_at" TIMESTAMPTZ(3);

-- Devis à rapprocher (tâche) : index partiel, écrit à la main.
CREATE INDEX "fee_quotes_debit_requested_idx" ON "fee_quotes" ("debit_requested_at") WHERE "debit_requested_at" IS NOT NULL;
