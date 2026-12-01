import { AppError } from '@ksp/platform';
import { billingV1, commonV1 } from '@ksp/contracts';
import { Controller, Inject } from '@nestjs/common';
import { parsePage } from '../../application/shared/validation';
import { BILLING_USE_CASES, type BillingUseCases } from '../../application/use-cases';
import { presentInvoice, presentSettings } from './presenters';
// Lot F : avoirs.
import { MONTHLY_USE_CASES, type MonthlyBillingUseCases } from '../../application/monthly/use-cases';
import { parseLines, presentCreditNote, presentCreditNoteResult } from './monthly-presenters';
// Recouvrement (ADR-064) : factures de commission et reçus des frais.
import {
  RECOVERY_BILLING_USE_CASES,
  type RecoveryBillingUseCases,
} from '../../application/recovery/use-cases';
import { presentCommissionInvoice, presentFeeReceipt } from './recovery-presenters';

/** Méthodes du contrat v2 (CDC Nettoyage v2) pas encore livrées : réponse NOT_IMPLEMENTED. */
function notImplemented(method: string): Promise<never> {
  return Promise.reject(
    AppError.notImplemented('BILLING_NOT_IMPLEMENTED', `La méthode ${method} n'est pas encore disponible.`),
  );
}

/**
 * ksp.common.v1.ObligationService, interrogé par identity avant la suppression d'un compte
 * (UC-ID-11, ADR-036) : factures du Nettoyage, puis factures de commission du recouvrement
 * (ADR-064). Le contrôle de l'appelant est fait par les cas d'usage.
 */
@Controller()
@commonV1.ObligationServiceControllerMethods()
export class ObligationGrpcController implements commonV1.ObligationServiceController {
  constructor(
    @Inject(BILLING_USE_CASES) private readonly useCases: BillingUseCases,
    @Inject(RECOVERY_BILLING_USE_CASES) private readonly recovery: RecoveryBillingUseCases,
  ) {}

  async hasPendingObligations(
    request: commonV1.HasPendingObligationsRequest,
  ): Promise<commonV1.HasPendingObligationsResponse> {
    const obligations = [
      ...(await this.useCases.hasPendingObligations.execute({ userId: request.userId })),
      ...(await this.recovery.hasPendingObligations.execute({
        userId: request.userId,
        organizationId: request.organizationId,
      })),
    ];
    return { hasPending: obligations.length > 0, obligations };
  }
}

/** Adaptateur gRPC de l'espace client : « Mes factures ». Aucune règle métier ici. */
@Controller()
@billingV1.BillingServiceControllerMethods()
export class BillingGrpcController implements billingV1.BillingServiceController {
  constructor(
    @Inject(BILLING_USE_CASES) private readonly useCases: BillingUseCases,
    // Recouvrement (ADR-064).
    @Inject(RECOVERY_BILLING_USE_CASES) private readonly recovery: RecoveryBillingUseCases,
  ) {}

  async listMyInvoices(request: billingV1.ListMyInvoicesRequest): Promise<billingV1.ListMyInvoicesResponse> {
    const page = await this.useCases.listMyInvoices.execute({
      page: parsePage(request.page),
      status: request.status,
    });
    return { invoices: page.items.map(presentInvoice), nextCursor: page.nextCursor ?? '' };
  }

  async getMyInvoice(request: billingV1.GetMyInvoiceRequest): Promise<billingV1.GetMyInvoiceResponse> {
    return { invoice: presentInvoice(await this.useCases.getMyInvoice.execute(request.invoiceId)) };
  }

  async payMyInvoiceFromWallet(
    request: billingV1.PayMyInvoiceFromWalletRequest,
  ): Promise<billingV1.PayMyInvoiceFromWalletResponse> {
    const invoice = await this.useCases.payMyInvoiceFromWallet.execute({
      invoiceId: request.invoiceId,
      idempotencyKey: request.idempotencyKey,
    });
    return { invoice: presentInvoice(invoice) };
  }

  payMyInvoiceByMobileMoney(): Promise<billingV1.PayMyInvoiceByMobileMoneyResponse> {
    return notImplemented('PayMyInvoiceByMobileMoney');
  }

  getMyBillingPreferences(): Promise<billingV1.GetMyBillingPreferencesResponse> {
    return notImplemented('GetMyBillingPreferences');
  }

  updateMyBillingPreferences(): Promise<billingV1.UpdateMyBillingPreferencesResponse> {
    return notImplemented('UpdateMyBillingPreferences');
  }

