import { Controller, Inject, Param, Query, Res } from '@nestjs/common';
import { z } from 'zod';
import { type FinanceApi, type FinanceTransactionFilter } from '../../application/wallet/finance.ports';
import { FINANCE_API } from '../../tokens';
import { dateTime } from './contract-schemas';
import { type GatewayResponse } from './http-types';
import { idFrom, pageFrom, parseParam } from './params';
import { Route } from './route.decorator';

type Query = Record<string, unknown>;

/** Paramètres des routes de lecture de la finance (contrat OpenAPI). */
export const financeParams = {
  activity: z.enum(['cleaning', 'recovery', 'wallet']).optional(),
  category: z
    .enum([
      'visit_fee',
      'session',
      'organization_invoice',
      'customer_invoice',
      'credit',
      'commission_deducted',
      'commission_invoiced',
      'case_fee',
      'study_fee',
      'provision',
      'collection',
      'payout',
      'top_up',
      'withdrawal',
      'manual_credit',
      'other',
    ])
    .optional(),
  kind: z
    .enum([
      'collection',
      'reversal',
      'payout_hold',
      'payout_settlement',
      'payout_release',
      'top_up',
      'service_payment',
      'refund',
      'service_credit',
      'withdrawal_hold',
      'withdrawal_settlement',
      'withdrawal_release',
    ])
    .optional(),
  instant: dateTime.optional(),
  requiredInstant: dateTime,
  holderType: z.enum(['user', 'organization']),
  uuid: z.guid(),
  objectType: z.string().regex(/^[a-z][a-z0-9_]{2,49}$/),
  caller: z.enum(['cleaning', 'billing', 'recovery', 'wallet']).optional(),
};

const periodFrom = (query: Query) => ({
  from: parseParam(financeParams.instant, query['from'], 'from'),
  to: parseParam(financeParams.instant, query['to'], 'to'),
});

/** Filtres d'une liste de transactions ; titulaire et objet : type et identifiant ensemble. */
function filterFrom(query: Query): FinanceTransactionFilter {
  const holder =
    query['holderType'] !== undefined || query['holderId'] !== undefined
      ? {
          type: parseParam(financeParams.holderType, query['holderType'], 'holderType'),
          id: parseParam(financeParams.uuid, query['holderId'], 'holderId'),
        }
      : undefined;
  const object =
    query['objectType'] !== undefined || query['objectId'] !== undefined
      ? {
          objectType: parseParam(financeParams.objectType, query['objectType'], 'objectType'),
          objectId: parseParam(financeParams.uuid, query['objectId'], 'objectId'),
        }
      : {};
  return {
    category: parseParam(financeParams.category, query['category'], 'category'),
    kind: parseParam(financeParams.kind, query['kind'], 'kind'),
    ...periodFrom(query),
    holder,
    ...object,
    caller: parseParam(financeParams.caller, query['caller'], 'caller'),
  };
}

const activityFrom = (query: Query) => parseParam(financeParams.activity, query['activity'], 'activity');

/**
 * Routes /api/v1/admin/finance/* (ADR-065) : portefeuille de la plateforme et historique des
 * transactions. Accès par permission, vérifié par la gateway puis par wallet, qui force le filtre
 * d'activité de qui n'en lit qu'une. Les routes par métier fixent l'activité : elle ne vient jamais
 * de la requête.
 */
@Controller()
export class FinanceHttpController {
  constructor(@Inject(FINANCE_API) private readonly finance: FinanceApi) {}

  @Route('getPlatformWallet')
  platformWallet(@Query() query: Query) {
    return this.finance.getPlatformWallet(periodFrom(query));
  }

  @Route('listPlatformWalletStatement')
  statement(@Query() query: Query) {
    const page = pageFrom(query);
    return this.finance.listPlatformWalletStatement(page, {
      activity: activityFrom(query),
      category: parseParam(financeParams.category, query['category'], 'category'),
      ...periodFrom(query),
    });
  }

  @Route('listFinanceTransactions')
  transactions(@Query() query: Query) {
    const page = pageFrom(query);
    return this.finance.listTransactions(page, { ...filterFrom(query), activity: activityFrom(query) });
  }

  // Avant le détail : « export » n'est pas un identifiant.
  @Route('exportFinanceTransactions')
  async exportCsv(@Query() query: Query, @Res({ passthrough: true }) response: GatewayResponse) {
    const from = parseParam(financeParams.requiredInstant, query['from'], 'from');
    const to = parseParam(financeParams.requiredInstant, query['to'], 'to');
    const file = await this.finance.exportTransactions({
      ...filterFrom(query),
      activity: activityFrom(query),
      from,
      to,
    });
    response.setHeader('Content-Type', file.contentType);
    response.setHeader('Content-Disposition', `attachment; filename="${file.fileName}"`);
    return file.content;
  }

  @Route('getFinanceTransaction')
  transaction(@Param('id') id: unknown) {
    return this.finance.getTransaction(idFrom(id));
  }

  @Route('listCleaningFinanceTransactions')
  cleaningTransactions(@Query() query: Query) {
    const page = pageFrom(query);
    return this.finance.listTransactions(page, { ...filterFrom(query), activity: 'cleaning' });
  }

  @Route('getCleaningFinanceTransaction')
  cleaningTransaction(@Param('id') id: unknown) {
    return this.finance.getTransaction(idFrom(id), 'cleaning');
  }

  @Route('listRecoveryFinanceTransactions')
  recoveryTransactions(@Query() query: Query) {
    const page = pageFrom(query);
    return this.finance.listTransactions(page, { ...filterFrom(query), activity: 'recovery' });
  }

  @Route('getRecoveryFinanceTransaction')
  recoveryTransaction(@Param('id') id: unknown) {
    return this.finance.getTransaction(idFrom(id), 'recovery');
  }
}
