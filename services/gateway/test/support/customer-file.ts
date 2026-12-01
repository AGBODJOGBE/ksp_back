import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse } from 'yaml';
import { type CleaningOperationId } from '../../src/domain/routing/cleaning-routes';
import { CLEANING_BINDINGS, CLEANING_MESSAGES } from '../../src/infrastructure/grpc/cleaning-bindings';
import { type CleaningBinding, CleaningCodec } from '../../src/infrastructure/grpc/cleaning-codec';
import { type CleaningStub } from './cleaning-stub';
import { ContractSampler, type SchemaNode } from './contract-samples';

/**
 * Fiche client : réponses de cleaning pour les quatre listes que la gateway y lit. Le service simulé
 * ne répond rien par défaut ; chaque liste reçoit ici l'exemple complet de son schéma REST, converti
 * en message gRPC par la table de la route, comme le fait le test de conformité du Nettoyage.
 */
export const CUSTOMER_FILE_CLEANING_LISTS = [
  'cleaningListRequests',
  'cleaningListPrograms',
  'cleaningListProgramSessions',
  'cleaningListClaims',
] as const satisfies readonly CleaningOperationId[];

type Json = Record<string, unknown>;

const contract = parse(
  readFileSync(resolve(__dirname, '..', '..', '..', '..', 'contracts', 'openapi', 'ksp-api.v1.yaml'), 'utf8'),
) as {
  paths: Record<string, Record<string, Json>>;
  components: { schemas: Record<string, SchemaNode> };
};

function responseSchema(operationId: string): SchemaNode {
  const operation = Object.values(contract.paths)
    .flatMap((item) => Object.values(item))
    .find((candidate) => candidate['operationId'] === operationId);
  if (!operation) throw new Error(`Opération ${operationId} absente du contrat`);
  const ok = (operation['responses'] as Record<string, { content: Record<string, { schema: SchemaNode }> }>)[
    '200'
  ]!;
  return ok.content['application/json']!.schema;
}

/** Page d'une liste de cleaning, telle que le service la rend en gRPC. */
export interface CleaningPage {
  items: Json[];
  nextCursor: string;
  total: number;
}

/** Exemple complet d'une des listes (un élément, tous ses champs), en message gRPC. */
export function cleaningListSample(operationId: (typeof CUSTOMER_FILE_CLEANING_LISTS)[number]): CleaningPage {
  const binding: CleaningBinding = CLEANING_BINDINGS[operationId];
  const sampler = new ContractSampler(contract.components.schemas);
  const codec = new CleaningCodec(CLEANING_MESSAGES);
  const expected = sampler.sample(responseSchema(operationId), true);
  return codec.toGrpc(expected, binding.response!.codec) as CleaningPage;
}

/** Fixe la réponse des quatre listes de cleaning lues par la fiche client. */
export function primeCleaningLists(
  stub: CleaningStub,
  overrides: Partial<Record<(typeof CUSTOMER_FILE_CLEANING_LISTS)[number], Partial<CleaningPage>>> = {},
): void {
  for (const operationId of CUSTOMER_FILE_CLEANING_LISTS) {
    const page = { ...cleaningListSample(operationId), ...overrides[operationId] };
    stub.on(CLEANING_BINDINGS[operationId].method, async () => page);
  }
}
