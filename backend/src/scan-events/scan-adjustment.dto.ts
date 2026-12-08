import { Transform, Type } from 'class-transformer';
import { IsDateString, IsIn, IsInt, IsNotEmpty, IsString, Matches, Max, MaxLength, Min, ValidateIf } from 'class-validator';

const LOCATION_CODE = /^[0-9A-HJKMNP-TV-Z]{8}$/;
const PERSON_CODE = /^[0-9A-HJKMNP-TV-Z]{12}$/;
const TIME_WITH_OFFSET = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

class AdjustmentInput {
  @Matches(LOCATION_CODE)
  location_id!: string;

  @Matches(PERSON_CODE)
  person_code!: string;

  @IsIn(['entry', 'exit'])
  action!: 'entry' | 'exit';

  @Transform(({ value }: { value: unknown }) => typeof value === 'string' ? value.trim() : value)
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  reason!: string;
}

export class ReplaceScanActionDto extends AdjustmentInput {
  @IsInt()
  @Min(0)
  @Max(2_147_483_646)
  expected_version!: number;
}

export class InsertMissingScanDto extends AdjustmentInput {
  @Matches(TIME_WITH_OFFSET)
  @IsDateString({ strict: true, strictSeparator: true })
  occurred_at!: string;
}

export class ListMissingScansDto {
  @Matches(LOCATION_CODE)
  location_id!: string;

  @ValidateIf((_, value) => value !== undefined)
  @Matches(TIME_WITH_OFFSET)
  @IsDateString({ strict: true, strictSeparator: true })
  occurred_from?: string;

  @ValidateIf((_, value) => value !== undefined)
  @Matches(TIME_WITH_OFFSET)
  @IsDateString({ strict: true, strictSeparator: true })
  occurred_before?: string;

  @ValidateIf((_, value) => value !== undefined)
  @IsString()
  @MaxLength(500)
  cursor?: string;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit = 25;
}