  // Recouvrement (ADR-064).
  async listMyCommissionInvoices(
    request: billingV1.ListMyCommissionInvoicesRequest,
  ): Promise<billingV1.ListMyCommissionInvoicesResponse> {
    const page = await this.recovery.listMyCommissionInvoices.execute({
      page: parsePage(request.page),
      status: request.status,
      period: request.period,
    });
    return {
      commissionInvoices: page.items.map(presentCommissionInvoice),
      nextCursor: page.nextCursor ?? '',
    };
  }

  async getMyCommissionInvoice(
    request: billingV1.GetMyCommissionInvoiceRequest,
  ): Promise<billingV1.GetMyCommissionInvoiceResponse> {
    return {
      commissionInvoice: presentCommissionInvoice(
        await this.recovery.getMyCommissionInvoice.execute(request.invoiceId),
      ),
    };
  }

  async listMyFeeReceipts(
    request: billingV1.ListMyFeeReceiptsRequest,
  ): Promise<billingV1.ListMyFeeReceiptsResponse> {
    const page = await this.recovery.listMyFeeReceipts.execute({
      page: parsePage(request.page),
      caseId: request.caseId,
    });
    return { receipts: page.items.map(presentFeeReceipt), nextCursor: page.nextCursor ?? '' };
  }
}

/** Adaptateur gRPC du back-office : factures, paiement manuel, réglages. Droits vérifiés par les cas d'usage. */
@Controller()
@billingV1.BillingAdminServiceControllerMethods()
export class BillingAdminGrpcController implements billingV1.BillingAdminServiceController {
  constructor(
    @Inject(BILLING_USE_CASES) private readonly useCases: BillingUseCases,
    // Lot F : avoirs saisis par la finance.
    @Inject(MONTHLY_USE_CASES) private readonly monthly: MonthlyBillingUseCases,
    // Recouvrement (ADR-064) : factures de commission.
    @Inject(RECOVERY_BILLING_USE_CASES) private readonly recovery: RecoveryBillingUseCases,
  ) {}

  async listInvoices(request: billingV1.ListInvoicesRequest): Promise<billingV1.ListInvoicesResponse> {
    const page = await this.useCases.listInvoices.execute({
      page: parsePage(request.page),
      status: request.status,
      customerId: request.customerId,
      organizationId: request.organizationId,
      contractId: request.contractId,
      periodFrom: request.periodFrom,
      periodTo: request.periodTo,
    });
    return { invoices: page.items.map(presentInvoice), nextCursor: page.nextCursor ?? '' };
  }

  async getInvoice(request: billingV1.GetInvoiceRequest): Promise<billingV1.GetInvoiceResponse> {
    return { invoice: presentInvoice(await this.useCases.getInvoice.execute(request.invoiceId)) };
  }

  async recordInvoicePayment(
    request: billingV1.RecordInvoicePaymentRequest,
  ): Promise<billingV1.RecordInvoicePaymentResponse> {
    const invoice = await this.useCases.recordInvoicePayment.execute({
      invoiceId: request.invoiceId,
      amount: Number(request.amount?.amount ?? 0),
      method: request.method,
      reference: request.reference,
      idempotencyKey: request.idempotencyKey,
    });
    return { invoice: presentInvoice(invoice) };
  }

  async getBillingSettings(): Promise<billingV1.GetBillingSettingsResponse> {
    return { settings: presentSettings(await this.useCases.getSettings.execute()) };
  }

  async updateBillingSettings(
    request: billingV1.UpdateBillingSettingsRequest,
  ): Promise<billingV1.UpdateBillingSettingsResponse> {
    const saved = await this.useCases.updateSettings.execute({
      paymentTermDays: request.settings?.paymentTermDays ?? 0,
    });
    return { settings: presentSettings(saved) };
  }

  // Lot F (R-PE-07).
  async issueAdminCreditNote(
    request: billingV1.IssueAdminCreditNoteRequest,
  ): Promise<billingV1.IssueAdminCreditNoteResponse> {
    const result = await this.monthly.issueAdminCreditNote.execute({
      idempotencyKey: request.idempotencyKey,
      invoiceId: request.invoiceId,
      lines: parseLines(request.lines),
      reason: request.reason,
    });
    return presentCreditNoteResult(result);
  }

  async listCreditNotes(
    request: billingV1.ListCreditNotesRequest,
  ): Promise<billingV1.ListCreditNotesResponse> {
    const page = await this.monthly.listCreditNotes.execute({
      page: parsePage(request.page),
      invoiceId: request.invoiceId,
      customerId: request.customerId,
      organizationId: request.organizationId,
    });
    return { creditNotes: page.items.map(presentCreditNote), nextCursor: page.nextCursor ?? '' };
  }

