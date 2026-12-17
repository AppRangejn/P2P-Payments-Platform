import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { ActivityController } from './activity.controller';
import { ActivityRepository } from './activity.repository';

@Module({
  imports: [AuthModule],
  controllers: [ActivityController],
  providers: [ActivityRepository],
  exports: [ActivityRepository],
})
export class ActivityModule {}
