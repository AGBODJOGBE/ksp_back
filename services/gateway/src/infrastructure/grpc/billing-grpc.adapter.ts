import { type Metadata } from '@grpc/grpc-js';
import { type billingV1, type moneyV1 } from '@ksp/contracts';
import { AppError, type GrpcCaller } from '@ksp/platform';
import { Logger } from '@nestjs/common';
import { type Observable } from 'rxjs';
import {
  type BillingApi,
  type CommissionInvoiceFilters,
  type InvoiceFilters,
  type InvoicePaymentInput,
} from '../../application/billing/billing.ports';
import { type Json, type Page } from '../../application/common/api.ports';
import { toUpstreamError } from './upstream-error';

export interface BillingClients {
  invoices: billingV1.BillingServiceClient;
  admin: billingV1.BillingAdminServiceClient;
}

/** Réponse de billing qui ne respecte pas le contrat : erreur interne, jamais transmise telle quelle. */
const malformed = (what: string) =>
  new AppError('INTERNAL', 'GATEWAY_UPSTREAM_ERROR', `Réponse de billing inattendue (${what}).`);
const orNull = (value: string | undefined): string | null => (value ? value : null);
const money = (value: moneyV1.Money | undefined) =>
  value ? { amount: value.amount, currency: value.currency } : { amount: 0, currency: 'XOF' };
const page = (value: Page): billingV1.Page => ({ limit: value.limit ?? 0, cursor: value.cursor ?? '' });

/** Traduction d'une facture ksp.billing.v1 vers le JSON du contrat OpenAPI. */
export function presentInvoice(value: billingV1.Invoice | undefined) {
  if (!value) throw malformed('facture');
  return {
    id: value.id,
    number: value.number,
    status: value.status,
    customerId: value.customerId,
    organizationId: orNull(value.organizationId),
    source: value.source,
    contractId: value.contractId,
    periodIndex: value.periodIndex,
    periodStart: value.periodStart,
    periodEnd: value.periodEnd,
    lines: value.lines.map((line) => ({
      label: line.label,
      quantity: line.quantity,
      unitPrice: money(line.unitPrice),
      amount: money(line.amount),
    })),
    total: money(value.total),
    paid: money(value.paid),
    balance: money(value.balance),
    issuedAt: value.issuedAt,
    dueAt: value.dueAt,
    paidAt: orNull(value.paidAt),
    payments: value.payments.map((payment) => ({
      id: payment.id,
      amount: money(payment.amount),
      method: payment.method,
      reference: orNull(payment.reference),
      recordedBy: payment.recordedBy,
      recordedAt: payment.recordedAt,
    })),
    // En-tête copié à l'émission ; null pour un particulier ou une facture émise avant.
    organization: value.organization
      ? {
          legalName: value.organization.legalName,
          address: value.organization.address,
          ifu: value.organization.ifu,
          rccm: orNull(value.organization.rccm),
        }
      : null,
  };
}

export function presentBillingSettings(value: billingV1.BillingSettings | undefined) {
  if (!value) throw malformed('réglages');
  return {
    paymentTermDays: value.paymentTermDays,
    updatedBy: orNull(value.updatedBy),
    updatedAt: orNull(value.updatedAt),
  };
}

const list = (res: { invoices: billingV1.Invoice[]; nextCursor: string }) => ({
  data: res.invoices.map(presentInvoice),
  nextCursor: res.nextCursor || null,
});

const party = (value: billingV1.BillingParty | undefined, what: string) => {
  if (!value) throw malformed(what);
  return { type: value.type, id: value.id };
};

/**
 * Recouvrement (ADR-064) : facture de commission ksp.billing.v1 vers le JSON du contrat OpenAPI.
 * Montants hors taxe ; débit automatique et en-tête absents (message vide) → null.
 */
