import { NestFactory } from '@nestjs/core';
import { AppModule } from '../dist/app.module.js';
import { configureHttp } from '../dist/main.js';

const app = await NestFactory.create(AppModule, { logger: false });
configureHttp(app);
await app.listen(Number(process.env.APP_PORT), '127.0.0.1');
