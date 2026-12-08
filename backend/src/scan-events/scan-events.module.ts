import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { LicenseModule } from '../license/license.module';
import { PrismaModule } from '../prisma.module';
import { ScanEventsController } from './scan-events.controller';
import { ScanEventsService } from './scan-events.service';
import { MailJobsModule } from '../mail-jobs/mail-jobs.module';
import { ScanAdjustmentsController } from './scan-adjustments.controller';
import { ScanAdjustmentsService } from './scan-adjustments.service';

@Module({
  imports: [AuthModule, LicenseModule, MailJobsModule, PrismaModule],
  controllers: [ScanEventsController, ScanAdjustmentsController],
  providers: [ScanEventsService, ScanAdjustmentsService],
})
export class ScanEventsModule {}
