import { Body, Controller, Get, Headers, Param, ParseUUIDPipe, Post, Query, Res, UseGuards } from '@nestjs/common';
import { AuthenticatedUserResponse } from '../auth/auth.types';
import { CurrentUser } from '../auth/current-user.decorator';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { Roles } from '../auth/roles.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { InsertMissingScanDto, ListMissingScansDto, ReplaceScanActionDto } from './scan-adjustment.dto';
import { ScanAdjustmentsService } from './scan-adjustments.service';

type WriteResponse = { status(code: number): void };

@Controller('api')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('tenant_manager', 'operator')
export class ScanAdjustmentsController {
  constructor(private readonly adjustments: ScanAdjustmentsService) {}

  @Post('scan-events/:scan_event_id/adjustments')
  @Roles('tenant_manager')
  async replace(
    @CurrentUser() user: AuthenticatedUserResponse,
    @Param('scan_event_id', ParseUUIDPipe) eventId: string,
    @Headers('idempotency-key') key: string | undefined,
    @Body() dto: ReplaceScanActionDto,
    @Res({ passthrough: true }) response: WriteResponse,
  ) {
    const result = await this.adjustments.replace(user, eventId.toLowerCase(), dto, key);
    response.status(result.replayed ? 200 : 201);
    return result.receipt;
  }

  @Post('scan-adjustments/missing')
  @Roles('tenant_manager')
  async insert(
    @CurrentUser() user: AuthenticatedUserResponse,
    @Headers('idempotency-key') key: string | undefined,
    @Body() dto: InsertMissingScanDto,
    @Res({ passthrough: true }) response: WriteResponse,
  ) {
    const result = await this.adjustments.insert(user, dto, key);
    response.status(result.replayed ? 200 : 201);
    return result.receipt;
  }

  @Get('scan-adjustments/missing')
  listMissing(@CurrentUser() user: AuthenticatedUserResponse, @Query() dto: ListMissingScansDto) {
    return this.adjustments.listMissing(user, dto);
  }

  @Get('scan-adjustments/missing/:adjustment_id')
  getMissing(
    @CurrentUser() user: AuthenticatedUserResponse,
    @Param('adjustment_id', ParseUUIDPipe) adjustmentId: string,
  ) {
    return this.adjustments.getMissing(user, adjustmentId);
  }
}
