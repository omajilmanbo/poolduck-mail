import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { LocationAccessModule } from '../location-access/location-access.module';
import { PrismaModule } from '../prisma.module';
import { BulkMailController } from './bulk-mail.controller';
import { BulkMailProcessor } from './bulk-mail-processor.service';
import { BulkMailService } from './bulk-mail.service';
import { MockBulkMailProvider } from './mock-bulk-mail.provider';
import { StagingBulkMailProcessor } from './staging-bulk-processor.service';
import { StagingBulkOciProvider } from './staging-bulk-oci.provider';

@Module({
  imports: [AuthModule, LocationAccessModule, PrismaModule],
  controllers: [BulkMailController],
  providers: [BulkMailService, BulkMailProcessor, MockBulkMailProvider, StagingBulkMailProcessor, StagingBulkOciProvider],
})
export class BulkMailModule {}
