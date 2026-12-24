import { type DynamicModule, Module, type Provider, type Type } from '@nestjs/common';
import { APP_FILTER, APP_INTERCEPTOR } from '@nestjs/core';
import type { ApiEnv } from '@bedo/config';
import { AllExceptionsFilter } from './common/all-exceptions.filter.js';
import { ResponseSchemaInterceptor } from './common/response-schema.js';
import { API_ENV } from './config/tokens.js';
import { DatabaseModule } from './database/database.module.js';
import { HealthModule } from './health/health.module.js';
import { StateModule } from './state/state.module.js';
import { RuntimeModule } from './runtime/runtime.module.js';
import { DeliveryModule } from './delivery/delivery.module.js';
import { PushSender } from './delivery/push.service.js';
import { WaabekSender } from './delivery/waabek.client.js';
import { WaabekKeyProvider } from './delivery/waabek-key.provider.js';
import { AuditModule } from './audit/audit.module.js';
import { AuthModule } from './auth/auth.module.js';
import { AdminModule } from './admin/admin.module.js';
import { MediaStorage } from './storage/media-storage.js';
import { ProfilePhotoStorage } from './storage/profile-photo-storage.js';
import { StorageModule } from './storage/storage.module.js';
import { MessagingModule } from './messaging/messaging.module.js';
import { RealtimeBroadcaster } from './messaging/realtime-broadcaster.js';

/** Everything outside of the site that the API talks to. The trial on the owner's server brings its own (D-73). */
export interface OutsideServices {
  waabek: WaabekSender;
  waabekKey: Pick<WaabekKeyProvider, 'currentKey' | 'cachedVersion'>;
  push: PushSender;
  realtime: RealtimeBroadcaster;
  photos: ProfilePhotoStorage;
  media: MediaStorage;
}

@Module({})
export class AppModule {
  static forRoot(env: ApiEnv, outside?: OutsideServices): DynamicModule {
    /** A provider given here takes the place of the module's own one for the same service. */
    const having = (module: Type, providers: Provider[]): Type | DynamicModule => (outside ? { module, providers } : module);
    return {
      module: AppModule,
      global: true,
      imports: [
        DatabaseModule,
        RuntimeModule,
        StateModule,
        AuditModule,
        having(DeliveryModule, [
          { provide: WaabekSender, useValue: outside?.waabek },
          { provide: WaabekKeyProvider, useValue: outside?.waabekKey },
          { provide: PushSender, useValue: outside?.push },
          { provide: RealtimeBroadcaster, useValue: outside?.realtime },
        ]),
        having(StorageModule, [
          { provide: ProfilePhotoStorage, useValue: outside?.photos },
          { provide: MediaStorage, useValue: outside?.media },
        ]),
        HealthModule,
        AuthModule,
        AdminModule,
        MessagingModule,
      ],
      providers: [
        { provide: API_ENV, useValue: env },
        { provide: APP_FILTER, useClass: AllExceptionsFilter },
        { provide: APP_INTERCEPTOR, useClass: ResponseSchemaInterceptor },
      ],
      exports: [API_ENV],
    };
  }
}