export function presentCommissionInvoice(value: billingV1.CommissionInvoice | undefined) {
  if (!value) throw malformed('facture de commission');
  return {
    id: value.id,
    number: value.number,
    status: value.status,
    creditor: party(value.creditor, 'créancier'),
    period: value.period,
    periodStart: value.periodStart,
    periodEnd: value.periodEnd,
    lines: value.lines.map((line) => ({
      caseId: line.caseId,
      caseNumber: line.caseNumber,
      collectionId: line.collectionId,
      receivedAt: line.receivedAt,
      receivedOn: line.receivedOn,
      source: line.source,
      gross: money(line.gross),
      commission: money(line.commission),
      settlement: line.settlement,
    })),
    totalCollected: money(value.totalCollected),
    commissionDeducted: money(value.commissionDeducted),
    commissionInvoiced: money(value.commissionInvoiced),
    commissionTotal: money(value.commissionTotal),
    balance: money(value.balance),
    amountsExcludingTax: value.amountsExcludingTax,
    issuedAt: value.issuedAt,
    paidAt: orNull(value.paidAt),
    walletTransactionId: orNull(value.walletTransactionId),
    debit: value.debit
      ? {
          attempts: value.debit.attempts,
          lastAttemptAt: orNull(value.debit.lastAttemptAt),
          nextAttemptAt: orNull(value.debit.nextAttemptAt),
          lastFailure: orNull(value.debit.lastFailure),
          missing: value.debit.missing ? money(value.debit.missing) : null,
        }
      : null,
    organization: value.organization
      ? {
          legalName: value.organization.legalName,
          address: value.organization.address,
          ifu: value.organization.ifu,
          rccm: orNull(value.organization.rccm),
        }
      : null,
  };
}

/** Recouvrement (ADR-064) : reçu des frais ksp.billing.v1 vers le JSON du contrat OpenAPI. */
export function presentFeeReceipt(value: billingV1.FeeReceipt) {
  return {
    id: value.id,
    number: value.number,
    kind: value.kind,
    payer: party(value.payer, 'titulaire'),
    caseId: value.caseId,
    caseNumber: orNull(value.caseNumber),
    label: value.label,
    amount: money(value.amount),
    paidAt: value.paidAt,
    issuedAt: value.issuedAt,
    walletTransactionId: value.walletTransactionId,
  };
}

/** Avoir sur une facture émise (R-PE-07) : montants positifs. */
export function presentCreditNote(value: billingV1.CreditNote) {
  return {
    id: value.id,
    number: value.number,
    invoiceId: value.invoiceId,
    invoiceNumber: value.invoiceNumber,
    customerId: value.customerId,
    organizationId: orNull(value.organizationId),
    lines: value.lines.map((line) => ({
      label: line.label,
      quantity: line.quantity,
      unitPrice: money(line.unitPrice),
      amount: money(line.amount),
    })),
    total: money(value.total),
    reason: value.reason,
    issuedBy: value.issuedBy,
    issuedAt: value.issuedAt,
    appliedToBalance: money(value.appliedToBalance),
    creditedToWallet: money(value.creditedToWallet),
  };
}

const commissionList = (res: { commissionInvoices: billingV1.CommissionInvoice[]; nextCursor: string }) => ({
  data: res.commissionInvoices.map(presentCommissionInvoice),
  nextCursor: res.nextCursor || null,
});

/**
 * Client gRPC de billing : délai, coupe-circuit et jeton de service par GrpcCaller. Seules les
 * lectures sont rejouées ; une écriture (paiement, réglages) ne l'est jamais.
 */
export class BillingGrpcAdapter implements BillingApi {
  private readonly logger = new Logger('BillingGrpc');

  constructor(
    private readonly clients: BillingClients,
    private readonly caller: GrpcCaller,
  ) {}

  async listMyInvoices(value: Page, status: string | undefined): Promise<Json> {
    return list(
      await this.read('listMyInvoices', (m) =>
        this.clients.invoices.listMyInvoices({ page: page(value), status: status ?? '' }, m),
      ),
    );
  }

  async getMyInvoice(id: string): Promise<Json> {
    const res = await this.read('getMyInvoice', (m) =>
      this.clients.invoices.getMyInvoice({ invoiceId: id }, m),
    );
    return presentInvoice(res.invoice);
  }

  async payMyInvoiceFromWallet(id: string, idempotencyKey: string): Promise<Json> {
    // Idempotent par clé chez billing et wallet : rejouable après une panne.
    const res = await this.call(
      'payMyInvoiceFromWallet',
      (m) => this.clients.invoices.payMyInvoiceFromWallet({ invoiceId: id, idempotencyKey }, m),
      { idempotent: true },
    );
    return presentInvoice(res.invoice);
  }

  async listInvoices(value: Page, filters: InvoiceFilters): Promise<Json> {
    return list(
      await this.read('listInvoices', (m) =>
        this.clients.admin.listInvoices(
          {
            page: page(value),
            status: filters.status ?? '',
            customerId: filters.customerId ?? '',
            organizationId: filters.organizationId ?? '',
            contractId: filters.contractId ?? '',
            periodFrom: filters.from ?? '',
            periodTo: filters.to ?? '',
          },
          m,
        ),
      ),
    );
  }

