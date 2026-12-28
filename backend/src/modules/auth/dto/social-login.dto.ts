import {
  IsEnum,
  IsNotEmpty,
  IsOptional,
  IsString,
  ValidateIf,
} from 'class-validator';

export enum SocialProvider {
  GOOGLE = 'GOOGLE',
  APPLE = 'APPLE',
}

export class SocialLoginDto {
  @IsEnum(SocialProvider)
  provider: SocialProvider;

  @IsNotEmpty()
  @IsString()
  token: string; // ID Token from Google/Apple

  // Apple may omit the credential email on repeat sign-in. The iOS app sends
  // an empty string. AuthService derives identity from the verified token.
  @ValidateIf(
    ({ provider, email }: SocialLoginDto) =>
      provider !== SocialProvider.APPLE ||
      (email !== undefined && email !== ''),
  )
  @IsNotEmpty()
  @IsString()
  email?: string;

  @IsOptional()
  @IsString()
  firstName?: string;

  @IsOptional()
  @IsString()
  lastName?: string;

  @IsOptional()
  @IsString()
  photoUrl?: string;
}
