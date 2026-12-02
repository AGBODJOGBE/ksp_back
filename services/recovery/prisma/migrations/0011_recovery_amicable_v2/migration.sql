-- Procédure amiable, deuxième version (ADR-061 amendé le 2026-12-01).
--
-- 1. Lien du débiteur valable jusqu'à la clôture : plus de date de fin tant que le dossier est
--    ouvert ; le jeton est gardé chiffré (ADR-063) pour renvoyer le même lien dans chaque message, et
--    l'empreinte des coordonnées du débiteur pour le remplacer quand l'une d'elles change. Les liens
--    déjà émis (sans jeton chiffré) gardent leur date et sont remplacés au message suivant.
-- 2. Proposition d'échéancier du débiteur toujours validée par le chargé : en attente du chargé,
--    débiteur concerné, contre-proposition liée, motif du refus.

-- AlterTable
ALTER TABLE "debtor_accesses" ALTER COLUMN "expires_at" DROP NOT NULL,
ADD COLUMN     "token_enc" TEXT,
ADD COLUMN     "contacts_fingerprint" TEXT;

-- AlterTable
ALTER TABLE "payment_plans" ADD COLUMN     "awaiting_agent" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "debtor_id" UUID,
ADD COLUMN     "counter_proposal_of" UUID,
ADD COLUMN     "rejection_reason" TEXT;

-- Propositions du débiteur en attente du chargé (« Ma journée ») : index partiel, écrit à la main.
CREATE INDEX "payment_plans_awaiting_agent_idx" ON "payment_plans" ("case_id") WHERE "awaiting_agent";
