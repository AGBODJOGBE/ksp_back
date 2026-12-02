import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { AppError, HealthController, loadConfig } from '@ksp/platform';
import { AppModule } from '../src/app.module';
import { configSchema } from '../src/config';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { type NestExpressApplication } from '@nestjs/platform-express';
import Ajv2020, { type ValidateFunction } from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import request from 'supertest';
import { parse } from 'yaml';
import { z } from 'zod';
import { DEFAULT_RATE_LIMITS } from '../src/domain/rate-limit/rate-limits';
import { CLEANING_ROUTES, type CleaningOperationId } from '../src/domain/routing/cleaning-routes';
import { FINANCE_ROUTES } from '../src/domain/routing/finance-routes';
import { ROUTE_MANIFEST, type RouteDefinition } from '../src/domain/routing/route-manifest';
import { CLEANING_BINDINGS, CLEANING_MESSAGES } from '../src/infrastructure/grpc/cleaning-bindings';
import { type CleaningBinding, CleaningCodec } from '../src/infrastructure/grpc/cleaning-codec';
import { RESERVED_PREFIXES } from '../src/domain/routing/manifest-rules';
import { AccountAdminHttpController } from '../src/interfaces/http/account-admin.controller';
import { BillingHttpController } from '../src/interfaces/http/billing.controller';
import { type CleaningRequestSchema } from '../src/interfaces/http/cleaning-request';
import { CLEANING_REQUESTS } from '../src/interfaces/http/cleaning-schemas';
import { CleaningHttpController } from '../src/interfaces/http/cleaning.controller';
import { DocumentHttpController } from '../src/interfaces/http/document.controller';
import { FileHttpController } from '../src/interfaces/http/file.controller';
import { FinanceHttpController } from '../src/interfaces/http/finance.controller';
import { IdentityHttpController } from '../src/interfaces/http/identity.controller';
import { JwksHttpController } from '../src/interfaces/http/jwks.controller';
import { NotificationHttpController } from '../src/interfaces/http/notification.controller';
import { OrganizationAdminHttpController } from '../src/interfaces/http/organizations-admin.controller';
import { OrganizationHttpController } from '../src/interfaces/http/organizations.controller';
import { PaymentHttpController } from '../src/interfaces/http/payment.controller';
import { RecoveryAdminHttpController } from '../src/interfaces/http/recovery-admin.controller';
import { RecoveryHttpController } from '../src/interfaces/http/recovery.controller';
import { WalletHttpController } from '../src/interfaces/http/wallet.controller';
import { expressPath } from '../src/interfaces/http/route.decorator';
import { ROUTE_DEFINITION } from '../src/interfaces/http/route.guard';
import { requestBodies } from '../src/interfaces/http/schemas';
import { type BillingServer, startBillingStub } from './support/billing-stub';
import { type CleaningServer, startCleaningStub } from './support/cleaning-stub';
import { ContractSampler, type SchemaNode } from './support/contract-samples';
import { type NotificationServer, startNotificationStub } from './support/notification-stub';
import { type DocumentServer, SIGNING_TOKEN, startDocumentStub } from './support/document-stub';
import { type FileServer, startFileStub } from './support/file-stub';
import { LINK_TOKEN, type PaymentServer, startPaymentStub } from './support/payment-stub';
import { DEBTOR_TOKEN, type RecoveryServer, startRecoveryStub } from './support/recovery-stub';
import { startWalletStub, type WalletServer } from './support/wallet-stub';
// Fiche client
import { CustomerHttpController } from '../src/interfaces/http/customer.controller';
import { primeCleaningLists } from './support/customer-file';
import {
  type IdentityServer,
  ORIGINS,
  protoIndividual,
  protoUser,
  startGateway,
  startIdentityStub,
  TestKeys,
} from './support/harness';

/**
 * La gateway face au contrat qui fait foi (contracts/openapi/ksp-api.v1.yaml) : mêmes routes, mêmes
 * exigences, mêmes corps de requête, et des réponses réelles (succès et erreurs) conformes aux schémas.
 */

type Json = Record<string, unknown>;
const HTTP_METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const;
const DOC_ID = 'ksp-api';

interface Operation extends Json {
  operationId: string;
  requestBody?: {
    content: {
      'application/json': { schema: Json; example?: unknown; examples?: Record<string, { value: unknown }> };
    };
  };
  responses: Record<string, Json>;
  'x-ksp-grpc': string;
  'x-ksp-access': string;
  'x-ksp-rate-limit': string;
  'x-ksp-roles'?: string[];
  'x-ksp-mfa-max-age'?: number;
  'x-ksp-raw-body'?: boolean;
  'x-ksp-pending-deletion'?: boolean;
  'x-ksp-permission'?: string;
  'x-ksp-requires-complete-profile'?: boolean;
  parameters?: { $ref?: string; name?: string; in?: string; required?: boolean; schema?: Json }[];
}

/**
 * Opérations du contrat pas encore exposées par la gateway : socle du Nettoyage v2 (membres et
 * invitations des organisations, rôles dynamiques, préférences et avoirs de facturation, retraits du
 * portefeuille), livrées lot par lot. Le test vérifie que chacune existe au contrat et reste absente
 * du manifeste ; la liste ne fait que diminuer.
 */
const NOT_YET_EXPOSED = [
  'listOrganizationMembers',
  'inviteOrganizationMember',
  'changeOrganizationMemberRole',
  'removeOrganizationMember',
  'listMyOrganizationInvitations',
  'respondToOrganizationInvitation',
  'payMyInvoiceByMobileMoney',
  'getMyBillingPreferences',
  'updateMyBillingPreferences',
  'issueAdminCreditNote',
];

/**
 * Champs facultatifs ajoutés au contrat par le socle du Nettoyage v2, pas encore acceptés par la
 * gateway (livrés avec leur lot). Le test vérifie qu'ils existent au contrat, facultatifs, et
 * toujours absents du schéma de la gateway ; la liste ne fait que diminuer.
 */
const FIELDS_NOT_YET_ACCEPTED: Record<string, string[]> = {
  createOrganization: ['commune', 'logoFileId', 'phone', 'representativeName', 'sector'],
  updateBillingSettings: ['reminderOffsetDays'],
};

/** Routes du Nettoyage : produites depuis le contrat (tools/gateway/cleaning-routes.ts). */
const isCleaning = (path: string) =>
  path.startsWith('/api/v1/cleaning/') || path.startsWith('/api/v1/admin/cleaning/');

const doc = parse(
  readFileSync(resolve(__dirname, '..', '..', '..', 'contracts', 'openapi', 'ksp-api.v1.yaml'), 'utf8'),
) as Json & {
  paths: Record<string, Partial<Record<(typeof HTTP_METHODS)[number], Operation>>>;
  components: Json & { schemas: Record<string, Json>; responses: Record<string, Json> };
  'x-ksp-rate-limits': Record<string, { limit: number; per: string; key: string }>;
  'x-ksp-reserved-prefixes': { prefix: string }[];
};

const operations = Object.entries(doc.paths).flatMap(([path, item]) =>
  HTTP_METHODS.filter((method) => item[method]).map((method) => ({
    path,
    method: method.toUpperCase(),
    op: item[method] as Operation,
  })),
);
/** Opérations exposées par la gateway : toutes, sauf celles des lots à venir. */
const exposed = operations.filter(({ op }) => !NOT_YET_EXPOSED.includes(op.operationId));
const operation = (operationId: string) => {
  const found = operations.find(({ op }) => op.operationId === operationId);
  if (!found) throw new Error(`Opération ${operationId} absente du contrat`);
  return found;
};

function resolveRef<T>(value: T | { $ref: string }): T {
  if (value && typeof value === 'object' && '$ref' in value) {
    const path = (value as { $ref: string }).$ref.replace('#/', '').split('/');
    return path.reduce<unknown>((node, key) => (node as Json)[key], doc) as T;
  }
  return value as T;
}

function absolutize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(absolutize);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, inner]) =>
        key === '$ref' && typeof inner === 'string' && inner.startsWith('#/')
          ? [key, `${DOC_ID}${inner}`]
          : [key, absolutize(inner)],
      ),
    );
  }
  return value;
}

const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats(ajv);
ajv.addSchema({ $id: DOC_ID, components: doc.components });

/** Types de contenu qu'une réponse déclare au contrat. */
function responseContentTypes(operationId: string, status: number): string[] {
  const response = operation(operationId).op.responses[String(status)];
  return Object.keys(resolveRef(response as Json & { content?: Json }).content ?? {});
}

function responseSchema(operationId: string, status: number): ValidateFunction {
  const response = operation(operationId).op.responses[String(status)];
  if (!response) throw new Error(`${operationId} ne déclare pas de réponse ${status} dans le contrat`);
  const content = resolveRef(response as Json & { content: Record<string, { schema: Json }> }).content;
  return ajv.compile(absolutize(content['application/json']!.schema) as Json);
}

/** Méthodes d'un contrôleur (le constructeur porte le chemin du contrôleur, pas une route). */
const handlers = (controller: { prototype: object }) =>
  Object.getOwnPropertyNames(controller.prototype)
    .filter((name) => name !== 'constructor')
    .map((name) => (controller.prototype as Record<string, object>)[name]!);

const contractSchema = (name: string) => resolveRef(doc.components.schemas[name] as Json) as Json;

