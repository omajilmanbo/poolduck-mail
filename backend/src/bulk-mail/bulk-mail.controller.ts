import {
  Body, Controller, Get, Header, Param, ParseUUIDPipe, Post, Query, UseGuards,
} from '@nestjs/common';
import { AuthenticatedUserResponse } from '../auth/auth.types';
import { CurrentUser } from '../auth/current-user.decorator';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { Roles } from '../auth/roles.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { BulkMailService } from './bulk-mail.service';
import { isBulkMailWorkspaceEnabled } from './bulk-mail-mode';
import { BulkMailConfirmDto, BulkMailPreviewDto, BulkMailRecordsDto } from './dto';

@Controller('api/bulk-mail')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('operator', 'tenant_manager')
export class BulkMailController {
  constructor(private readonly bulk: BulkMailService) {}

  @Get('availability')
  @Header('Cache-Control', 'no-store')
  availability() {
    return { available: isBulkMailWorkspaceEnabled() };
  }

  @Get('recipients')
  @Header('Cache-Control', 'private, no-store')
  recipients(@CurrentUser() user: AuthenticatedUserResponse) {
    return this.bulk.recipients(user);
  }

  @Post('preview')
  @Header('Cache-Control', 'private, no-store')
  preview(@CurrentUser() user: AuthenticatedUserResponse, @Body() body: BulkMailPreviewDto) {
    return this.bulk.preview(user, body);
  }

  @Post('confirm')
  confirm(@CurrentUser() user: AuthenticatedUserResponse, @Body() body: BulkMailConfirmDto) {
    return this.bulk.confirm(user, body.preview_id, body.delivery_mode);
  }

  @Get('records')
  @Header('Cache-Control', 'private, no-store')
  records(@CurrentUser() user: AuthenticatedUserResponse, @Query() query: BulkMailRecordsDto) {
    return this.bulk.records(user, query.cursor);
  }

  @Get('records/:id/recipients')
  @Header('Cache-Control', 'private, no-store')
  recipientsDetail(@CurrentUser() user: AuthenticatedUserResponse, @Param('id', ParseUUIDPipe) id: string) {
    return this.bulk.recipientsDetail(user, id);
  }

  @Get('records/:id/content')
  @Header('Cache-Control', 'private, no-store')
  content(@CurrentUser() user: AuthenticatedUserResponse, @Param('id', ParseUUIDPipe) id: string) {
    return this.bulk.content(user, id);
  }

  @Post('records/:id/stop')
  stop(@CurrentUser() user: AuthenticatedUserResponse, @Param('id', ParseUUIDPipe) id: string) {
    return this.bulk.stop(user, id);
  }
}
