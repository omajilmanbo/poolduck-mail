import { Controller, Get, Header, UseGuards } from '@nestjs/common';
import { CurrentUser } from '../auth/current-user.decorator';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { Roles } from '../auth/roles.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { AuthenticatedUserResponse } from '../auth/auth.types';
import { LicenseService } from './license.service';

@Controller('api/license')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('tenant_manager', 'operator')
export class LicenseController {
  constructor(private readonly licenseService: LicenseService) {}

  @Get('check')
  @Header('Cache-Control', 'no-store')
  async check(@CurrentUser() user: AuthenticatedUserResponse) {
    const license = await this.licenseService.checkTenantLicense(user.tenant_id);
    if (user.role === 'tenant_manager') return license;

    return { status: license.status, can_send: license.can_send };
  }
}
