import { type Json, type Page } from '../common/api.ports';

/** Filtres de l'historique des transactions (contrat OpenAPI), tous facultatifs. */
export interface FinanceTransactionFilter {
  activity?: string | undefined;
  category?: string | undefined;
  kind?: string | undefined;
  from?: string | undefined;
  to?: string | undefined;
  holder?: { type: 'user' | 'organization'; id: string } | undefined;
  objectType?: string | undefined;
  objectId?: string | undefined;
  caller?: string | undefined;
}

/** Fichier rendu tel quel au client (export CSV). */
export interface ExportedFile {
  fileName: string;
  contentType: string;
  content: string;
}

/**
 * Vue de la gateway sur la lecture de la finance de wallet (WalletFinanceService, ADR-065) :
 * portefeuille de la plateforme et historique des transactions. wallet revérifie les permissions et
 * force le filtre d'activité de qui n'en lit qu'une.
 */
export interface FinanceApi {
  getPlatformWallet(period: { from?: string | undefined; to?: string | undefined }): Promise<Json>;
  listPlatformWalletStatement(
    page: Page,
    filter: {
      activity?: string | undefined;
      category?: string | undefined;
      from?: string | undefined;
      to?: string | undefined;
    },
  ): Promise<Json>;
  listTransactions(page: Page, filter: FinanceTransactionFilter): Promise<Json>;
  /** `activity` : activité de la route (routes par métier) ; une autre est rendue introuvable. */
  getTransaction(transactionId: string, activity?: string): Promise<Json>;
  /** Export complet d'une période : les morceaux rendus par wallet, mis bout à bout. */
  exportTransactions(filter: FinanceTransactionFilter & { from: string; to: string }): Promise<ExportedFile>;
}
