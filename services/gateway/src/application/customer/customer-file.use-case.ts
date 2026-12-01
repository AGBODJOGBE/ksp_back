import { AppError, runWithDeadline } from '@ksp/platform';
import { type CallerPermissions } from '../../domain/access/access-policy';
import {
  blockLinks,
  canReadBlock,
  type CustomerBlock,
  type CustomerBlockLink,
  customerFilePath,
  customerFilter,
  type CustomerHolder,
  type Money,
  sumAmounts,
  xof,
} from '../../domain/customer/customer-file';
import { type Clock } from '../access/access.ports';
import { type BillingApi } from '../billing/billing.ports';
import { type CleaningApi } from '../cleaning/cleaning.ports';
import { type Json } from '../common/api.ports';
import { type PaymentApi } from '../payment/payment.ports';
import { type RecoveryApi } from '../recovery/recovery.ports';
import { type WalletApi } from '../wallet/wallet.ports';
import { type CustomersApi, type CustomerSearch } from './customers.ports';

/**
 * Fiche client du back-office. La gateway ne garde rien : elle lit l'identité chez identity, puis
 * chaque bloc d'activité dans son service, en parallèle, au moment de l'appel, avec l'utilisateur de
 * la requête (chaque service revérifie ses propres droits). Un bloc en panne n'empêche pas la fiche.
 */

export type BlockStatus = 'ok' | 'unavailable' | 'forbidden';

export interface FileBlock {
  status: BlockStatus;
  /** Null sauf si le bloc est lu (`ok`). */
  data: Json | null;
  links: CustomerBlockLink[];
}

/** Services des blocs d'activité, par leur port. */
export interface CustomerFileServices {
  wallet: Pick<
    WalletApi,
    'getHolderWallet' | 'listHolderStatement' | 'listWithdrawals' | 'listWalletPayouts'
  >;
  cleaning: CleaningApi;
  recovery: RecoveryApi;
  billing: Pick<BillingApi, 'listInvoices'>;
  payment: Pick<PaymentApi, 'listPayments'>;
}

export interface CustomerFileOptions {
  /** Délai accordé à chaque bloc, tous ses appels compris. */
  blockTimeoutMs: number;
  /** Bloc non lu : son nom et le code de l'erreur, jamais le contenu (journal). */
  onBlockFailure?: (block: CustomerBlock, code: string) => void;
}

const LATEST = 5;
const LAST_ENTRIES = 10;
/** Plus grande page des listes des services : au-delà, un total est un minimum (`complete: false`). */
const FULL_PAGE = 100;
/** Retraits et reversements en cours lus par statut. */
const PENDING_PAGE = 20;
const PENDING_WITHDRAWALS = ['requested', 'awaiting_approval', 'submitted'] as const;
const PENDING_PAYOUTS = ['pending_submission', 'submitted'] as const;
/** Programmes dont les séances impayées sont lues : au-delà, le total est un minimum. */
const MAX_PROGRAMS_READ = 10;

const rows = (page: unknown, key = 'data'): Json[] => {
  const list = (page as Json | null | undefined)?.[key];
  return Array.isArray(list) ? (list as Json[]) : [];
};
const totalOf = (page: unknown): number => {
  const total = (page as Json | null | undefined)?.['total'];
  return typeof total === 'number' ? total : rows(page).length;
};
const hasMore = (page: unknown): boolean => Boolean((page as Json | null | undefined)?.['nextCursor']);
const text = (value: unknown): string => (typeof value === 'string' ? value : '');
/** Les plus récents d'abord, d'après une date ISO. */
const newestFirst = (items: Json[], field: string): Json[] =>
  [...items].sort((a, b) => text(b[field]).localeCompare(text(a[field])));

class BlockTimeout extends Error {}

/** Partie d'un bloc que son service refuse à l'appelant. */
const REFUSED = Symbol('refused');

const isRefusal = (error: unknown): boolean =>
  error instanceof AppError && error.kind === 'PERMISSION_DENIED';

/** Lit une partie d'un bloc ; le refus du service ne fait tomber que cette partie. */
async function unlessRefused<T>(load: () => Promise<T>): Promise<T | typeof REFUSED> {
  try {
    return await load();
  } catch (error) {
    if (isRefusal(error)) return REFUSED;
    throw error;
  }
}

export class CustomerFileUseCase {
  constructor(
    private readonly customers: CustomersApi,
    private readonly services: CustomerFileServices,
    private readonly clock: Clock,
    private readonly options: CustomerFileOptions,
  ) {}

  search(input: CustomerSearch): Promise<Json> {
    return this.customers.search(input);
  }

  /** Fiche d'une personne ; sans identity (panne, compte introuvable), pas de fiche. */
  async person(userId: string, permissions: CallerPermissions | undefined): Promise<Json> {
    const identity = await this.customers.getPerson(userId);
    const blocks = await this.blocks({ type: 'user', id: identity.userId }, permissions);
    return {
      kind: 'person',
      identity: {
        status: 'ok',
        data: identity,
        links: identity.organizations.map((membership) => ({
          name: 'organization',
          path: customerFilePath({ type: 'organization', id: membership.organizationId }),
          query: {},
        })),
      },
      ...blocks,
    };
  }

