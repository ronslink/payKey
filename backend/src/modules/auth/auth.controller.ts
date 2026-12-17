import {
  Controller,
  Headers,
  Req,
  UseGuards,
  Post,
  Body,
  UsePipes,
  ValidationPipe,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { JwtAuthGuard } from './jwt-auth.guard';
import { AdminGuard } from './guards/admin.guard';
import { AuthService } from './auth.service';
import { CreateUserDto } from '../users/dto/create-user.dto';
import { LoginDto } from './dto/login.dto';
import { SocialLoginDto } from './dto/social-login.dto';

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
  async login(
    @Body() loginDto: LoginDto,
    @Headers('cf-access-jwt-assertion') assertion?: string,
  ) {
    return this.authService.loginWithPassword(
      loginDto.email,
      loginDto.password,
      assertion,
    );
  }

  @Post('logout')
  @UseGuards(JwtAuthGuard, AdminGuard)
  async logout(
    @Req()
    req: {
      user: { userId: string; sessionId: string; accessOperator?: string };
    },
  ) {
    return this.authService.logoutAdmin(
      req.user.userId,
      req.user.sessionId,
      req.user.accessOperator,
    );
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
}
