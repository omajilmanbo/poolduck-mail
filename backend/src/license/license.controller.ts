import { Controller, Get, UseGuards } from '@nestjs/common';
import { CurrentUser } from '../auth/current-user.decorator';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { Roles } from '../auth/roles.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { AuthenticatedUserResponse } from '../auth/auth.types';
import { LicenseService } from './license.service';
import { isBulkMailMockEnabled } from '../bulk-mail/bulk-mail-mode';

@Controller('api/license')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('tenant_manager', 'operator')
export class LicenseController {
  constructor(private readonly licenseService: LicenseService) {}

  @Get('check')
  async check(@CurrentUser() user: AuthenticatedUserResponse) {
    const license = await this.licenseService.checkTenantLicense(user.tenant_id);
    return { ...license, bulk_mail_available: isBulkMailMockEnabled() };
  }
}
