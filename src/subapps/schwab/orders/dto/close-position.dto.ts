import {
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsPositive,
  IsString,
  Min,
  ValidateIf,
} from 'class-validator';

import { OrderType } from '../enums/order-instruction.enum';

/** `POST /orders/close`: free the contracts from a resting stop and sell. */
export class ClosePositionDto {
  @IsString()
  accountHash: string;

  /** 21-character OSI option symbol. */
  @IsString()
  symbol: string;

  @IsInt()
  @Min(1)
  quantity: number;

  /** The working stop on this contract, when the desk knows it. */
  @IsOptional()
  @IsString()
  stopOrderId?: string;

  /** Defaults to MARKET. A stop cannot be placed through this endpoint. */
  @IsOptional()
  @IsIn([OrderType.MARKET, OrderType.LIMIT])
  orderType?: OrderType.MARKET | OrderType.LIMIT;

  @ValidateIf((dto: ClosePositionDto) => dto.orderType === OrderType.LIMIT)
  @IsNumber()
  @IsPositive()
  price?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  slippageTolerance?: number;
}
