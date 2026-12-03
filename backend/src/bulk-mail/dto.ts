import {
  ArrayNotEmpty, ArrayUnique, IsArray, IsNotEmpty, IsOptional, IsString, IsUUID, Matches, MaxLength,
} from 'class-validator';

export class BulkMailPreviewDto {
  @IsArray()
  @ArrayNotEmpty()
  @ArrayUnique()
  @IsUUID('all', { each: true })
  person_ids!: string[];

  @IsString()
  @Matches(/\S/u)
  @Matches(/^[^\r\n\u2028\u2029]*$/u)
  @MaxLength(255)
  subject!: string;

  @IsString()
  @Matches(/\S/u)
  body!: string;
}

export class BulkMailConfirmDto {
  @IsString()
  @IsNotEmpty()
  preview_id!: string;
}

export class BulkMailRecordsDto {
  @IsOptional()
  @IsString()
  @MaxLength(256)
  cursor?: string;
}
