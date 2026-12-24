import { Global, Module } from '@nestjs/common';
import { RealtimeBroadcaster, SupabaseBroadcaster } from '../messaging/realtime-broadcaster.js';
import { OtpDeliveryService } from './otp-delivery.service.js';
import { PushSender, PushService, WebPushSender } from './push.service.js';
import { WaabekClient, WaabekSender } from './waabek.client.js';
import { WaabekKeyProvider } from './waabek-key.provider.js';

/** WhatsApp (Waabek), Web Push and realtime signals, inside the API (D-36). */
@Global()
@Module({
  providers: [
    { provide: WaabekSender, useClass: WaabekClient },
    WaabekKeyProvider,
    OtpDeliveryService,
    { provide: PushSender, useClass: WebPushSender },
    PushService,
    { provide: RealtimeBroadcaster, useClass: SupabaseBroadcaster },
  ],
  exports: [OtpDeliveryService, PushService, WaabekKeyProvider, WaabekSender, PushSender, RealtimeBroadcaster],
})
export class DeliveryModule {}
