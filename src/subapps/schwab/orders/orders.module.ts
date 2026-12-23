import { Module, forwardRef } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';

import { BotState } from '@schwab/bot/entities/bot-state.entity';
import schwabConfig from '@schwab/config/schwab.config';
import { SchwabHttpModule } from '@schwab/http/schwab-http.module';
import { MarketDataModule } from '@schwab/market-data/market-data.module';
import { PnlModule } from '@schwab/pnl/pnl.module';
import { UpDownService } from '@schwab/up-down/up-down.service';

import { OrdersController } from './orders.controller';
import { OrdersService } from './orders.service';

@Module({
  imports: [
    ConfigModule.forFeature(schwabConfig),
    SchwabHttpModule,
    MarketDataModule,
    // UP & DOWN reads the bot's mode so it never trades beside the bot.
    TypeOrmModule.forFeature([BotState]),
    forwardRef(() => PnlModule),
  ],
  controllers: [OrdersController],
  providers: [OrdersService, UpDownService],
  exports: [OrdersService],
})
export class OrdersModule {}
