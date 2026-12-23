import { Global, Module } from '@nestjs/common';
import { DatabaseService } from './database.service.js';
import { RunningRequests } from './running-requests.js';

@Global()
@Module({
  providers: [DatabaseService, RunningRequests],
  exports: [DatabaseService, RunningRequests],
})
export class DatabaseModule {}
