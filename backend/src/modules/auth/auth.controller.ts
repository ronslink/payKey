import {
  Controller,
  Req,
  UseGuards,
  Post,
  Get,
  Header,
  Body,
  UsePipes,
  ValidationPipe,
  HttpException,
  HttpStatus,
  HttpCode,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { JwtAuthGuard } from './jwt-auth.guard';
import { AdminGuard } from './guards/admin.guard';
import { AuthService } from './auth.service';
import { CreateUserDto } from '../users/dto/create-user.dto';
import { LoginDto } from './dto/login.dto';
import { SocialLoginDto } from './dto/social-login.dto';

import { ForgotPasswordDto } from './dto/forgot-password.dto';
import { ResetPasswordDto } from './dto/reset-password.dto';
import { ChangePasswordDto } from './dto/change-password.dto';
@Controller('auth')
export class AuthController {
  constructor(private authService: AuthService) {}

  @Post('register')
  @UsePipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true }))
  async register(@Body() createUserDto: CreateUserDto) {
    try {
      return await this.authService.register(createUserDto);
    } catch (error) {
      // Check for duplicate email error (PostgreSQL code 23505)
      const errorMessage = error instanceof Error ? error.message : '';
      if (
        errorMessage.includes('duplicate') ||
        errorMessage.includes('unique') ||
        errorMessage.includes('already exists')
      ) {
        throw new HttpException('Email already exists', HttpStatus.CONFLICT);
      }

      console.error('Registration error:', error);

      if (error instanceof HttpException) {
        throw error;
      }

      throw new HttpException(
        'Registration failed',
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }

  @Post('login')
  @Throttle({
    short: { limit: 6, ttl: 1000 },
    medium: { limit: 12, ttl: 60000 },
  })
  @UsePipes(new ValidationPipe({ whitelist: true }))
  async login(@Body() loginDto: LoginDto) {
    return this.authService.loginWithPassword(
      loginDto.email,
      loginDto.password,
    );
  }

  @Post('logout')
  @UseGuards(JwtAuthGuard, AdminGuard)
  async logout(@Req() req: { user: { userId: string; sessionId: string } }) {
    return this.authService.logoutAdmin(req.user.userId, req.user.sessionId);
  }

  @Post('social')
  @UsePipes(new ValidationPipe())
  async socialLogin(@Body() socialLoginDto: SocialLoginDto) {
    try {
      return await this.authService.loginWithSocial(socialLoginDto);
    } catch (error) {
      console.error('Social login error:', error);
      if (error instanceof HttpException) {
        throw error;
      }
      throw new HttpException(
        'Social login failed',
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }

  @Get('password-reset/status')
  @Header('Cache-Control', 'no-store')
  passwordResetStatus() {
    return { enabled: this.authService.passwordResetAvailable() };
  }

  @Post('forgot-password')
  @HttpCode(HttpStatus.OK)
  @Throttle({
    short: { ttl: 60000, limit: 3 },
    medium: { ttl: 900000, limit: 5 },
  })
  @UsePipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true }))
  forgotPassword(@Body() dto: ForgotPasswordDto) {
    return this.authService.startPasswordReset(dto.email);
  }

  @Post('reset-password')
  @HttpCode(HttpStatus.OK)
  @Throttle({
    short: { ttl: 60000, limit: 5 },
    medium: { ttl: 900000, limit: 15 },
  })
  @UsePipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true }))
  async resetPassword(@Body() dto: ResetPasswordDto) {
    return this.authService.resetPassword(dto);
  }

  @Post('change-password')
  @HttpCode(HttpStatus.OK)
  @UseGuards(JwtAuthGuard)
  @Throttle({
    short: { ttl: 60000, limit: 5 },
    medium: { ttl: 900000, limit: 15 },
  })
  @UsePipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true }))
  async changePassword(
    @Req() req: { user: { userId: string } },
    @Body() dto: ChangePasswordDto,
  ) {
    return this.authService.changePassword(req.user.userId, dto);
  }
}