  // Recouvrement (ADR-064).
  async listCommissionInvoices(
    request: billingV1.ListCommissionInvoicesRequest,
  ): Promise<billingV1.ListCommissionInvoicesResponse> {
    const page = await this.recovery.listCommissionInvoices.execute({
      page: parsePage(request.page),
      status: request.status,
      period: request.period,
      creditorId: request.creditorId,
    });
    return {
      commissionInvoices: page.items.map(presentCommissionInvoice),
      nextCursor: page.nextCursor ?? '',
    };
  }

  async getCommissionInvoice(
    request: billingV1.GetCommissionInvoiceRequest,
  ): Promise<billingV1.GetCommissionInvoiceResponse> {
    return {
      commissionInvoice: presentCommissionInvoice(
        await this.recovery.getCommissionInvoice.execute(request.invoiceId),
      ),
    };
  }
}

/**
 * InvoicePaymentDueService : reste dû d'une facture, réservé au service payment (ADR-031). Le
 * contrôle de l'appelant est fait par le cas d'usage.
 */
@Controller()
@billingV1.InvoicePaymentDueServiceControllerMethods()
export class InvoicePaymentDueGrpcController implements billingV1.InvoicePaymentDueServiceController {
  constructor(@Inject(BILLING_USE_CASES) private readonly useCases: BillingUseCases) {}

  async getInvoiceAmountDue(
    request: billingV1.GetInvoiceAmountDueRequest,
  ): Promise<billingV1.GetInvoiceAmountDueResponse> {
    const due = await this.useCases.getInvoiceAmountDue.execute(request.invoiceId);
    const xof = (amount: number) => ({ amount, currency: 'XOF' });
    return {
      invoiceId: due.invoice.id,
      number: due.invoice.number,
      customerId: due.invoice.customerId,
      organizationId: due.invoice.organizationId ?? '',
      status: due.invoice.status,
      total: xof(due.invoice.total),
      paid: xof(due.paid),
      balance: xof(due.balance),
      onlinePaymentIds: due.onlinePaymentIds,
    };
  }
}

/**
 * WalletDebitCheckService : débit du portefeuille enregistré sur une facture ?, réservé au service
 * wallet (ADR-048). Le contrôle de l'appelant est fait par le cas d'usage.
 */
@Controller()
@billingV1.WalletDebitCheckServiceControllerMethods()
export class WalletDebitCheckGrpcController implements billingV1.WalletDebitCheckServiceController {
  constructor(@Inject(BILLING_USE_CASES) private readonly useCases: BillingUseCases) {}

  async getWalletDebitStatus(
    request: billingV1.GetWalletDebitStatusRequest,
  ): Promise<billingV1.GetWalletDebitStatusResponse> {
    return {
      recorded: await this.useCases.getWalletDebitStatus.execute({
        invoiceId: request.invoiceId,
        transactionId: request.transactionId,
      }),
    };
  }
}

/**
 * InvoiceIssuanceService (v2) : émission des factures de séance, des reçus de frais de visite et des
 * avoirs, réservée à cleaning (appelant contrôlé par le cas d'usage). IssueInvoice : lot E ;
 * avoirs : lot F.
 */
@Controller()
@billingV1.InvoiceIssuanceServiceControllerMethods()
export class InvoiceIssuanceGrpcController implements billingV1.InvoiceIssuanceServiceController {
  constructor(
    @Inject(BILLING_USE_CASES) private readonly useCases: BillingUseCases,
    // Lot F : avoirs demandés par cleaning.
    @Inject(MONTHLY_USE_CASES) private readonly monthly: MonthlyBillingUseCases,
  ) {}

  async issueInvoice(request: billingV1.IssueInvoiceRequest): Promise<billingV1.IssueInvoiceResponse> {
    const { invoice, created } = await this.useCases.issueInvoice.execute(request);
    return { invoice: presentInvoice(invoice), created };
  }

  // Lot F (R-PE-07, R-RC-03).
  async issueCreditNote(
    request: billingV1.IssueCreditNoteRequest,
  ): Promise<billingV1.IssueCreditNoteResponse> {
    const result = await this.monthly.issueCreditNote.execute({
      idempotencyKey: request.idempotencyKey,
      invoiceId: request.invoiceId,
      lines: parseLines(request.lines),
      reason: request.reason,
      source: request.sourceObject?.objectType
        ? { objectType: request.sourceObject.objectType, objectId: request.sourceObject.objectId }
        : null,
    });
    return presentCreditNoteResult(result);
  }
}
