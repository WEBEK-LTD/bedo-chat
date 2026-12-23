import { Body, Controller, Delete, Get, Headers, HttpCode, Inject, Post, Req, UseGuards } from '@nestjs/common';
import {
  adminServerCopiesSchema,
  adminServerCopyCodeSchema,
  COPY_SERVER_HEADER,
  copyServerConnectBodySchema,
  copyServerConnectResponseSchema,
  copyServerFilesBodySchema,
  copyServerFilesResponseSchema,
  copyServerNextResponseSchema,
  copyServerReportBodySchema,
  okResponseSchema,
} from '@bedo/contracts';
import type { FastifyRequest } from 'fastify';
import type { z } from 'zod';
import { requestInfo } from '../common/request-info.js';
import { ResponseSchema } from '../common/response-schema.js';
import { ZodValidationPipe } from '../common/zod-validation.pipe.js';
import { AdminAuthGuard, AdminRoles, CurrentAdmin } from './admin-auth.guard.js';
import type { AdminContext } from './admin-auth.service.js';
import { ServerCopiesService } from './server-copies.service.js';

/** D-72: the page "Server copies" of the Admin Dashboard (Super Admin only). */
@Controller('v1/admin/server-copies')
@UseGuards(AdminAuthGuard)
@AdminRoles('super_admin')
export class AdminServerCopiesController {
  constructor(@Inject(ServerCopiesService) private readonly copies: ServerCopiesService) {}

  @Get()
  @ResponseSchema(adminServerCopiesSchema)
  overview() {
    return this.copies.overview();
  }

  @Post()
  @HttpCode(200)
  @ResponseSchema(adminServerCopiesSchema)
  async copyNow(@CurrentAdmin() admin: AdminContext, @Req() request: FastifyRequest) {
    await this.copies.request(admin, requestInfo(request));
    return this.copies.overview();
  }

  @Post('connect')
  @HttpCode(200)
  @ResponseSchema(adminServerCopyCodeSchema)
  createCode(@CurrentAdmin() admin: AdminContext, @Req() request: FastifyRequest) {
    return this.copies.createCode(admin, requestInfo(request));
  }

  @Delete('connect')
  @ResponseSchema(adminServerCopiesSchema)
  async disconnect(@CurrentAdmin() admin: AdminContext, @Req() request: FastifyRequest) {
    await this.copies.disconnect(admin, requestInfo(request));
    return this.copies.overview();
  }
}

/**
 * D-72: what the owner's server calls (deploy/server/bedo-copy). Without the token of the connected server, or for
 * `connect` a code that is open right now, the answer is 404, as if the routes did not exist.
 */
@Controller('v1/internal/copies')
export class CopyServerController {
  constructor(@Inject(ServerCopiesService) private readonly copies: ServerCopiesService) {}

  @Post('connect')
  @HttpCode(200)
  @ResponseSchema(copyServerConnectResponseSchema)
  connect(@Body(new ZodValidationPipe(copyServerConnectBodySchema)) body: z.infer<typeof copyServerConnectBodySchema>, @Req() request: FastifyRequest) {
    return this.copies.connect(body.code, body.server, requestInfo(request));
  }

  @Post('next')
  @HttpCode(200)
  @ResponseSchema(copyServerNextResponseSchema)
  next(@Headers(COPY_SERVER_HEADER) token: string | undefined) {
    return this.copies.next(token);
  }

  @Post('report')
  @HttpCode(200)
  @ResponseSchema(okResponseSchema)
  async report(@Headers(COPY_SERVER_HEADER) token: string | undefined, @Body(new ZodValidationPipe(copyServerReportBodySchema)) body: z.infer<typeof copyServerReportBodySchema>) {
    await this.copies.report(token, body);
    return { ok: true as const };
  }

  @Post('files')
  @HttpCode(200)
  @ResponseSchema(copyServerFilesResponseSchema)
  files(@Headers(COPY_SERVER_HEADER) token: string | undefined, @Body(new ZodValidationPipe(copyServerFilesBodySchema)) body: z.infer<typeof copyServerFilesBodySchema>) {
    return this.copies.files(token, body.files);
  }
}
