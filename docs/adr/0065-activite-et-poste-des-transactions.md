# ADR-065 — Activité et poste des transactions, portefeuille de la plateforme

**Statut** : Proposé (2026-11-27). Décisions du responsable du 27/11/2026 reprises au point 1 ; le
reste est à valider.

## Contexte

Le grand livre de `wallet` (ADR-042, ADR-046, ADR-055, ADR-060) sait ce que KSP détient et ce qu'il
doit, mais pas ce que chaque activité lui a rapporté : tout débit d'un portefeuille prépayé crédite
`ksp:service_revenue`, que le service payé soit une séance de Nettoyage, une facture ou des frais de
dossier du Recouvrement. La finance ne lit aujourd'hui qu'une vue d'ensemble des soldes et le relevé
d'un titulaire à la fois, sans filtre de date, d'activité ni de sorte.

Une transaction porte déjà de quoi la classer : sa sorte (`kind`), le service qui l'a écrite
(`caller`), l'objet payé (`object_type`, `object_part`) et le type du titulaire (`holder_type`). Le
grand livre est verrouillé par la base : ni mise à jour, ni suppression, ni vidage (ADR-048).

## Décision

1. **Décisions du responsable (27/11/2026).** Dans le Nettoyage il n'y a pas de commission : KSP gagne
   le prix des séances et les frais de visite. Chaque transaction est classée par activité, et les
   routes séparent les activités. **Le circuit de l'argent ne change pas** : mêmes comptes, mêmes
   écritures, mêmes soldes. La finance et le super administrateur voient tout ; l'administrateur d'un
   métier ne voit que son métier. Rien n'est caché à la finance.
2. **Activité et poste.** Activités : `cleaning`, `recovery`, `wallet` (ce qui n'appartient à aucun
   métier). Postes, liste fermée :
   - `cleaning` : `visit_fee`, `session` (séance payée par un particulier), `organization_invoice`
     (facture payée par une entreprise), `customer_invoice` (facture payée par un particulier),
     `credit` (avoir, geste commercial, crédit de réclamation, remboursement : en moins) ;
   - `recovery` : `commission_invoiced`, `case_fee`, `study_fee`, `credit` (remboursement de frais ou
     de commission : en moins), `provision` (argent du créancier), `collection`, `payout` ;
   - `wallet` : `top_up`, `withdrawal`, `manual_credit` (crédit saisi par la finance), `other`.
     La commission retenue à l'encaissement (`commission_deducted`) est un **poste de produit** : c'est
     la ligne `ksp:commission` d'un encaissement, dont la transaction reste classée `collection`.
3. **Règle de classement : une fonction pure du domaine** (`classify`,
   `services/wallet/src/domain/classification.ts`), testée cas par cas. Un cas inconnu n'est jamais
   refusé : il est classé `wallet` / `other` et signalé au journal à l'écriture, pour que la règle soit
   complétée.
4. **Stockage : deux colonnes calculées par la base** (`activity` et `category` de
   `ledger_transactions`, `GENERATED ALWAYS AS … STORED`), à partir d'une fonction SQL immuable,
   `ledger_classification`, qui reprend la règle du domaine. Aucune requête de l'application n'écrit
   ces colonnes, et la base refuse qu'on les écrive. Les transactions déjà écrites sont classées par
   la migration, les nouvelles à leur insertion. L'ajout d'une colonne calculée réécrit la table sans
   `UPDATE` : les déclencheurs d'immuabilité restent en place et ne sont pas contournés. Un test
   d'intégration compare la base et le domaine sur toutes les combinaisons (6 240), et vérifie
   qu'aucun solde ni aucune écriture ne change au passage de la migration.
5. **Produits et argent de tiers.** Les produits de KSP sont les lignes des comptes
   `ksp:service_revenue` et `ksp:commission`, et rien d'autre. Les portefeuilles prépayés, les fonds
   dus aux créanciers, les provisions du recouvrement (`ksp:recovery_provisions`), les reversements et
   les retraits en cours ne sont jamais comptés comme un gain. Le portefeuille de la plateforme rend
   le contrôle avec ses chiffres : gain depuis l'origine = somme des soldes des deux comptes de
   produit ; fonds détenus (`ksp:collections` + `ksp:prepaid_funds`) = gain + argent de tiers. Gains
   et soldes sont lus au même instant (transaction à instantané).
