import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { Controller, Get, Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import cookieParser from 'cookie-parser';
import type { NextFunction, Response } from 'express';
import helmet from 'helmet';
import { AccessGuard } from './common/access.guard.js';
import { config } from './common/config.js';
import { type AppRequest, ErrorFilter, Public } from './common/http.js';
import { JobQueue } from './ai/queue.js';
import { Db } from './database/db.js';
import { ReferenceController, UsersController } from './modules/admin.controller.js';
import { AiController, DataSourcesController } from './modules/ai.controller.js';
import { AuthController, PlatformController } from './modules/auth.controller.js';
import { CompaniesController, ContactsController } from './modules/companies.controller.js';
import { ApprovalsController, EmailSettingsController, FollowUpsController, MessagesController, UnsubscribeController } from './modules/messages.controller.js';
import { LeadFormsController, LeadRulesController, LeadsController, PublicFormController } from './modules/leads.controller.js';
import { LeadSearchController } from './modules/lead-search.controller.js';
import { LeadSequencesController } from './modules/sequences.controller.js';
import { MonitoringController, NotificationsController, TendersController } from './modules/tenders.controller.js';
import { AdvancedReportsController } from './modules/reports.controller.js';
import { ActivitiesController, OpportunitiesController, ProspectsController, ReportsController, TasksController } from './modules/crm.controller.js';

@Controller('health')
class HealthController {
  constructor(private readonly db: Db) {}
  @Get() @Public()
  async health() { await this.db.global((tx) => tx.one('SELECT 1')); return { status: 'ok' }; }
}

@Module({
  imports: [ThrottlerModule.forRoot([{ ttl: 60_000, limit: 600 }])],
  controllers: [HealthController, AuthController, PlatformController, UsersController, ReferenceController, CompaniesController, ContactsController,
    ProspectsController, ActivitiesController, OpportunitiesController, TasksController, ReportsController, AdvancedReportsController, DataSourcesController, AiController,
    MessagesController, ApprovalsController, EmailSettingsController, FollowUpsController, UnsubscribeController, TendersController, MonitoringController, NotificationsController,
    LeadSearchController, LeadSequencesController, LeadsController, LeadFormsController, LeadRulesController, PublicFormController],
  providers: [Db, JobQueue, { provide: APP_GUARD, useClass: ThrottlerGuard }, { provide: APP_GUARD, useClass: AccessGuard }, { provide: APP_FILTER, useClass: ErrorFilter }],
})
class AppModule {}

export async function createApp(): Promise<NestExpressApplication> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { logger: ['error', 'warn'] });
  app.set('trust proxy', config().trustProxy);
  app.use((req: AppRequest, res: Response, next: NextFunction) => {
    const start = process.hrtime.bigint();
    req.requestId = randomUUID();
    res.setHeader('X-Request-Id', req.requestId);
    res.on('finish', () => {
      if (process.env.NODE_ENV === 'test') return;
      console.log(JSON.stringify({ level: 'info', requestId: req.requestId, tenantId: req.auth?.tenantId, userId: req.auth?.userId, method: req.method,
        path: req.originalUrl.split('?')[0], status: res.statusCode, ms: Number(process.hrtime.bigint() - start) / 1e6 }));
    });
    next();
  });
  app.useBodyParser('json', { limit: '1mb' }); // import de leads par lots
  app.use(helmet());
  app.use(cookieParser());
  app.setGlobalPrefix('api/v1');
  app.enableShutdownHooks();
  const doc = SwaggerModule.createDocument(app, new DocumentBuilder().setTitle('ONE AI Sales Intelligence').setVersion('1.0').addBearerAuth().build());
  SwaggerModule.setup('api/docs', app, doc, { jsonDocumentUrl: 'api/openapi.json' });
  return app;
}