  /** Fiche d'une organisation : mêmes blocs, pour le titulaire « organisation ». */
  async organization(organizationId: string, permissions: CallerPermissions | undefined): Promise<Json> {
    const organization = await this.customers.getOrganization(organizationId);
    const blocks = await this.blocks({ type: 'organization', id: organization.organizationId }, permissions);
    return {
      kind: 'organization',
      organization: {
        status: 'ok',
        data: organization,
        links: organization.members.map((member) => ({
          name: 'member',
          path: customerFilePath({ type: 'user', id: member.userId }),
          query: {},
        })),
      },
      ...blocks,
    };
  }

  private async blocks(
    holder: CustomerHolder,
    permissions: CallerPermissions | undefined,
  ): Promise<Record<CustomerBlock, FileBlock>> {
    const read = (block: CustomerBlock, load: () => Promise<Json>) =>
      this.block(block, holder, permissions, load);
    const [wallet, cleaning, recovery, billing] = await Promise.all([
      read('wallet', () => this.wallet(holder)),
      read('cleaning', () => this.cleaning(holder)),
      read('recovery', () => this.recovery(holder)),
      read('billing', () => this.billing(holder)),
    ]);
    return { wallet, cleaning, recovery, billing };
  }

  /**
   * Un bloc : refusé sans appel si l'appelant n'en a pas le droit ; sinon lu dans son délai. Le refus
   * du service (il revérifie ses droits) vaut « forbidden » ; toute autre erreur, ou le délai
   * dépassé, « unavailable » : la fiche est rendue quand même.
   */
  private async block(
    block: CustomerBlock,
    holder: CustomerHolder,
    permissions: CallerPermissions | undefined,
    load: () => Promise<Json>,
  ): Promise<FileBlock> {
    if (!canReadBlock(permissions, block)) return { status: 'forbidden', data: null, links: [] };
    const links = blockLinks(block, holder);
    try {
      return { status: 'ok', data: await this.withinDeadline(load), links };
    } catch (error) {
      if (isRefusal(error)) return { status: 'forbidden', data: null, links: [] };
      const code =
        error instanceof BlockTimeout ? 'TIMEOUT' : error instanceof AppError ? error.code : 'ERROR';
      this.options.onBlockFailure?.(block, code);
      return { status: 'unavailable', data: null, links };
    }
  }