6. **Routes de lecture** (`WalletFinanceService`, gateway seulement) :
   `GET /api/v1/admin/finance/platform-wallet`, son relevé, `GET /api/v1/admin/finance/transactions`,
   son détail, son export CSV (93 jours au plus, par morceaux), et une paire de routes par métier
   (`/api/v1/admin/finance/cleaning/transactions`, `/api/v1/admin/finance/recovery/transactions`), qui
   appellent les mêmes méthodes gRPC sous une autre permission.
7. **Droits par permission** (ADR-057), et non par rôle : `wallet.platform_wallet.read`,
   `wallet.transactions.read`, `wallet.transactions.export`, `wallet.transactions.read_cleaning`,
   `wallet.transactions.read_recovery`. `wallet` déclare ce catalogue à identity à chaque démarrage ;
   la déclaration et sa reprise passent dans le kit (`PermissionCatalogRegistration`), `cleaning`
   gardant le même comportement. Rôles livrés par défaut : `finance_officer` reçoit tout,
   `cleaning_admin` et `recovery_admin` la lecture de leur activité. Le service revérifie : qui n'a
   que la permission d'une activité ne reçoit que cette activité, quel que soit le filtre envoyé. Ces
   permissions ne valent que partout, jamais dans une commune seulement.

## Alternatives écartées

- **Table d'étiquettes à côté du grand livre**, remplie par l'application : une transaction peut
  exister sans étiquette (ancienne version du service pendant un déploiement, reprise en retard), il
  faut une tâche de rattrapage, et chaque lecture doit prévoir l'absence. La colonne calculée ne peut
  ni manquer ni diverger de la ligne qu'elle classe. Contrepartie acceptée : la règle existe deux fois
  (domaine et SQL), tenues égales par un test.
- **Colonnes ordinaires écrites par l'application** : il faudrait mettre à jour les transactions déjà
  écrites, ce que le grand livre interdit.
- **Vue ou expression calculée à chaque lecture** : pas d'index simple sur l'activité et le poste.
- **Comptes de produit par activité** (`ksp:cleaning_revenue`…) : change le circuit de l'argent et les
  invariants, refusé par le responsable.
- **Une seule route de transactions pour tous, avec plusieurs permissions possibles** : la gateway
  n'exige qu'une permission par route ; les routes par métier gardent cette règle.

## Conséquences

- `wallet` : migration `0011_transaction_activity` (fonction, deux colonnes calculées, quatre index).
  Elle réécrit `ledger_transactions` et pose un verrou exclusif le temps de la réécriture : à passer
  hors des heures de charge. Variables `IDENTITY_GRPC_URL` et `WALLET_CATALOG_REGISTRATION_RETRY_MS`.
- **Changer la règle** (nouvel objet payé, nouveau métier) : modifier `classify` et ses tests, puis une
  migration qui remplace la fonction **et recrée les deux colonnes** (une colonne calculée n'est pas
  recalculée quand sa fonction change). Tant que la règle n'est pas complétée, le cas est lisible sous
  `wallet` / `other`.
- Les reversements sont classés `recovery` parce que seul le Recouvrement détient des fonds de
  créanciers (`WALLET_LEDGER_CALLERS`). Un autre métier qui encaisserait pour des tiers demandera
  d'étendre la règle.
- Le gain depuis l'origine est recalculé à chaque lecture sur les lignes des comptes de produit (deux
  comptes, un index) : suffisant aujourd'hui, à remplacer par des cumuls tenus si le volume l'exige.
- `gateway` : neuf routes gardées par permission, double authentification du back-office. La vue
  d'ensemble existante rend les retraits en cours dans un champ à part (`withdrawalsInTransit`),
  comme les provisions : l'énumération publiée de `internalAccounts` ne change pas.

## À valider

- Le poste `customer_invoice` (facture payée par un particulier), ajouté pour que la somme des postes
  reste exacte.
- Les crédits saisis par la finance sans objet (`manual_credit`) sortent des produits sous l'activité
  `wallet` : ils ne sont rattachés à aucun métier tant que la saisie ne porte pas d'objet.
- Pas de permission par activité pour `wallet` (recharges, retraits) : ces lignes ne se lisent qu'avec
  `wallet.transactions.read`.
