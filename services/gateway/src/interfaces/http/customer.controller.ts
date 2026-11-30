import { Body, Controller, Param, Req } from '@nestjs/common';
import { CustomerFileUseCase } from '../../application/customer/customer-file.use-case';
import { type GatewayRequest } from './http-types';
import { parseParam, commonParams } from './params';
import { Route } from './route.decorator';
import { parseBody, requestBodies } from './schemas';

/**
 * Routes /api/v1/admin/customers (back-office) : recherche d'un client, fiche d'une personne, fiche
 * d'une organisation. Permission et double authentification contrôlées par le garde d'après le
 * manifeste, puis revérifiées par identity. La recherche voyage dans le corps, jamais dans l'adresse
 * (journalisée). Les permissions du jeton décident des blocs d'activité rendus.
 */
@Controller()
export class CustomerHttpController {
  constructor(private readonly customerFile: CustomerFileUseCase) {}

  @Route('searchCustomers')
  search(@Body() body: unknown) {
    return this.customerFile.search(parseBody(requestBodies.searchCustomers, body));
  }

  @Route('getCustomerFile')
  person(@Param('userId') userId: unknown, @Req() request: GatewayRequest) {
    return this.customerFile.person(
      parseParam(commonParams.id, userId, 'userId'),
      request.gateway?.caller?.permissions,
    );
  }

  @Route('getCustomerOrganizationFile')
  organization(@Param('organizationId') organizationId: unknown, @Req() request: GatewayRequest) {
    return this.customerFile.organization(
      parseParam(commonParams.id, organizationId, 'organizationId'),
      request.gateway?.caller?.permissions,
    );
  }
}