  /** L'échéance du bloc accompagne ses appels gRPC (GrpcCaller la reprend) et borne leur attente. */
  private async withinDeadline(load: () => Promise<Json>): Promise<Json> {
    const timeoutMs = this.options.blockTimeoutMs;
    const deadline = new Date(this.clock.now().getTime() + timeoutMs);
    let timer: NodeJS.Timeout | undefined;
    const pending = runWithDeadline(deadline, load);
    // Une lecture qui échoue après l'échéance n'attend plus personne : son erreur est sans suite.
    pending.catch(() => undefined);
    try {
      return await Promise.race([
        pending,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new BlockTimeout()), timeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Portefeuille : soldes, 10 derniers mouvements, retraits et reversements en cours. */
  private async wallet(holder: CustomerHolder): Promise<Json> {
    const { wallet } = this.services;
    const [account, statement, withdrawals, payouts] = await Promise.all([
      wallet.getHolderWallet(holder),
      wallet.listHolderStatement(holder, { limit: LAST_ENTRIES }, undefined),
      Promise.all(
        PENDING_WITHDRAWALS.map((status) =>
          wallet.listWithdrawals({ limit: PENDING_PAGE }, { status, holder }),
        ),
      ),
      Promise.all(
        PENDING_PAYOUTS.map((status) =>
          wallet.listWalletPayouts({ limit: PENDING_PAGE }, { status, holder }),
        ),
      ),
    ]);
    return {
      prepaidBalance: (account['prepaid'] as Json | undefined)?.['balance'] ?? xof(0),
      owedBalance: account['balance'] ?? xof(0),
      lastEntries: rows(statement).slice(0, LAST_ENTRIES),
      pendingWithdrawals: newestFirst(
        withdrawals.flatMap((page) => rows(page)),
        'requestedAt',
      ),
      pendingPayouts: newestFirst(
        payouts.flatMap((page) => rows(page)),
        'createdAt',
      ),
    };
  }

  /**
   * Nettoyage : demandes, programmes en cours, séances impayées d'un particulier, réclamations.
   * cleaning garde chaque liste par sa propre permission (demandes, programmes, réclamations) : une
   * partie qu'il refuse est rendue null, et le bloc entier est refusé s'il les refuse toutes.
   */
  private async cleaning(holder: CustomerHolder): Promise<Json> {
    const filter = customerFilter(holder);
    const list = (
      operationId: 'cleaningListRequests' | 'cleaningListPrograms' | 'cleaningListClaims',
      query: Record<string, unknown>,
    ) => this.services.cleaning.call(operationId, { params: {}, query: { ...filter, ...query }, read: true });
    const person = holder.type === 'user';
    const [requests, programs, claims] = await Promise.all([
      unlessRefused(() => list('cleaningListRequests', { limit: LATEST })),
      unlessRefused(async () => {
        const [inProgress, suspended] = await Promise.all([
          // Une personne : tous ses programmes en cours, pour y lire les séances impayées.
          list('cleaningListPrograms', { status: 'in_progress', limit: person ? FULL_PAGE : LATEST }),
          // Un programme suspendu pour retard de paiement garde ses séances impayées.
          person ? list('cleaningListPrograms', { status: 'suspended', limit: FULL_PAGE }) : null,
        ]);
        // Une organisation règle ses séances par facture mensuelle : voir le bloc des factures.
        const unpaidSessions = person ? await this.unpaidSessions(inProgress, suspended) : null;
        return { inProgress, unpaidSessions };
      }),
      unlessRefused(() =>
        Promise.all([
          list('cleaningListClaims', { status: 'open', limit: LATEST }),
          list('cleaningListClaims', { status: 'in_progress', limit: LATEST }),
        ]),
      ),
    ]);
    if (requests === REFUSED && programs === REFUSED && claims === REFUSED) {
      throw AppError.forbidden('GATEWAY_FORBIDDEN', "Vous n'avez pas les droits nécessaires.");
    }
    return {
      requests:
        requests === REFUSED ? null : { total: totalOf(requests), latest: rows(requests).slice(0, LATEST) },
      activePrograms:
        programs === REFUSED
          ? null
          : { total: totalOf(programs.inProgress), latest: rows(programs.inProgress).slice(0, LATEST) },
      unpaidSessions: programs === REFUSED ? null : programs.unpaidSessions,
      openClaims:
        claims === REFUSED
          ? null
          : {
              total: totalOf(claims[0]) + totalOf(claims[1]),
              latest: newestFirst([...rows(claims[0]), ...rows(claims[1])], 'openedAt').slice(0, LATEST),
            },
    };
  }

  /**
   * Séances en retard de paiement (`overdue`) des programmes en cours ou suspendus du client. Les
   * séances se lisent programme par programme : au-delà de 10 programmes, ou de 100 séances pour un
   * programme, le nombre et le montant sont des minimums.
   */
  private async unpaidSessions(
    inProgress: unknown,
    suspended: unknown,
  ): Promise<{ count: number; amountDue: Money | null; complete: boolean }> {
    const programs = [...rows(inProgress), ...rows(suspended)];
    const read = programs.slice(0, MAX_PROGRAMS_READ);
    const pages = await Promise.all(
      read.map((program) =>
        this.services.cleaning.call('cleaningListProgramSessions', {
          params: { id: program['id'] },
          query: { paymentStatus: 'overdue', limit: FULL_PAGE },
          read: true,
        }),
      ),
    );
    return {
      count: pages.reduce<number>((count, page) => count + totalOf(page), 0),
      amountDue: sumAmounts(pages.flatMap((page) => rows(page).map((session) => session['amountDue']))),
      complete:
        programs.length <= MAX_PROGRAMS_READ &&
        !hasMore(inProgress) &&
        !hasMore(suspended) &&
        !pages.some(hasMore),
    };
  }

  /** Recouvrement : dossiers confiés comme créancier, montants confiés et recouvrés. */
  private async recovery(holder: CustomerHolder): Promise<Json> {
    const page = await this.services.recovery.call('recoveryAdminListCases', {
      query: { creditorId: holder.id, limit: FULL_PAGE },
    });
    const cases = rows(page, 'cases');
    return {
      cases: {
        total: totalOf({ ...page, data: cases }),
        entrustedAmount: sumAmounts(cases.map((each) => each['due'])) ?? xof(0),
        recoveredAmount: sumAmounts(cases.map((each) => each['paid'])) ?? xof(0),
        complete: !hasMore(page),
        latest: cases.slice(0, LATEST),
      },
    };
  }

  /** Factures impayées, dernières factures (billing) et derniers paiements Mobile Money (payment). */
  private async billing(holder: CustomerHolder): Promise<Json> {
    const filter = customerFilter(holder);
    const { billing, payment } = this.services;
    const [unpaid, invoices, payments] = await Promise.all([
      billing.listInvoices({ limit: FULL_PAGE }, { ...filter, status: 'overdue' }),
      billing.listInvoices({ limit: LATEST }, filter),
      payment.listPayments({ limit: LATEST }, filter),
    ]);
    const overdue = rows(unpaid);
    return {
      unpaidInvoices: {
        count: overdue.length,
        amountDue: sumAmounts(overdue.map((invoice) => invoice['balance'])) ?? xof(0),
        complete: !hasMore(unpaid),
      },
      latestInvoices: rows(invoices).slice(0, LATEST),
      latestPayments: rows(payments).slice(0, LATEST),
    };
  }
}
