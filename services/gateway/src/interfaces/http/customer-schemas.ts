import { z } from 'zod';

/**
 * Corps des requêtes de la fiche client, repris du contrat OpenAPI (SearchCustomersRequest). identity
 * contrôle la forme de la recherche (IDENTITY_ACCOUNT_ADMIN_INVALID) ; ici, sa présence et sa taille.
 */
export const customerBodies = {
  searchCustomers: z.strictObject({
    query: z.string().min(2).max(100),
    kind: z.enum(['person', 'organization']).optional(),
    limit: z.number().int().min(1).max(50).optional(),
    cursor: z.guid().optional(),
  }),
};
