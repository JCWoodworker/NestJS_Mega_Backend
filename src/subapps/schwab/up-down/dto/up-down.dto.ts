import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsInt,
  IsNumber,
  IsPositive,
  IsString,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

const UNDERLYING_PATTERN = /^[A-Za-z][A-Za-z0-9.-]{0,9}$/;

/** Most one UP & DOWN tap may spend, both sides together. */
export const UP_DOWN_MAX_AMOUNT = 50_000;
/** Below this a side cannot cover one cent of premium plus commission. */
export const UP_DOWN_MIN_AMOUNT = 4;

export class UpDownPlanQueryDto {
  @IsString()
  @MaxLength(10)
  @Matches(UNDERLYING_PATTERN, {
    message: 'symbol must be a US ticker (e.g. SPY, QQQ)',
  })
  symbol: string;

  /** Dollars to spend on both sides together. */
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(UP_DOWN_MIN_AMOUNT)
  @Max(UP_DOWN_MAX_AMOUNT)
  amount: number;
}

export class UpDownLegDto {
  /** 21-character OSI symbol from the plan. */
  @IsString()
  @Length(21, 21)
  symbol: string;

  @IsInt()
  @Min(1)
  @Max(500)
  quantity: number;

  /** Limit price: the ask shown in the plan. */
  @IsNumber({ maxDecimalPlaces: 2 })
  @IsPositive()
  price: number;
}

export class UpDownOrderDto {
  @IsString()
  accountHash: string;

  @IsString()
  @MaxLength(10)
  @Matches(UNDERLYING_PATTERN, {
    message: 'symbol must be a US ticker (e.g. SPY, QQQ)',
  })
  symbol: string;

  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(UP_DOWN_MIN_AMOUNT)
  @Max(UP_DOWN_MAX_AMOUNT)
  amount: number;

  /** One call and one put, each inside half of `amount`. */
  @IsArray()
  @ArrayMinSize(2)
  @ArrayMaxSize(2)
  @ValidateNested({ each: true })
  @Type(() => UpDownLegDto)
  legs: UpDownLegDto[];
}