  async getInvoice(id: string): Promise<Json> {
    const res = await this.read('getInvoice', (m) => this.clients.admin.getInvoice({ invoiceId: id }, m));
    return presentInvoice(res.invoice);
  }

  async recordInvoicePayment(id: string, input: InvoicePaymentInput): Promise<Json> {
    const res = await this.write('recordInvoicePayment', (m) =>
      this.clients.admin.recordInvoicePayment(
        {
          invoiceId: id,
          amount: { amount: input.amount, currency: 'XOF' },
          method: input.method,
          reference: input.reference ?? '',
          idempotencyKey: input.idempotencyKey ?? '',
        },
        m,
      ),
    );
    return presentInvoice(res.invoice);
  }

  async getSettings(): Promise<Json> {
    const res = await this.read('getBillingSettings', (m) => this.clients.admin.getBillingSettings({}, m));
    return presentBillingSettings(res.settings);
  }

  async updateSettings(input: { paymentTermDays: number }): Promise<Json> {
    const res = await this.write('updateBillingSettings', (m) =>
      this.clients.admin.updateBillingSettings({ settings: { ...input, updatedBy: '', updatedAt: '' } }, m),
    );
    return presentBillingSettings(res.settings);
  }

  // --- Recouvrement (ADR-064) : lectures seulement ---------------------------------------------

  async listMyCommissionInvoices(value: Page, filters: CommissionInvoiceFilters): Promise<Json> {
    return commissionList(
      await this.read('listMyCommissionInvoices', (m) =>
        this.clients.invoices.listMyCommissionInvoices(
          { page: page(value), status: filters.status ?? '', period: filters.period ?? '' },
          m,
        ),
      ),
    );
  }

  async getMyCommissionInvoice(id: string): Promise<Json> {
    const res = await this.read('getMyCommissionInvoice', (m) =>
      this.clients.invoices.getMyCommissionInvoice({ invoiceId: id }, m),
    );
    return presentCommissionInvoice(res.commissionInvoice);
  }

  async listMyFeeReceipts(value: Page, caseId: string | undefined): Promise<Json> {
    const res = await this.read('listMyFeeReceipts', (m) =>
      this.clients.invoices.listMyFeeReceipts({ page: page(value), caseId: caseId ?? '' }, m),
    );
    return { data: res.receipts.map(presentFeeReceipt), nextCursor: res.nextCursor || null };
  }

  async listCommissionInvoices(value: Page, filters: CommissionInvoiceFilters): Promise<Json> {
    return commissionList(
      await this.read('listCommissionInvoices', (m) =>
        this.clients.admin.listCommissionInvoices(
          {
            page: page(value),
            status: filters.status ?? '',
            period: filters.period ?? '',
            creditorId: filters.creditorId ?? '',
          },
          m,
        ),
      ),
    );
  }

  async listCreditNotes(
    value: Page,
    filters: {
      invoiceId?: string | undefined;
      customerId?: string | undefined;
      organizationId?: string | undefined;
    },
  ): Promise<Json> {
    const res = await this.read('listCreditNotes', (m) =>
      this.clients.admin.listCreditNotes(
        {
          page: page(value),
          invoiceId: filters.invoiceId ?? '',
          customerId: filters.customerId ?? '',
          organizationId: filters.organizationId ?? '',
        },
        m,
      ),
    );
    return { data: res.creditNotes.map(presentCreditNote), nextCursor: res.nextCursor || null };
  }

  async getCommissionInvoice(id: string): Promise<Json> {
    const res = await this.read('getCommissionInvoice', (m) =>
      this.clients.admin.getCommissionInvoice({ invoiceId: id }, m),
    );
    return presentCommissionInvoice(res.commissionInvoice);
  }

  // --- Appels -----------------------------------------------------------------------------------

  private read<T>(name: string, invoke: (metadata: Metadata) => Observable<T>): Promise<T> {
    return this.call(name, invoke, { idempotent: true });
  }

  private write<T>(name: string, invoke: (metadata: Metadata) => Observable<T>): Promise<T> {
    return this.call(name, invoke, {});
  }

  private async call<T>(
    name: string,
    invoke: (metadata: Metadata) => Observable<T>,
    options: { idempotent?: boolean },
  ): Promise<T> {
    try {
      return await this.caller.call(name, invoke, options);
    } catch (error) {
      const upstream = toUpstreamError('billing', error);
      if (upstream.code !== (error as AppError)?.code) {
        this.logger.warn(`billing.${name} : ${(error as AppError)?.code ?? 'erreur'} → ${upstream.code}`);
      }
      throw upstream;
    }
  }
}
