-- ADR-065 : activité et poste de chaque transaction, pour que la finance lise ce que chaque activité a
-- rapporté à KSP. Le circuit de l'argent ne change pas : aucun compte, aucune écriture, aucun solde
-- n'est modifié. Les deux colonnes sont calculées par la base à partir de ce que la transaction porte
-- déjà (sorte, appelant, objet payé, type du titulaire) : aucune requête de l'application ne les
-- écrit, et les transactions déjà écrites sont classées par cette migration comme les nouvelles le
-- seront à leur insertion. L'ajout d'une colonne calculée réécrit la table sans UPDATE : les
-- déclencheurs d'immuabilité (ADR-048) restent en place et ne sont pas contournés.
--
-- Même règle que classify() du domaine (services/wallet/src/domain/classification.ts) ; un test
-- d'intégration compare les deux sur tous les cas. Un cas inconnu est classé « wallet/other », jamais
-- refusé. Changer la règle : nouvelle migration qui remplace la fonction ET recrée les deux colonnes
-- (une colonne calculée n'est pas recalculée quand sa fonction change).
CREATE FUNCTION ledger_classification(
  p_kind TEXT,
  p_caller TEXT,
  p_object_type TEXT,
  p_object_part TEXT,
  p_holder_type TEXT
) RETURNS TEXT LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE
    -- Fonds des créanciers (ADR-042) : encaissement et son annulation, reversement.
    WHEN p_kind IN ('collection', 'reversal') AND p_caller = 'recovery' THEN 'recovery/collection'
    WHEN p_kind IN ('payout_hold', 'payout_settlement', 'payout_release') AND p_caller = 'wallet'
      THEN 'recovery/payout'
    -- Hors métier : recharges et retraits.
    WHEN p_kind = 'top_up' AND p_caller = 'wallet' THEN 'wallet/top_up'
    WHEN p_kind IN ('withdrawal_hold', 'withdrawal_settlement', 'withdrawal_release') AND p_caller = 'wallet'
      THEN 'wallet/withdrawal'
    -- Paiement d'un service : le poste vient de l'objet payé.
    WHEN p_kind = 'service_payment' THEN CASE
      WHEN p_caller = 'cleaning' AND p_object_type = 'cleaning_request' AND p_object_part = 'visit_fee'
        THEN 'cleaning/visit_fee'
      WHEN p_caller = 'cleaning' AND p_object_type = 'cleaning_session' THEN 'cleaning/session'
      WHEN p_caller = 'billing' AND p_object_type = 'billing_invoice' AND p_holder_type = 'organization'
        THEN 'cleaning/organization_invoice'
      WHEN p_caller = 'billing' AND p_object_type = 'billing_invoice' THEN 'cleaning/customer_invoice'
      WHEN p_caller = 'billing' AND p_object_type = 'billing_commission_invoice'
        THEN 'recovery/commission_invoiced'
      WHEN p_caller = 'recovery' AND p_object_type = 'recovery_case_fee' THEN 'recovery/case_fee'
      WHEN p_caller = 'recovery' AND p_object_type = 'recovery_study_fee' THEN 'recovery/study_fee'
      -- Argent du créancier (ADR-060, point 10) : jamais un produit.
      WHEN p_caller = 'recovery' AND p_object_type = 'recovery_provision' THEN 'recovery/provision'
      ELSE 'wallet/other'
    END
    -- Remboursement d'un débit, ou crédit décidé par un service : en moins dans l'activité du service.
    WHEN p_kind IN ('refund', 'service_credit') THEN CASE
      WHEN p_caller = 'cleaning' THEN 'cleaning/credit'
      WHEN p_caller = 'billing' AND p_object_type = 'billing_invoice' THEN 'cleaning/credit'
      WHEN p_caller = 'billing' AND p_object_type = 'billing_commission_invoice' THEN 'recovery/credit'
      WHEN p_caller = 'recovery' AND p_kind = 'refund' AND p_object_type = 'recovery_provision'
        THEN 'recovery/provision'
      WHEN p_caller = 'recovery' THEN 'recovery/credit'
      -- Crédit saisi par la finance (remboursement, geste commercial).
      WHEN p_caller = 'wallet' AND p_kind = 'refund' THEN 'wallet/manual_credit'
      ELSE 'wallet/other'
    END
    ELSE 'wallet/other'
  END
$$;

ALTER TABLE "ledger_transactions"
  ADD COLUMN "activity" TEXT NOT NULL GENERATED ALWAYS AS (
    split_part(ledger_classification("kind", "caller", "object_type", "object_part", "holder_type"), '/', 1)
  ) STORED,
  ADD COLUMN "category" TEXT NOT NULL GENERATED ALWAYS AS (
    split_part(ledger_classification("kind", "caller", "object_type", "object_part", "holder_type"), '/', 2)
  ) STORED;

-- Historique de la finance : les plus récentes d'abord, par période, activité et poste, ou sorte.
CREATE INDEX "ledger_transactions_created_at_id_idx" ON "ledger_transactions"("created_at", "id");
CREATE INDEX "ledger_transactions_activity_category_created_at_id_idx"
  ON "ledger_transactions"("activity", "category", "created_at", "id");
CREATE INDEX "ledger_transactions_kind_created_at_id_idx" ON "ledger_transactions"("kind", "created_at", "id");
-- Relevé et gains des comptes de produit, par période.
CREATE INDEX "ledger_entries_account_code_created_at_id_idx"
  ON "ledger_entries"("account_code", "created_at", "id");