describe('contrat OpenAPI : manifeste de routage', () => {
  it('les opérations pas encore exposées existent au contrat, sans route dans le manifeste', () => {
    const manifest = new Set(ROUTE_MANIFEST.map((route) => route.operationId as string));
    for (const operationId of NOT_YET_EXPOSED) {
      expect(operation(operationId)).toBeDefined();
      expect(manifest.has(operationId)).toBe(false);
    }
  });

  it('le manifeste déclare exactement les opérations du contrat, avec leurs extensions x-ksp-*', () => {
    const fromContract = exposed
      .map(({ path, method, op }) => ({
        operationId: op.operationId,
        method,
        path,
        grpc: op['x-ksp-grpc'],
        access: op['x-ksp-access'],
        rateLimit: op['x-ksp-rate-limit'],
        roles: op['x-ksp-roles'] ?? null,
        mfaMaxAge: op['x-ksp-mfa-max-age'] ?? null,
        pendingDeletion: op['x-ksp-pending-deletion'] ?? false,
        permission: op['x-ksp-permission'] ?? null,
        completeProfile: op['x-ksp-requires-complete-profile'] ?? false,
        successStatus: op.responses['200'] ? 200 : op.responses['201'] ? 201 : 204,
        idempotencyKey: (op.parameters ?? []).some((p) => p.$ref?.endsWith('/IdempotencyKey'))
          ? 'required'
          : (op.parameters ?? []).some((p) => p.$ref?.endsWith('/OptionalIdempotencyKey'))
            ? 'optional'
            : null,
      }))
      .sort((a, b) => a.operationId.localeCompare(b.operationId));
    const fromManifest = (ROUTE_MANIFEST as readonly RouteDefinition[])
      .map((route) => ({
        operationId: route.operationId,
        method: route.method,
        path: route.path,
        grpc: route.grpc,
        access: route.access.level,
        rateLimit: route.rateLimit,
        roles: route.access.anyRole ? [...route.access.anyRole] : null,
        mfaMaxAge: route.access.recentMfaSeconds ?? null,
        pendingDeletion: route.access.allowsPendingDeletion ?? false,
        permission: route.access.permission ?? null,
        completeProfile: route.requiresCompleteProfile ?? false,
        successStatus: route.successStatus ?? 200,
        idempotencyKey: route.idempotencyKey ?? null,
      }))
      .sort((a, b) => a.operationId.localeCompare(b.operationId));
    expect(fromManifest).toEqual(fromContract);
  });

  it('les limites par défaut sont celles du contrat (x-ksp-rate-limits)', () => {
    const fromContract = Object.fromEntries(
      Object.entries(doc['x-ksp-rate-limits']).map(([category, rule]) => {
        expect(rule.per).toBe('minute');
        return [category, { limit: rule.limit, windowSeconds: 60, key: rule.key }];
      }),
    );
    expect(DEFAULT_RATE_LIMITS).toEqual(fromContract);
  });

  it('les préfixes réservés sont ceux du contrat', () => {
    expect([...RESERVED_PREFIXES].sort()).toEqual(doc['x-ksp-reserved-prefixes'].map((p) => p.prefix).sort());
  });

  it('chaque point d’entrée des contrôleurs vient du manifeste, et chaque route du manifeste a le sien', () => {
    const exposed: { operationId: string; method: string; path: string }[] = [];
    for (const controller of [
      IdentityHttpController,
      JwksHttpController,
      OrganizationHttpController,
      OrganizationAdminHttpController,
      AccountAdminHttpController,
      CleaningHttpController,
      BillingHttpController,
      PaymentHttpController,
      NotificationHttpController,
      FileHttpController,
      WalletHttpController,
      DocumentHttpController,
      RecoveryHttpController,
      RecoveryAdminHttpController,
      // Fiche client
      CustomerHttpController,
      // Finance (ADR-065)
      FinanceHttpController,
    ]) {
      expect(Reflect.getMetadata(PATH_METADATA, controller)).toBe('/');
      for (const handler of handlers(controller)) {
        const path = Reflect.getMetadata(PATH_METADATA, handler);
        if (path === undefined) continue;
        const route = Reflect.getMetadata(ROUTE_DEFINITION, handler) as RouteDefinition | undefined;
        expect(route).toBeDefined();
        const method = Reflect.getMetadata(METHOD_METADATA, handler);
        expect({ method, path }).toEqual({ method: expect.any(Number), path: expressPath(route!.path) });
        exposed.push({ operationId: route!.operationId, method: route!.method, path: route!.path });
      }
    }
    expect(exposed.map((e) => e.operationId).sort()).toEqual(
      ROUTE_MANIFEST.map((route) => route.operationId).sort(),
    );
  });

  it('les seules autres routes sont techniques (santé, métriques), hors de /api et /.well-known', () => {
    const paths = handlers(HealthController)
      .map((handler) => Reflect.getMetadata(PATH_METADATA, handler))
      .filter(Boolean);
    expect(paths.sort()).toEqual(['health/live', 'health/ready', 'metrics']);
    // Servies sur le port interne seulement (ADR-051), jamais par l'application publique.
    const config = loadConfig(configSchema, { NODE_ENV: 'test', LOG_LEVEL: 'fatal' });
    expect(AppModule.forRoot(config).controllers).not.toContain(HealthController);
  });
});

describe('contrat OpenAPI : corps des requêtes', () => {
  const bodies = Object.entries(requestBodies).map(([operationId, schema]) => {
    const body = operation(operationId).op.requestBody!.content['application/json'];
    return {
      operationId,
      schema: schema as z.ZodType,
      contract: resolveRef(body.schema),
      // Un exemple (`example`) ou plusieurs exemples nommés (`examples`) : tous doivent être acceptés.
      examples:
        body.example !== undefined
          ? [body.example]
          : Object.values(body.examples ?? {}).map((named) => named.value),
    };
  });

  it('chaque opération avec un corps a son schéma de validation, et seulement elles', () => {
    expect(bodies.map((b) => b.operationId).sort()).toEqual(
      exposed
        // Corps brut (notification signée d'un prestataire) : transmis tel quel, sans schéma ici.
        // Nettoyage : schémas produits depuis le contrat, vérifiés plus bas.
        .filter(({ path, op }) => op.requestBody && !op['x-ksp-raw-body'] && !isCleaning(path))
        .map(({ op }) => op.operationId)
        .sort(),
    );
  });

  it.each(bodies)(
    '$operationId : mêmes champs, mêmes champs obligatoires, champs inconnus refusés',
    (body) => {
      const generated = z.toJSONSchema(body.schema, { io: 'input' }) as Json & {
        properties: Json;
        required?: string[];
        additionalProperties?: boolean;
      };
      const contract = body.contract as typeof generated;
      const pending = FIELDS_NOT_YET_ACCEPTED[body.operationId] ?? [];
      for (const field of pending) {
        expect(Object.keys(contract.properties)).toContain(field);
        expect(contract.required ?? []).not.toContain(field);
        expect(Object.keys(generated.properties)).not.toContain(field);
      }
      expect(Object.keys(generated.properties).sort()).toEqual(
        Object.keys(contract.properties)
          .filter((field) => !pending.includes(field))
          .sort(),
      );
      expect([...(generated.required ?? [])].sort()).toEqual([...(contract.required ?? [])].sort());
      expect(generated.additionalProperties).toBe(false);
      expect(contract.additionalProperties).toBe(false);
    },
  );

  it.each(bodies)('$operationId : l’exemple du contrat est accepté', ({ schema, examples }) => {
    expect(examples.length).toBeGreaterThan(0);
    for (const example of examples) expect(schema.safeParse(example).success).toBe(true);
  });

  it('les motifs du contrat sont appliqués (téléphone, code, langue, identifiant)', () => {
    const phone = (contractSchema('PhoneE164')['pattern'] as string) ?? '';
    expect(phone).toBe('^\\+[1-9][0-9]{6,14}$');
    expect(requestBodies.requestOtp.safeParse({ phone: '+22901' }).success).toBe(false);
    // Bénin (ADR-063) : l'ancienne forme à 8 chiffres et la forme à 10 chiffres restent acceptées.
    for (const value of ['+22997000045', '+2290197000045']) {
      expect(new RegExp(phone).test(value)).toBe(true);
      expect(requestBodies.requestOtp.safeParse({ phone: value }).success).toBe(true);
      expect(requestBodies.findAccountByPhone.safeParse({ phone: value }).success).toBe(true);
    }
    expect(requestBodies.verifyOtp.safeParse({ challengeId: 'x', code: '482913' }).success).toBe(false);
    expect(
      requestBodies.verifyOtp.safeParse({ challengeId: '0192f1c4-7a2b-7c3d-8e4f-5a6b7c8d9e0f', code: '48a' })
        .success,
    ).toBe(false);
    expect(requestBodies.updateMe.safeParse({ preferredLanguage: 'fra' }).success).toBe(false);
    expect(requestBodies.updateMe.safeParse({}).success).toBe(false);
    expect(requestBodies.confirmEmail.safeParse({ code: '4829 13' }).success).toBe(false);
    expect(requestBodies.changeEmail.safeParse({ email: 'x'.repeat(255) }).success).toBe(false);
  });
});

describe('contrat OpenAPI : routes du Nettoyage, produites depuis le contrat', () => {
  const sampler = new ContractSampler(doc.components.schemas as Record<string, SchemaNode>);
  const cleaning = exposed.filter(({ path }) => isCleaning(path));
  const ids = cleaning.map(({ op }) => op.operationId).sort();
  const requests = CLEANING_REQUESTS as Record<string, CleaningRequestSchema>;

  it('chaque opération du Nettoyage a sa route, sa validation et son appel gRPC', () => {
    expect(CLEANING_ROUTES.map((route) => route.operationId as string).sort()).toEqual(ids);
    expect(Object.keys(CLEANING_REQUESTS).sort()).toEqual(ids);
    expect(Object.keys(CLEANING_BINDINGS).sort()).toEqual(ids);
    for (const route of CLEANING_ROUTES) {
      expect(route.grpc.split('/')[0]).toBe(
        `ksp.cleaning.v1.${CLEANING_BINDINGS[route.operationId].service}`,
      );
    }
  });

  it('une route alias appelle la même méthode gRPC que sa route principale', () => {
    const aliases = (CLEANING_ROUTES as readonly RouteDefinition[]).filter((route) => route.aliasOf);
    expect(aliases.map((route) => [route.operationId, route.aliasOf])).toEqual([
      ['cleaningCorrectRequestLocationOnSite', 'cleaningCorrectRequestLocation'],
    ]);
  });

  const bodies = cleaning
    .filter(({ op }) => op.requestBody)
    .map(({ op }) => {
      const content = op.requestBody!.content['application/json'];
      return {
        operationId: op.operationId,
        schema: requests[op.operationId]!.body!,
        contract: resolveRef(content.schema) as Json & { properties: Json; required?: string[] },
        validate: ajv.compile(absolutize(content.schema) as Json),
        values: [
          ...(content.example !== undefined ? [content.example] : []),
          ...Object.values(content.examples ?? {}).map((named) => named.value),
          sampler.sample(content.schema as SchemaNode),
          sampler.sample(content.schema as SchemaNode, true),
        ],
      };
    });

  it.each(bodies)('$operationId : mêmes champs, mêmes champs obligatoires que le contrat', (body) => {
    const generated = z.toJSONSchema(body.schema, { io: 'input', unrepresentable: 'any' }) as Json & {
      properties: Json;
      required?: string[];
      additionalProperties?: boolean;
    };
    expect(Object.keys(generated.properties).sort()).toEqual(Object.keys(body.contract.properties).sort());
    expect([...(generated.required ?? [])].sort()).toEqual([...(body.contract.required ?? [])].sort());
    expect(generated.additionalProperties).toBe(false);
  });

  it.each(bodies)(
    '$operationId : exemples du contrat acceptés, comme par un validateur JSON Schema',
    ({ schema, validate, values }) => {
      for (const value of values) {
        expect(validate(value) ? [] : validate.errors).toEqual([]);
        expect(schema.safeParse(value).error?.issues ?? []).toEqual([]);
      }
      expect(schema.safeParse({ ...(values.at(-1) as object), champInconnu: 1 }).success).toBe(false);
    },
  );
});

describe('contrat OpenAPI : réponses réelles de la gateway', () => {
  let keys: TestKeys;
  let identity: IdentityServer;
  let cleaning: CleaningServer;
  let billing: BillingServer;
  let payment: PaymentServer;
  let notification: NotificationServer;
  let file: FileServer;
  let wallet: WalletServer;
  let documents: DocumentServer;
  let recovery: RecoveryServer;
  let app: NestExpressApplication;
  let token: string;
  let staffToken: string;
  let staffWithoutMfa: string;
  let partnerToken: string;
  let ip = 0;

  beforeAll(async () => {
    keys = await TestKeys.create();
    identity = await startIdentityStub(keys);
    cleaning = await startCleaningStub(keys);
    billing = await startBillingStub(keys);
    payment = await startPaymentStub(keys);
    notification = await startNotificationStub(keys);
    file = await startFileStub(keys);
    documents = await startDocumentStub(keys);
    wallet = await startWalletStub(keys);
    recovery = await startRecoveryStub(keys);
    app = await startGateway({
      paymentUrl: payment.url,
      notificationUrl: notification.url,
      fileUrl: file.url,
      walletUrl: wallet.url,
      documentUrl: documents.url,
      recoveryUrl: recovery.url,
      identityUrl: identity.url,
      cleaningUrl: cleaning.url,
      billingUrl: billing.url,
      keys,
    });
    token = await keys.accessToken();
    const staff = (mfa: boolean) =>
      keys.accessToken({
        claims: {
          client_id: 'backoffice',
          mfa,
          roles: [
            'cleaning_supervisor',
            'cleaning_agent',
            'cleaning_admin',
            'super_admin',
            'support_agent',
          ].map((role) => ({
            role,
            scopeType: 'global',
          })),
        },
      });
    staffToken = await staff(true);
    staffWithoutMfa = await staff(false);
    // Huissier partenaire du recouvrement (ADR-060, décision 13) : jeton émis par identity pour un
    // rôle de terrain, permission dans perms (ADR-057).
    partnerToken = await keys.accessToken({
      claims: {
        roles: [{ role: 'customer', scopeType: 'personal' }],
        perms: ['recovery.assignment.perform'],
      },
    });
  }, 30_000);

  afterAll(async () => {
    await app?.close();
    await identity?.close();
    await cleaning?.close();
    await billing?.close();
    await payment?.close();
    await notification?.close();
    await file?.close();
    await wallet?.close();
    await documents?.close();
    await recovery?.close();
  });

  beforeEach(() => {
    identity.stub.reset();
    cleaning.stub.reset();
    billing.stub.reset();
    payment.stub.reset();
    notification.stub.reset();
    file.stub.reset();
    wallet.stub.reset();
    documents.stub.reset();
    recovery.stub.reset();
  });

  const http = () => request(app.getHttpServer());
  const from = (req: request.Test, client: 'web' | 'mobile' | 'backoffice' | 'none' = 'web') => {
    req.set('X-Forwarded-For', `192.0.2.${++ip}`);
    if (client === 'web') req.set('Origin', ORIGINS.web);
    if (client === 'backoffice') req.set('Origin', ORIGINS.backoffice);
    if (client === 'mobile') req.set('X-App-Version', '1.4.2');
    return req;
  };
  const authed = (req: request.Test, client: 'web' | 'mobile' | 'none' = 'none') =>
    from(req, client).set('Authorization', `Bearer ${token}`);
  // Limites par utilisateur basses (code par e-mail) : chaque scénario a son propre utilisateur.
  let emailUsers = 0;
  const newUserToken = () =>
    keys.accessToken({ subject: `0192f1c4-7a2b-7c3d-8e4f-${String(++emailUsers).padStart(12, '0')}` });
  const asUser = (req: request.Test, bearer: string) => from(req).set('Authorization', `Bearer ${bearer}`);
  /** Session restreinte d'un compte en cours de suppression (ADR-036). */
  const restrictedToken = () =>
    keys.accessToken({ claims: { roles: [{ role: 'account_deletion_pending', scopeType: 'personal' }] } });
  const fail = (method: Parameters<typeof identity.stub.on>[0], error: AppError) =>
    identity.stub.on(method, () => Promise.reject(error));

  const OTP_BODY = { phone: '+2290197000045' };
  const VERIFY_BODY = { challengeId: '0192f1c4-7a2b-7c3d-8e4f-5a6b7c8d9e0f', code: '482913' };
  const suspended = AppError.forbidden('IDENTITY_ACCOUNT_SUSPENDED', 'Ce compte est suspendu.');
  const down = AppError.unavailable('IDENTITY_OTP_SEND_FAILED', "Le code n'a pas pu être envoyé.");

  /** Une requête, ou une promesse de requête (jeton préparé avant l'envoi). */
  type Run = () => request.Test | Promise<request.Test | request.Response>;
  const scenarios: [string, string, number, Run][] = [
    [
      'code envoyé',
      'requestOtp',
      200,
      () => from(http().post('/api/v1/identity/otp/request')).send(OTP_BODY),
    ],
    [
      'numéro mal formé',
      'requestOtp',
      400,
      () => from(http().post('/api/v1/identity/otp/request')).send({ phone: '97000045' }),
    ],
    [
      'client inconnu',
      'requestOtp',
      400,
      () => from(http().post('/api/v1/identity/otp/request'), 'none').send(OTP_BODY),
    ],
    [
      'trop de codes',
      'requestOtp',
      429,
      () => {
        fail(
          'requestOtp',
          AppError.rateLimited('IDENTITY_OTP_RATE_LIMITED', 'Trop de codes.', { retryAfterSeconds: 45 }),
        );
        return from(http().post('/api/v1/identity/otp/request')).send(OTP_BODY);
      },
    ],
    [
      'envoi impossible',
      'requestOtp',
      503,
      () => {
        fail('requestOtp', down);
        return from(http().post('/api/v1/identity/otp/request')).send(OTP_BODY);
      },
    ],
    [
      'session web',
      'verifyOtp',
      200,
      () => from(http().post('/api/v1/identity/otp/verify')).send(VERIFY_BODY),
    ],
    [
      'session mobile',
      'verifyOtp',
      200,
      () => from(http().post('/api/v1/identity/otp/verify'), 'mobile').send(VERIFY_BODY),
    ],
    [
      'double authentification',
      'verifyOtp',
      200,
      () => {
        identity.stub.on('verifyOtp', async () => ({
          result: {
            mfaRequired: {
              mfaToken: 'mfa',
              expiresAt: '2026-10-17T10:05:00.000Z',
              methods: ['MFA_METHOD_TOTP'],
              enrollmentRequired: true,
            },
          },
        }));
        return from(http().post('/api/v1/identity/otp/verify'), 'backoffice').send(VERIFY_BODY);
      },
    ],
    [
      'code incorrect',
      'verifyOtp',
      400,
      () => {
        fail(
          'verifyOtp',
          AppError.invalid('IDENTITY_OTP_INVALID', 'Code incorrect.', { attemptsRemaining: 3 }),
        );
        return from(http().post('/api/v1/identity/otp/verify')).send(VERIFY_BODY);
      },
    ],
    [
      'compte suspendu',
      'verifyOtp',
      403,
      () => {
        fail('verifyOtp', suspended);
        return from(http().post('/api/v1/identity/otp/verify')).send(VERIFY_BODY);
      },
    ],
    [
      'code expiré',
      'verifyOtp',
      422,
      () => {
        fail('verifyOtp', AppError.precondition('IDENTITY_OTP_EXPIRED', 'Le code a expiré.'));
        return from(http().post('/api/v1/identity/otp/verify')).send(VERIFY_BODY);
      },
    ],
    [
      'configuration de l’application',
      'enrollTotp',
      200,
      () => from(http().post('/api/v1/identity/mfa/totp/enroll'), 'backoffice').send({ mfaToken: 'mfa' }),
    ],
    [
      'jeton de double authentification absent',
      'enrollTotp',
      400,
      () => from(http().post('/api/v1/identity/mfa/totp/enroll'), 'backoffice').send({}),
    ],
    [
      'jeton de double authentification expiré',
      'enrollTotp',
      401,
      () => {
        fail('enrollTotp', AppError.unauthenticated('IDENTITY_MFA_TOKEN_INVALID', 'Étape expirée.'));
        return from(http().post('/api/v1/identity/mfa/totp/enroll'), 'backoffice').send({
          mfaToken: 'mfa',
        });
      },
    ],
    [
      'application déjà configurée',
      'enrollTotp',
      422,
      () => {
        fail('enrollTotp', AppError.precondition('IDENTITY_MFA_ALREADY_ENROLLED', 'Déjà configurée.'));
        return from(http().post('/api/v1/identity/mfa/totp/enroll'), 'backoffice').send({
          mfaToken: 'mfa',
        });
      },
    ],
    [
      'configuration confirmée',
      'confirmTotp',
      200,
      () =>
        from(http().post('/api/v1/identity/mfa/totp/confirm'), 'backoffice').send({
          mfaToken: 'mfa',
          code: '287082',
        }),
    ],
    [
      'premier code faux',
      'confirmTotp',
      400,
      () => {
        fail(
          'confirmTotp',
          AppError.invalid('IDENTITY_MFA_CODE_INVALID', 'Code incorrect.', { attemptsRemaining: 4 }),
        );
        return from(http().post('/api/v1/identity/mfa/totp/confirm'), 'backoffice').send({
          mfaToken: 'mfa',
          code: '000000',
        });
      },
    ],
    [
      'compte sans rôle du back-office',
      'confirmTotp',
      403,
      () => {
        fail('confirmTotp', AppError.forbidden('IDENTITY_BACKOFFICE_FORBIDDEN', 'Accès refusé.'));
        return from(http().post('/api/v1/identity/mfa/totp/confirm'), 'backoffice').send({
          mfaToken: 'mfa',
          code: '287082',
        });
      },
    ],
    [
      'seconde étape réussie',
      'verifyMfa',
      200,
      () =>
        from(http().post('/api/v1/identity/mfa/verify'), 'backoffice').send({
          mfaToken: 'mfa',
          method: 'totp',
          code: '081804',
        }),
    ],
    [
      'méthode SMS refusée',
      'verifyMfa',
      400,
      () =>
        from(http().post('/api/v1/identity/mfa/verify'), 'backoffice').send({
          mfaToken: 'mfa',
          method: 'sms',
          code: '081804',
        }),
    ],
    [
      'trop de codes faux',
      'verifyMfa',
      422,
      () => {
        fail('verifyMfa', AppError.precondition('IDENTITY_MFA_TOO_MANY_ATTEMPTS', 'Recommencez.'));
        return from(http().post('/api/v1/identity/mfa/verify'), 'backoffice').send({
          mfaToken: 'mfa',
          method: 'recovery_code',
          code: '7KQ2M-X9PDA',
        });
      },
    ],
    [
      'renouvellement web',
      'refreshSession',
      200,
      () => from(http().post('/api/v1/identity/token/refresh')).set('Cookie', '__Secure-ksp_rt=rt-old'),
    ],
    [
      'renouvellement mobile',
      'refreshSession',
      200,
      () => from(http().post('/api/v1/identity/token/refresh'), 'mobile').send({ refreshToken: 'rt-old' }),
    ],
    [
      'jeton dans le corps sur le web',
      'refreshSession',
      400,
      () => from(http().post('/api/v1/identity/token/refresh')).send({ refreshToken: 'rt-old' }),
    ],
    ['cookie absent', 'refreshSession', 401, () => from(http().post('/api/v1/identity/token/refresh'))],
    [
      'compte suspendu au renouvellement',
      'refreshSession',
      403,
      () => {
        fail('refreshSession', suspended);
        return from(http().post('/api/v1/identity/token/refresh'), 'mobile').send({ refreshToken: 'rt' });
      },
    ],
    [
      'déconnexion',
      'logout',
      200,
      () => authed(http().post('/api/v1/identity/logout'), 'web').send({ scope: 'all_devices' }),
    ],
    [
      'portée inconnue',
      'logout',
      400,
      () => authed(http().post('/api/v1/identity/logout'), 'web').send({ scope: 'everything' }),
    ],
    ['non connecté', 'logout', 401, () => from(http().post('/api/v1/identity/logout'))],
    ['profil', 'getMe', 200, () => authed(http().get('/api/v1/identity/me'))],
    [
      'profil d’un compte en cours de suppression, session restreinte',
      'getMe',
      200,
      async () => {
        identity.stub.on('getMe', async () => ({
          user: { ...protoUser, status: 'USER_STATUS_DELETION_PENDING' },
          profileIncomplete: false,
          pendingEmail: '',
          activeContext: protoIndividual,
          deletion: {
            requestedAt: '2026-11-05T10:00:00.000Z',
            scheduledFor: '2026-12-05T10:00:00.000Z',
            postponedBy: [
              {
                service: 'billing',
                kind: 'unpaid_invoice',
                reference: 'FAC-2026-000042',
                description: 'Facture à payer.',
              },
            ],
          },
        }));
        return asUser(http().get('/api/v1/identity/me'), await restrictedToken());
      },
    ],
    [
      'suppression demandée',
      'requestAccountDeletion',
      200,
      () => authed(http().post('/api/v1/identity/me/deletion'), 'web'),
    ],
    [
      'suppression refusée : obligations en cours',
      'requestAccountDeletion',
      422,
      () => {
        fail(
          'requestDeletion',
          AppError.precondition('IDENTITY_DELETION_BLOCKED', 'Opérations en cours.', {
            obligations: [
              {
                service: 'cleaning',
                kind: 'open_cleaning_mission',
                reference: 'm-1',
                description: 'Prestation en cours.',
              },
            ],
          }),
        );
        return authed(http().post('/api/v1/identity/me/deletion'));
      },
    ],
    [
      'suppression refusée : service injoignable',
      'requestAccountDeletion',
      503,
      () => {
        fail(
          'requestDeletion',
          AppError.unavailable('IDENTITY_DELETION_CHECK_UNAVAILABLE', 'Réessayez plus tard.', {
            services: ['payment'],
          }),
        );
        return authed(http().post('/api/v1/identity/me/deletion'));
      },
    ],
    [
      'session restreinte : pas de nouvelle demande',
      'requestAccountDeletion',
      403,
      async () => asUser(http().post('/api/v1/identity/me/deletion'), await restrictedToken()),
    ],
    [
      'suppression annulée depuis la session restreinte',
      'cancelAccountDeletion',
      200,
      async () => asUser(http().delete('/api/v1/identity/me/deletion'), await restrictedToken()),
    ],
    [
      'annulation depuis une session fermée',
      'cancelAccountDeletion',
      401,
      () => {
        fail('cancelDeletion', AppError.unauthenticated('IDENTITY_SESSION_REVOKED', 'Session fermée.'));
        return authed(http().delete('/api/v1/identity/me/deletion'));
      },
    ],
    [
      'session restreinte : autre route refusée',
      'updateMe',
      403,
      async () =>
        asUser(http().patch('/api/v1/identity/me'), await restrictedToken()).send({ firstName: 'Koffi' }),
    ],
    ['profil sans jeton', 'getMe', 401, () => from(http().get('/api/v1/identity/me'), 'none')],
    [
      'compte supprimé',
      'getMe',
      404,
      () => {
        fail('getMe', AppError.notFound('IDENTITY_USER_NOT_FOUND', 'Compte introuvable.'));
        return authed(http().get('/api/v1/identity/me'));
      },
    ],
    [
      'identity indisponible',
      'getMe',
      503,
      () => {
        fail('getMe', AppError.unavailable('IDENTITY_UNAVAILABLE', 'Indisponible.'));
        return authed(http().get('/api/v1/identity/me'));
      },
    ],
    [
      'profil complété',
      'updateMe',
      200,
      () => authed(http().patch('/api/v1/identity/me')).send({ firstName: 'Koffi', lastName: 'Adjovi' }),
    ],
    [
      'nom invalide',
      'updateMe',
      400,
      () => {
        fail('updateMe', AppError.invalid('IDENTITY_NAME_INVALID', 'Nom invalide.', { field: 'firstName' }));
        return authed(http().patch('/api/v1/identity/me')).send({ firstName: 'K0ffi' });
      },
    ],
    [
      'modification sans jeton',
      'updateMe',
      401,
      () => from(http().patch('/api/v1/identity/me'), 'none').send({ firstName: 'Koffi' }),
    ],
    [
      'code envoyé à la nouvelle adresse',
      'changeEmail',
      200,
      async () =>
        asUser(http().put('/api/v1/identity/me/email'), await newUserToken()).send({
          email: 'Compta@Entreprise.bj',
        }),
    ],
    [
      'adresse refusée par identity',
      'changeEmail',
      400,
      async () => {
        fail('changeEmail', AppError.invalid('IDENTITY_EMAIL_INVALID', 'Adresse invalide.'));
        return asUser(http().put('/api/v1/identity/me/email'), await newUserToken()).send({
          email: 'compta@',
        });
      },
    ],
    [
      'champ inconnu',
      'changeEmail',
      400,
      async () =>
        asUser(http().put('/api/v1/identity/me/email'), await newUserToken()).send({
          email: 'a@b.bj',
          verified: true,
        }),
    ],
    [
      'adresse sans jeton',
      'changeEmail',
      401,
      () => from(http().put('/api/v1/identity/me/email'), 'none').send({ email: 'a@b.bj' }),
    ],
    [
      'adresse déjà vérifiée',
      'changeEmail',
      422,
      async () => {
        fail(
          'changeEmail',
          AppError.precondition('IDENTITY_EMAIL_ALREADY_VERIFIED', 'Adresse déjà vérifiée.'),
        );
        return asUser(http().put('/api/v1/identity/me/email'), await newUserToken()).send({
          email: 'a@b.bj',
        });
      },
    ],
    [
      'trop de codes',
      'changeEmail',
      429,
      async () => {
        fail(
          'changeEmail',
          AppError.rateLimited('IDENTITY_OTP_RATE_LIMITED', 'Trop de codes.', { retryAfterSeconds: 40 }),
        );
        return asUser(http().put('/api/v1/identity/me/email'), await newUserToken()).send({
          email: 'a@b.bj',
        });
      },
    ],
    [
      'e-mail non envoyé',
      'changeEmail',
      503,
      async () => {
        fail(
          'changeEmail',
          AppError.unavailable('IDENTITY_OTP_SEND_FAILED', "L'e-mail n'a pas pu être envoyé."),
        );
        return asUser(http().put('/api/v1/identity/me/email'), await newUserToken()).send({
          email: 'a@b.bj',
        });
      },
    ],
    [
      'adresse confirmée',
      'confirmEmail',
      200,
      async () =>
        asUser(http().post('/api/v1/identity/me/email/verify'), await newUserToken()).send({
          code: '482913',
        }),
    ],
    [
      'code mal formé',
      'confirmEmail',
      400,
      async () =>
        asUser(http().post('/api/v1/identity/me/email/verify'), await newUserToken()).send({ code: '48a' }),
    ],
    [
      'code incorrect',
      'confirmEmail',
      400,
      async () => {
        fail(
          'confirmEmail',
          AppError.invalid('IDENTITY_OTP_INVALID', 'Code incorrect.', { attemptsRemaining: 4 }),
        );
        return asUser(http().post('/api/v1/identity/me/email/verify'), await newUserToken()).send({
          code: '000000',
        });
      },
    ],
    [
      'adresse prise par un autre compte',
      'confirmEmail',
      409,
      async () => {
        fail('confirmEmail', AppError.conflict('IDENTITY_EMAIL_ALREADY_USED', 'Adresse déjà utilisée.'));
        return asUser(http().post('/api/v1/identity/me/email/verify'), await newUserToken()).send({
          code: '482913',
        });
      },
    ],
    [
      'code expiré',
      'confirmEmail',
      422,
      async () => {
        fail('confirmEmail', AppError.precondition('IDENTITY_OTP_EXPIRED', 'Le code a expiré.'));
        return asUser(http().post('/api/v1/identity/me/email/verify'), await newUserToken()).send({
          code: '482913',
        });
      },
    ],
    ['clés publiques', 'getJwks', 200, () => from(http().get('/.well-known/jwks.json'), 'none')],
    ...serviceScenarios(),
    ...cleaningScenarios(),
    // Fiche client
    ...customerFileScenarios(),
    ...financeScenarios(),
  ];

  /**
   * Finance (ADR-065) : un succès par route, avec la permission de la route dans le jeton (seule
   * condition d'accès), puis les refus : permission absente, transaction introuvable, paramètre
   * invalide.
   */
  function financeScenarios(): typeof scenarios {
    const ID = '0193a1e2-11a9-7c44-9d55-6e7f8a9b0c1d';
    const PERIOD = 'from=2026-11-01T00:00:00Z&to=2026-12-01T00:00:00Z';
    const call = async (operationId: string, options: { perms?: string[]; query?: string } = {}) => {
      const { path, op } = operation(operationId);
      const bearer = await keys.accessToken({
        claims: { client_id: 'backoffice', mfa: true, perms: options.perms ?? [op['x-ksp-permission']] },
      });
      const query = options.query ?? (operationId === 'exportFinanceTransactions' ? PERIOD : '');
      return from(http().get(`${path.replace('{id}', ID)}${query ? `?${query}` : ''}`), 'backoffice').set(
        'Authorization',
        `Bearer ${bearer}`,
      );
    };
    const successes = FINANCE_ROUTES.map(
      (route) =>
        [
          `succès ${route.operationId}`,
          route.operationId,
          200,
          () => call(route.operationId),
        ] as (typeof scenarios)[number],
    );
    return [
      ...successes,
      [
        'finance : permission du portefeuille absente',
        'getPlatformWallet',
        403,
        () => call('getPlatformWallet', { perms: ['wallet.transactions.read'] }),
      ],
      [
        'finance : admin du Nettoyage sur toutes les transactions',
        'listFinanceTransactions',
        403,
        () => call('listFinanceTransactions', { perms: ['wallet.transactions.read_cleaning'] }),
      ],
      [
        'finance : activité inconnue',
        'listFinanceTransactions',
        400,
        () => call('listFinanceTransactions', { query: 'activity=tourism' }),
      ],
      [
        'finance : transaction d’une autre activité, introuvable',
        'getCleaningFinanceTransaction',
        404,
        () => {
          wallet.stub.on('getTransaction', () =>
            Promise.reject(AppError.notFound('WALLET_TRANSACTION_NOT_FOUND', 'Introuvable.')),
          );
          return call('getCleaningFinanceTransaction');
        },
      ],
      [
        'finance : export sans période',
        'exportFinanceTransactions',
        400,
        () => call('exportFinanceTransactions', { query: 'activity=cleaning' }),
      ],
      [
        'finance : export sans la permission d’export',
        'exportFinanceTransactions',
        403,
        () => call('exportFinanceTransactions', { perms: ['wallet.transactions.read'] }),
      ],
    ];
  }

  /**
   * Facturation, paiement, fichiers, portefeuille, documents, organisations, comptes, notifications :
   * un succès par opération, construit depuis le contrat (exemple de corps, en-tête Idempotency-Key,
   * jeton client ou back-office), puis les erreurs propres aux routes.
   */
  function serviceScenarios(): typeof scenarios {
    const ID = '0192f1c4-7a2b-7c3d-8e4f-5a6b7c8d1001';
    type Auth = 'customer' | 'staff' | 'staff_no_mfa' | 'partner' | 'none';
    const call = (operationId: string, options: { auth?: Auth; body?: unknown; key?: boolean } = {}) => {
      const { path, method, op } = operation(operationId);
      const backoffice = path.startsWith('/api/v1/admin/');
      const url = path
        .replace('{id}', ID)
        .replace('{code}', 'home_cleaning')
        // Photo d'un passage et indisponibilité d'un agent (ADR-053).
        .replace('{file}', ID)
        .replace('{unavailability}', ID)
        // Jeton d'un lien : de signature (document, ADR-044) ou de paiement (ADR-040).
        .replace(
          '{token}',
          path.startsWith('/api/v1/document/')
            ? SIGNING_TOKEN
            : path.startsWith('/api/v1/recovery/')
              ? DEBTOR_TOKEN
              : LINK_TOKEN,
        )
        // Recouvrement : ligne d'un import, année des jours fériés, objets d'un dossier.
        .replace('{row}', '2')
        .replace('{year}', '2027')
        .replace('{notice}', ID)
        .replace('{dispute}', ID)
        .replace('{assignment}', ID)
        .replace('{document}', ID)
        .replace('{type}', 'organization');
      // Paramètres de requête obligatoires : la première valeur permise.
      const query = (op.parameters ?? [])
        .filter((p) => p.in === 'query' && p.required)
        .map((p) => `${p.name}=${String((p.schema?.['enum'] as unknown[] | undefined)?.[0] ?? '1')}`)
        .join('&');
      let req = from(
        http()[method.toLowerCase() as 'get' | 'post' | 'put' | 'patch'](query ? `${url}?${query}` : url),
        backoffice ? 'backoffice' : 'web',
      );
      const partner = path.startsWith('/api/v1/recovery/partner/');
      const auth: Auth =
        options.auth ??
        (op['x-ksp-access'] === 'public' ? 'none' : backoffice ? 'staff' : partner ? 'partner' : 'customer');
      const bearer = {
        customer: token,
        staff: staffToken,
        staff_no_mfa: staffWithoutMfa,
        partner: partnerToken,
        none: null,
      }[auth];
      if (bearer) req = req.set('Authorization', `Bearer ${bearer}`);
      // Session du débiteur sans compte (ADR-061).
      if ((op.parameters ?? []).some((p) => p.$ref?.endsWith('/DebtorSessionHeader'))) {
        req = req.set('X-Debtor-Session', DEBTOR_TOKEN);
      }
      const needsKey = (op.parameters ?? []).some((p) => p.$ref?.endsWith('/IdempotencyKey'));
      if (options.key ?? needsKey) req = req.set('Idempotency-Key', 'cle-0192f1c4-0001');
      const content = op.requestBody?.content['application/json'];
      // Exemple unique, sinon le premier des exemples nommés.
      const body = options.body ?? content?.example ?? Object.values(content?.examples ?? {})[0]?.value;
      return body === undefined ? req : req.send(body as object);
    };
    const successes = exposed
      // Fiche client : ses scénarios portent un jeton avec permissions (customerFileScenarios).
      .filter(({ path }) => !path.startsWith('/api/v1/admin/customers/'))
      .filter(
        ({ path }) =>
          path.includes('/billing') ||
          // Préfixes du paiement seulement : les routes du recouvrement contiennent aussi « /payment ».
          ((path.startsWith('/api/v1/payment/') || path.startsWith('/api/v1/admin/payment/')) &&
            !path.includes('/webhooks/')) ||
          (path.includes('/recovery/') && !path.startsWith('/api/v1/admin/finance/')) ||
          path.startsWith('/api/v1/file/') ||
          path.includes('/wallet') ||
          path.startsWith('/api/v1/document/') ||
          path.includes('/organizations') ||
          path.includes('/accounts') ||
          path.includes('/notification/') ||
          path.startsWith('/api/v1/admin/identity/roles') ||
          path === '/api/v1/admin/identity/permissions' ||
          path === '/api/v1/identity/context',
      )
      .map(
        ({ op }) =>
          [
            `succès ${op.operationId}`,
            op.operationId,
            op.responses['200'] ? 200 : 201,
            () => call(op.operationId),
          ] as (typeof scenarios)[number],
      );
    const fileFails = (method: Parameters<typeof file.stub.on>[0], error: AppError) =>
      file.stub.on(method, () => Promise.reject(error));
    const documentFails = (method: Parameters<typeof documents.stub.on>[0], error: AppError) =>
      documents.stub.on(method, () => Promise.reject(error));
    const documentErrors: typeof scenarios = [
      [
        'document d’un autre compte',
        'getMyDocument',
        404,
        () => {
          documentFails('getMyDocument', AppError.notFound('DOCUMENT_NOT_FOUND', 'Introuvable.'));
          return call('getMyDocument');
        },
      ],
      [
        'code de signature demandé trop tôt',
        'sendDocumentSignatureCode',
        429,
        () => {
          documentFails(
            'sendSignatureCode',
            AppError.rateLimited('DOCUMENT_CODE_TOO_SOON', 'Patientez.', { retryAfterSeconds: 42 }),
          );
          return call('sendDocumentSignatureCode');
        },
      ],
      [
        'signature : code faux',
        'signDocument',
        400,
        () => {
          documentFails(
            'signDocument',
            AppError.invalid('DOCUMENT_CODE_INVALID', 'Code faux.', { attemptsLeft: 4 }),
          );
          return call('signDocument');
        },
      ],
      [
        'signature : code mal formé refusé par la gateway',
        'signDocument',
        400,
        () => call('signDocument', { body: { code: '48 29', consent: true } }),
      ],
      [
        'signature : document modifié depuis sa production',
        'signDocument',
        422,
        () => {
          documentFails(
            'signDocument',
            AppError.precondition('DOCUMENT_CONTENT_CHANGED', 'Le document a été modifié.'),
          );
          return call('signDocument');
        },
      ],
      [
        'lien de signature inconnu',
        'getSigningSession',
        404,
        () => {
          documentFails(
            'getSigningSession',
            AppError.notFound('DOCUMENT_SIGNATURE_NOT_FOUND', 'Introuvable.'),
          );
          return call('getSigningSession');
        },
      ],
      [
        'lien : demande expirée',
        'sendSigningCode',
        422,
        () => {
          documentFails(
            'sendSigningCode',
            AppError.precondition('DOCUMENT_SIGNATURE_CLOSED', 'Expirée.', { status: 'expired' }),
          );
          return call('sendSigningCode');
        },
      ],
      [
        'lien : document injoignable',
        'signWithLink',
        503,
        () => {
          documentFails(
            'signWithLink',
            AppError.unavailable('DOCUMENT_DEPENDENCY_UNAVAILABLE', 'Indisponible.', { dependency: 'file' }),
          );
          return call('signWithLink');
        },
      ],
    ];
    const errors: typeof scenarios = [
      [
        'fichier : type refusé pour la finalité',
        'createFileUpload',
        400,
        () => {
          fileFails(
            'createUpload',
            AppError.invalid('FILE_TYPE_NOT_ALLOWED', 'Type refusé.', { allowed: ['image/jpeg'] }),
          );
          return call('createFileUpload');
        },
      ],
      [
        'fichier : finalité inconnue refusée par la gateway',
        'createFileUpload',
        400,
        () =>
          call('createFileUpload', {
            body: { purpose: 'selfie', fileName: 'a.jpg', contentType: 'image/jpeg', sizeBytes: 10 },
          }),
      ],
      [
        'fichier : quota atteint',
        'createFileUpload',
        422,
        () => {
          fileFails(
            'createUpload',
            AppError.precondition('FILE_QUOTA_EXCEEDED', 'Quota atteint.', {
              limit: 'pending_uploads',
              value: 20,
            }),
          );
          return call('createFileUpload');
        },
      ],
      [
        'fichier : finalité réservée aux services',
        'createFileUpload',
        403,
        () => {
          fileFails('createUpload', AppError.forbidden('FILE_PURPOSE_FORBIDDEN', 'Réservé.'));
          return call('createFileUpload');
        },
      ],
      [
        'fichier : contenu refusé à la confirmation',
        'completeFileUpload',
        422,
        () => {
          fileFails(
            'completeUpload',
            AppError.precondition('FILE_UPLOAD_REJECTED', 'Contenu refusé.', { reason: 'type_mismatch' }),
          );
          return call('completeFileUpload');
        },
      ],
      [
        'fichier : stockage injoignable',
        'completeFileUpload',
        503,
        () => {
          fileFails('completeUpload', AppError.unavailable('FILE_STORAGE_UNAVAILABLE', 'Indisponible.'));
          return call('completeFileUpload');
        },
      ],
      [
        'fichier d’un autre compte',
        'getMyFile',
        404,
        () => {
          fileFails('getMyFile', AppError.notFound('FILE_NOT_FOUND', 'Introuvable.'));
          return call('getMyFile');
        },
      ],
      [
        'fichier pas encore disponible',
        'getMyFileDownloadUrl',
        422,
        () => {
          fileFails('createMyDownloadUrl', AppError.precondition('FILE_NOT_AVAILABLE', 'Indisponible.'));
          return call('getMyFileDownloadUrl');
        },
      ],
      [
        'succès receiveFedapayWebhook',
        'receiveFedapayWebhook',
        200,
        () =>
          from(http().post('/api/v1/payment/webhooks/fedapay'), 'none')
            .set('X-FEDAPAY-SIGNATURE', 't=1761900000,s=abc')
            .set('Content-Type', 'application/json')
            .send('{"name":"transaction.approved","entity":{"id":104571}}'),
      ],
      [
        'notification FedaPay : signature refusée',
        'receiveFedapayWebhook',
        400,
        () => {
          payment.stub.on('receiveProviderNotification', () =>
            Promise.reject(AppError.invalid('PAYMENT_WEBHOOK_SIGNATURE_INVALID', 'Signature fausse.')),
          );
          return from(http().post('/api/v1/payment/webhooks/fedapay'), 'none')
            .set('X-FEDAPAY-SIGNATURE', 't=1,s=00')
            .send({ name: 'x' });
        },
      ],
      [
        'paiement : rien à payer',
        'createPayment',
        422,
        () => {
          payment.stub.on('createPayment', () =>
            Promise.reject(AppError.precondition('PAYMENT_NOTHING_DUE', 'Rien à payer.')),
          );
          return call('createPayment');
        },
      ],
      [
        'paiement : clé réutilisée pour un autre objet',
        'createPayment',
        409,
        () => {
          payment.stub.on('createPayment', () =>
            Promise.reject(AppError.conflict('PAYMENT_IDEMPOTENCY_KEY_REUSED', 'Clé déjà utilisée.')),
          );
          return call('createPayment');
        },
      ],
      [
        'paiement hors périmètre',
        'getMyPayment',
        404,
        () => {
          payment.stub.on('getMyPayment', () =>
            Promise.reject(AppError.notFound('PAYMENT_NOT_FOUND', 'Introuvable.')),
          );
          return call('getMyPayment');
        },
      ],
      [
        'paiements (back-office) sans double authentification',
        'listPayments',
        403,
        () => call('listPayments', { auth: 'staff_no_mfa' }),
      ],
      [
        'paiement : écart de montant pas encore traité par la finance',
        'createPayment',
        409,
        () => {
          payment.stub.on('createPayment', () =>
            Promise.reject(
              AppError.conflict(
                'PAYMENT_UNDER_REVIEW',
                'Un paiement est en cours de vérification ; contactez le support KSP.',
              ),
            ),
          );
          return call('createPayment');
        },
      ],
      [
        'écart de montant : paiement qui n’est pas en écart',
        'resolvePaymentMismatch',
        422,
        () => {
          payment.stub.on('resolveAmountMismatch', () =>
            Promise.reject(AppError.precondition('PAYMENT_NOT_AMOUNT_MISMATCH', 'Pas un écart.')),
          );
          return call('resolvePaymentMismatch');
        },
      ],
      [
        'écart de montant déjà traité',
        'resolvePaymentMismatch',
        409,
        () => {
          payment.stub.on('resolveAmountMismatch', () =>
            Promise.reject(AppError.conflict('PAYMENT_MISMATCH_ALREADY_RESOLVED', 'Déjà traité.')),
          );
          return call('resolvePaymentMismatch');
        },
      ],
      [
        'écart de montant : note vide',
        'resolvePaymentMismatch',
        400,
        () => call('resolvePaymentMismatch', { body: { note: '' } }),
      ],
      [
        'facture d’un autre client',
        'getMyInvoice',
        404,
        () => {
          billing.stub.on('getMyInvoice', () =>
            Promise.reject(AppError.notFound('BILLING_INVOICE_NOT_FOUND', 'Facture introuvable.')),
          );
          return call('getMyInvoice');
        },
      ],
      [
        'factures : état inconnu',
        'listMyInvoices',
        400,
        () =>
          from(http().get('/api/v1/billing/invoices?status=late')).set('Authorization', `Bearer ${token}`),
      ],
      [
        'factures du back-office pour un client',
        'listInvoices',
        403,
        () => call('listInvoices', { auth: 'customer' }),
      ],
      // Recouvrement (ADR-064).
      [
        'facture de commission d’un autre créancier',
        'getMyCommissionInvoice',
        404,
        () => {
          billing.stub.on('getMyCommissionInvoice', () =>
            Promise.reject(AppError.notFound('BILLING_INVOICE_NOT_FOUND', 'Facture introuvable.')),
          );
          return call('getMyCommissionInvoice');
        },
      ],
      [
        'factures de commission : mois mal formé',
        'listMyCommissionInvoices',
        400,
        () =>
          from(http().get('/api/v1/billing/commission-invoices?period=2026-13')).set(
            'Authorization',
            `Bearer ${token}`,
          ),
      ],
      [
        'factures de commission du back-office pour un client',
        'listCommissionInvoices',
        403,
        () => call('listCommissionInvoices', { auth: 'customer' }),
      ],
      [
        'facture de commission inconnue au back-office',
        'getCommissionInvoice',
        404,
        () => {
          billing.stub.on('getCommissionInvoice', () =>
            Promise.reject(AppError.notFound('BILLING_INVOICE_NOT_FOUND', 'Facture introuvable.')),
          );
          return call('getCommissionInvoice');
        },
      ],
      [
        'paiement au-delà du reste dû',
        'recordInvoicePayment',
        400,
        () => {
          billing.stub.on('recordInvoicePayment', () =>
            Promise.reject(
              AppError.invalid('BILLING_PAYMENT_INVALID', 'Paiement refusé.', { reason: 'exceeds_balance' }),
            ),
          );
          return call('recordInvoicePayment');
        },
      ],
      [
        'facture déjà payée',
        'recordInvoicePayment',
        422,
        () => {
          billing.stub.on('recordInvoicePayment', () =>
            Promise.reject(AppError.precondition('BILLING_INVALID_TRANSITION', 'Facture déjà payée.')),
          );
          return call('recordInvoicePayment');
        },
      ],
      [
        'réglages de facturation : délai hors bornes',
        'updateBillingSettings',
        400,
        () => call('updateBillingSettings', { body: { paymentTermDays: 0 } }),
      ],
      [
        'compte entreprise : IFU déjà enregistré',
        'createOrganization',
        409,
        () => {
          fail(
            'createOrganization',
            AppError.conflict('IDENTITY_ORGANIZATION_ALREADY_EXISTS', 'IFU déjà enregistré.'),
          );
          return call('createOrganization');
        },
      ],
      [
        'compte entreprise : champ inconnu',
        'createOrganization',
        400,
        () =>
          call('createOrganization', { body: { legalName: 'SARL', address: 'Cotonou', ifu: '1', tva: 18 } }),
      ],
      [
        'contexte : organisation en attente de validation',
        'switchContext',
        422,
        () => {
          fail(
            'switchContext',
            AppError.precondition('IDENTITY_ORGANIZATION_NOT_ACTIVE', 'En attente de validation.', {
              status: 'pending_review',
            }),
          );
          return call('switchContext');
        },
      ],
      [
        'contexte : organisation d’un autre client',
        'switchContext',
        404,
        () => {
          fail(
            'switchContext',
            AppError.notFound('IDENTITY_ORGANIZATION_NOT_FOUND', 'Organisation introuvable.'),
          );
          return call('switchContext');
        },
      ],
      [
        'contexte : identifiant mal formé',
        'switchContext',
        400,
        () => call('switchContext', { body: { organizationId: 'abc' } }),
      ],
      [
        'e-mail de facturation : réservé à l’administrateur',
        'changeOrganizationBillingEmail',
        403,
        () => {
          fail(
            'changeOrganizationBillingEmail',
            AppError.forbidden('IDENTITY_ORGANIZATION_FORBIDDEN', 'Réservé à un administrateur.'),
          );
          return call('changeOrganizationBillingEmail');
        },
      ],
      [
        'validation d’une organisation déjà validée',
        'validateOrganization',
        422,
        () => {
          fail(
            'validateOrganization',
            AppError.precondition('IDENTITY_ORGANIZATION_INVALID_TRANSITION', 'Décision impossible.', {
              from: 'active',
              action: 'validate',
            }),
          );
          return call('validateOrganization');
        },
      ],
      ['refus sans motif', 'rejectOrganization', 400, () => call('rejectOrganization', { body: {} })],
      [
        'recherche de compte : numéro hors E.164',
        'findAccountByPhone',
        400,
        () => call('findAccountByPhone', { body: { phone: '0197000045' } }),
      ],
      [
        'recherche de compte : aucun compte pour ce numéro',
        'findAccountByPhone',
        404,
        () => {
          identity.stub.on('findAccountByPhone', () =>
            Promise.reject(AppError.notFound('IDENTITY_USER_NOT_FOUND', 'Aucun compte KSP pour ce numéro.')),
          );
          return call('findAccountByPhone');
        },
      ],
      [
        'recherche de compte pour un client',
        'findAccountByPhone',
        403,
        () => call('findAccountByPhone', { auth: 'customer' }),
      ],
      [
        'administration des comptes : recherche trop courte',
        'searchAccounts',
        400,
        () => {
          fail(
            'searchAccounts',
            AppError.invalid('IDENTITY_ACCOUNT_ADMIN_INVALID', 'Recherche trop courte.', { field: 'query' }),
          );
          return call('searchAccounts', { body: { query: 'k' } });
        },
      ],
      [
        'administration des comptes : champ inconnu',
        'searchAccounts',
        400,
        () => call('searchAccounts', { body: { phone: '+2290197000045' } }),
      ],
      [
        'administration des comptes : réservée aux administrateurs',
        'getAccount',
        403,
        () => call('getAccount', { auth: 'customer' }),
      ],
      [
        'administration des comptes : compte introuvable',
        'getAccount',
        404,
        () => {
          fail('getAccount', AppError.notFound('IDENTITY_USER_NOT_FOUND', 'Compte introuvable.'));
          return call('getAccount');
        },
      ],
      [
        'attribution : rôle hors du périmètre',
        'grantAccountRole',
        403,
        () => {
          fail('grantAccountRole', AppError.forbidden('IDENTITY_ROLE_FORBIDDEN', 'Rôle hors périmètre.'));
          return call('grantAccountRole');
        },
      ],
      [
        'attribution sans motif',
        'grantAccountRole',
        400,
        () => call('grantAccountRole', { body: { roleCode: 'cleaning_agent' } }),
      ],
      [
        'retrait du dernier super administrateur',
        'revokeAccountRole',
        422,
        () => {
          fail(
            'revokeAccountRole',
            AppError.precondition('IDENTITY_LAST_SUPER_ADMIN', 'Dernier super administrateur.'),
          );
          return call('revokeAccountRole');
        },
      ],
      [
        'suspension de son propre compte',
        'suspendAccount',
        422,
        () => {
          fail(
            'suspendAccount',
            AppError.precondition('IDENTITY_SELF_ACTION_FORBIDDEN', 'Pas sur son propre compte.'),
          );
          return call('suspendAccount');
        },
      ],
      [
        'réactivation d’un compte actif',
        'reactivateAccount',
        422,
        () => {
          fail(
            'reactivateAccount',
            AppError.precondition('IDENTITY_ACCOUNT_INVALID_TRANSITION', 'Impossible.', {
              from: 'active',
              action: 'reactivate',
            }),
          );
          return call('reactivateAccount');
        },
      ],
      [
        'réinitialisation sans double authentification',
        'resetAccountMfa',
        422,
        () => {
          fail(
            'resetAccountMfa',
            AppError.precondition('IDENTITY_MFA_NOT_ENROLLED', 'Rien à réinitialiser.'),
          );
          return call('resetAccountMfa');
        },
      ],
      [
        'catalogue des rôles sans double authentification',
        'listAssignableRoles',
        403,
        () => call('listAssignableRoles', { auth: 'staff_no_mfa' }),
      ],
      [
        'notification d’un autre compte',
        'markNotificationRead',
        404,
        () => {
          notification.stub.on('markNotificationRead', () =>
            Promise.reject(AppError.notFound('NOTIFICATION_NOT_FOUND', 'Notification introuvable.')),
          );
          return call('markNotificationRead');
        },
      ],
      [
        'notifications : filtre des non lues mal formé',
        'listMyNotifications',
        400,
        () =>
          from(http().get('/api/v1/notification/notifications?unread=oui')).set(
            'Authorization',
            `Bearer ${token}`,
          ),
      ],
      [
        'préférences : champ inconnu',
        'updateMyNotificationPreferences',
        400,
        () => call('updateMyNotificationPreferences', { body: { whatsapp: true, email: true, sms: true } }),
      ],
      [
        'historique des envois pour un client',
        'listNotificationDeliveries',
        403,
        () => call('listNotificationDeliveries', { auth: 'customer' }),
      ],
      [
        'historique des envois : période inexistante',
        'listNotificationDeliveries',
        400,
        () => {
          notification.stub.on('listDeliveries', () =>
            Promise.reject(
              AppError.invalid('NOTIFICATION_VALIDATION_FAILED', 'Date invalide.', { field: 'from' }),
            ),
          );
          return call('listNotificationDeliveries').query({ from: '2026-02-30' });
        },
      ],
      [
        'envoi inconnu',
        'getNotificationDelivery',
        404,
        () => {
          notification.stub.on('getDelivery', () =>
            Promise.reject(AppError.notFound('NOTIFICATION_NOT_FOUND', 'Envoi introuvable.')),
          );
          return call('getNotificationDelivery');
        },
      ],
      [
        'notification indisponible',
        'countMyUnreadNotifications',
        503,
        () => {
          notification.stub.on('countMyUnreadNotifications', () =>
            Promise.reject(AppError.unavailable('NOTIFICATION_UNAVAILABLE', 'Indisponible.')),
          );
          return call('countMyUnreadNotifications');
        },
      ],
      [
        'comptes entreprise du back-office pour un client',
        'listOrganizations',
        403,
        () => call('listOrganizations', { auth: 'customer' }),
      ],
      // Recouvrement (ADR-060, ADR-061).
      [
        'débiteur sans session',
        'recoveryGetDebtorCase',
        401,
        () => from(http().get('/api/v1/recovery/debtor/case')),
      ],
      [
        'lien du débiteur mal formé',
        'recoveryOpenDebtorAccess',
        404,
        () => from(http().get('/api/v1/recovery/debtor/access/court')),
      ],
      [
        'code du débiteur faux',
        'recoveryVerifyDebtorAccessCode',
        400,
        () => {
          recovery.stub.on('verifyDebtorAccessCode', () =>
            Promise.reject(
              AppError.invalid('RECOVERY_DEBTOR_CODE_INVALID', 'Code incorrect.', { attemptsLeft: 4 }),
            ),
          );
          return call('recoveryVerifyDebtorAccessCode');
        },
      ],
      [
        'route partenaire pour un client',
        'recoveryListMyAssignments',
        403,
        () => call('recoveryListMyAssignments', { auth: 'customer' }),
      ],
      [
        'back-office du recouvrement sans double authentification',
        'recoveryAdminListCases',
        403,
        () => call('recoveryAdminListCases', { auth: 'staff_no_mfa' }),
      ],
      [
        'recovery indisponible',
        'recoveryGetMyCase',
        503,
        () => {
          recovery.stub.on('getMyCase', () =>
            Promise.reject(AppError.unavailable('RECOVERY_UNAVAILABLE', 'Indisponible.')),
          );
          return call('recoveryGetMyCase');
        },
      ],
    ];
    return [...successes, ...documentErrors, ...errors];
  }

  /**
   * Nettoyage : un succès par route, construit depuis le contrat. Requête : paramètres de chemin et de
   * requête, corps complet, Idempotency-Key, jeton qui porte la permission de la route et une double
   * authentification récente. Réponse type : exemple complet du schéma REST, converti en message
   * gRPC par la table de la route ; la gateway doit rendre ce même JSON, conforme au contrat.
   */
  function cleaningScenarios(): typeof scenarios {
    const sampler = new ContractSampler(doc.components.schemas as Record<string, SchemaNode>);
    const codec = new CleaningCodec(CLEANING_MESSAGES);
    // Utilisateur à part : ses compteurs de limites ne gênent pas les autres scénarios.
    const subject = '0192f1c4-7a2b-7c3d-8e4f-5a6b7c8d0c1e';
    return (CLEANING_ROUTES as readonly RouteDefinition[]).map((route) => {
      const status = route.successStatus ?? 200;
      const run = async () => {
        const { path, method, op } = operation(route.operationId);
        const binding: CleaningBinding = CLEANING_BINDINGS[route.operationId as CleaningOperationId];
        const content = (
          op.responses['200'] as { content?: Record<string, { schema: SchemaNode }> } | undefined
        )?.content?.['application/json'];
        const expected = content ? sampler.sample(content.schema, true) : undefined;
        cleaning.stub.on(binding.method, async () => {
          if (!binding.response) return {};
          const message = codec.toGrpc(expected, binding.response.codec);
          return binding.response.field ? { [binding.response.field]: message } : message;
        });
        if (route.requiresCompleteProfile) {
          identity.stub.on('getMe', async () => ({
            user: protoUser,
            profileIncomplete: false,
            activeContext: protoIndividual,
          }));
        }
        const parameters = (op.parameters ?? []).map((parameter) => resolveRef(parameter as Json) as Json);
        const values: Record<string, string> = {};
        let url = path;
        for (const parameter of parameters.filter((each) => each['in'] === 'path')) {
          const value = String(sampler.sample(parameter['schema'] as SchemaNode));
          values[parameter['name'] as string] = value;
          url = url.replace(`{${parameter['name'] as string}}`, value);
        }
        const query = Object.fromEntries(
          parameters
            .filter((each) => each['in'] === 'query')
            .map((each) => [each['name'], String(sampler.sample(each['schema'] as SchemaNode, true))]),
        );
        const backoffice = path.startsWith('/api/v1/admin/');
        let req = from(
          http()[method.toLowerCase() as 'get' | 'post' | 'put' | 'patch' | 'delete'](url).query(query),
          backoffice ? 'backoffice' : 'web',
        );
        if (route.access.level === 'authenticated') {
          const permission = route.access.permission ? [route.access.permission] : [];
          const bearer = await keys.accessToken({
            subject,
            claims: { client_id: backoffice ? 'backoffice' : 'web', mfa: true, perms: permission },
          });
          req = req.set('Authorization', `Bearer ${bearer}`);
        }
        if (route.idempotencyKey) req = req.set('Idempotency-Key', 'cle-0192f1c4-0c1e');
        const body = op.requestBody?.content['application/json'];
        const res = await (body ? req.send(sampler.sample(body.schema as SchemaNode, true) as object) : req);

        // Le bon appel gRPC, paramètres de chemin et clé d'idempotence à leur place dans le message.
        const call = cleaning.stub.last(binding.method);
        expect({ status: res.status, service: call?.service }).toEqual({ status, service: binding.service });
        for (const [name, field] of Object.entries(binding.params ?? {})) {
          expect(String(call!.request[field])).toBe(values[name]);
        }
        if (route.idempotencyKey) expect(call!.request['idempotencyKey']).toBe('cle-0192f1c4-0c1e');
        if (expected !== undefined) expect(res.body).toMatchObject(expected as object);
        return res;
      };
      return [`succès ${route.operationId}`, route.operationId, status, run] as (typeof scenarios)[number];
    });
  }

  /**
   * Fiche client : recherche, fiche d'une personne et d'une organisation. Le jeton porte la permission
   * de la route et, selon le scénario, le droit de chaque bloc ; les services simulés répondent leurs
   * messages complets (cleaning : exemple complet de chaque liste).
   */
  function customerFileScenarios(): typeof scenarios {
    const ID = '0192f1c4-7a2b-7c3d-8e4f-5a6b7c8d0002';
    const READ = 'identity.customer.read';
    const BLOCKS = ['wallet', 'cleaning', 'recovery', 'billing'].map(
      (block) => `identity.customer.read_${block}`,
    );
    const ALL = [READ, 'identity.customer.read_contact', ...BLOCKS];
    // Utilisateur à part : ses compteurs de limites ne gênent pas les autres scénarios.
    const subject = '0192f1c4-7a2b-7c3d-8e4f-5a6b7c8d0f1c';
    const send = async (
      operationId: 'searchCustomers' | 'getCustomerFile' | 'getCustomerOrganizationFile',
      perms: string[],
    ) => {
      const { path, method, op } = operation(operationId);
      const url = path.replace('{userId}', ID).replace('{organizationId}', ID);
      const bearer = await keys.accessToken({
        subject,
        claims: { client_id: 'backoffice', mfa: true, perms },
      });
      const req = from(http()[method.toLowerCase() as 'get' | 'post'](url), 'backoffice').set(
        'Authorization',
        `Bearer ${bearer}`,
      );
      const content = op.requestBody?.content['application/json'];
      const body = content?.example ?? Object.values(content?.examples ?? {})[0]?.value;
      return body === undefined ? req : req.send(body as object);
    };
    const file = async (
      operationId: 'getCustomerFile' | 'getCustomerOrganizationFile',
      perms: string[],
      statuses: Record<string, string>,
      arrange: () => void = () => undefined,
    ) => {
      primeCleaningLists(cleaning.stub);
      arrange();
      const res = await send(operationId, perms);
      expect(
        Object.fromEntries(Object.keys(statuses).map((block) => [block, res.body[block]?.status])),
      ).toEqual(statuses);
      return res;
    };
    const everywhere = { wallet: 'ok', cleaning: 'ok', recovery: 'ok', billing: 'ok' };
    return [
      ['succès searchCustomers', 'searchCustomers', 200, () => send('searchCustomers', ALL)],
      [
        'succès getCustomerFile',
        'getCustomerFile',
        200,
        () => file('getCustomerFile', ALL, { identity: 'ok', ...everywhere }),
      ],
      [
        'succès getCustomerOrganizationFile',
        'getCustomerOrganizationFile',
        200,
        () => file('getCustomerOrganizationFile', ALL, { organization: 'ok', ...everywhere }),
      ],
      [
        'fiche client : administrateur du Nettoyage, autres blocs refusés',
        'getCustomerFile',
        200,
        () =>
          file('getCustomerFile', [READ, 'identity.customer.read_cleaning'], {
            identity: 'ok',
            wallet: 'forbidden',
            cleaning: 'ok',
            recovery: 'forbidden',
            billing: 'forbidden',
          }),
      ],
      [
        'fiche client : service en panne, bloc indisponible',
        'getCustomerFile',
        200,
        () =>
          file('getCustomerFile', ALL, { ...everywhere, wallet: 'unavailable' }, () =>
            wallet.stub.on('getHolderWallet', () =>
              Promise.reject(AppError.unavailable('WALLET_UNAVAILABLE', 'Indisponible.')),
            ),
          ),
      ],
      [
        'fiche client : partie du Nettoyage refusée par cleaning',
        'getCustomerOrganizationFile',
        200,
        () =>
          file('getCustomerOrganizationFile', ALL, everywhere, () =>
            cleaning.stub.on('listClaims', () =>
              Promise.reject(AppError.forbidden('AUTH_FORBIDDEN', 'Droits insuffisants.')),
            ),
          ),
      ],
      [
        'fiche client : recherche trop courte',
        'searchCustomers',
        400,
        async () => {
          const { path } = operation('searchCustomers');
          const bearer = await keys.accessToken({
            subject,
            claims: { client_id: 'backoffice', mfa: true, perms: ALL },
          });
          return from(http().post(path), 'backoffice')
            .set('Authorization', `Bearer ${bearer}`)
            .send({ query: 'D' });
        },
      ],
      ['fiche client : sans la permission', 'getCustomerFile', 403, () => send('getCustomerFile', BLOCKS)],
      [
        'fiche client : client inconnu',
        'getCustomerFile',
        404,
        () => {
          fail('getCustomer', AppError.notFound('IDENTITY_USER_NOT_FOUND', 'Compte introuvable.'));
          return send('getCustomerFile', ALL);
        },
      ],
      [
        'fiche client : organisation inconnue',
        'getCustomerOrganizationFile',
        404,
        () => {
          fail(
            'getCustomerOrganization',
            AppError.notFound('IDENTITY_ORGANIZATION_NOT_FOUND', 'Organisation introuvable.'),
          );
          return send('getCustomerOrganizationFile', ALL);
        },
      ],
      [
        'fiche client : identity en panne',
        'getCustomerFile',
        503,
        () => {
          fail('getCustomer', AppError.unavailable('IDENTITY_UNAVAILABLE', 'Indisponible.'));
          return send('getCustomerFile', ALL);
        },
      ],
    ];
  }

  it('chaque opération du contrat a au moins un scénario de succès', () => {
    const succeeded = new Set(scenarios.filter(([, , status]) => status < 300).map(([, id]) => id));
    expect([...succeeded].sort()).toEqual(exposed.map(({ op }) => op.operationId).sort());
  });

  it.each(scenarios)(
    '%s (%s → %i) : réponse conforme au contrat',
    async (_label, operationId, status, run) => {
      const res = await run();
      expect(res.status).toBe(status);
      expect(Object.keys(operation(operationId).op.responses)).toContain(String(status));

      if (status === 204) {
        // Réponse sans corps.
        expect(res.text).toBe('');
      } else if (responseContentTypes(operationId, status).includes('text/csv')) {
        // Finance (ADR-065) : fichier CSV rendu tel quel, avec son nom.
        expect(res.headers['content-type']).toMatch(/^text\/csv/);
        expect(res.headers['content-disposition']).toMatch(/^attachment; filename="[a-z0-9-]+\.csv"$/);
        expect(res.text.split('\r\n')[0]).toMatch(/^\uFEFFdate;transaction;sorte;activite;poste;montant;/);
      } else {
        const validate = responseSchema(operationId, status);
        expect(validate(res.body) ? [] : validate.errors).toEqual([]);
      }
      expect(res.headers['x-correlation-id']).toMatch(/^[0-9a-f-]{36}$/);
      if (status >= 400) {
        expect(res.body.error.correlationId).toBe(res.headers['x-correlation-id']);
        if (status === 429) expect(Number(res.headers['retry-after'])).toBeGreaterThanOrEqual(1);
      }

      // Set-Cookie seulement là où le contrat le déclare.
      const declaredHeaders = Object.keys(
        (resolveRef(operation(operationId).op.responses[String(status)] as Json)['headers'] as Json) ?? {},
      );
      if (res.headers['set-cookie']) expect(declaredHeaders).toContain('Set-Cookie');
    },
  );
});
