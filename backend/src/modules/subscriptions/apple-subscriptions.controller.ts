import {
  Body,
  Controller,
  Get,
  HttpCode,
  Post,
  Request,
  UseGuards,
  ValidationPipe,
} from '@nestjs/common';
import { IsString, Length } from 'class-validator';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { AppleSubscriptionsService } from './apple-subscriptions.service';

class TransactionDto {
  @IsString()
  @Length(1, 64000)
  signedTransaction: string;
}

class NotificationDto {
  @IsString()
  @Length(1, 128000)
  signedPayload: string;
}

const validate = new ValidationPipe({
  whitelist: true,
  forbidNonWhitelisted: true,
  transform: true,
});

@Controller('subscriptions/apple')
export class AppleSubscriptionsController {
  constructor(private readonly service: AppleSubscriptionsService) {}

  @Get('catalog')
  @UseGuards(JwtAuthGuard)
  catalog(@Request() req: { user: { userId: string } }) {
    return this.service.catalog(req.user.userId);
  }

  @Post('verify')
  @HttpCode(200)
  @UseGuards(JwtAuthGuard)
  verify(
    @Request() req: { user: { userId: string } },
    @Body(validate) input: TransactionDto,
  ) {
    return this.service.verify(req.user.userId, input.signedTransaction);
  }

  // Apple authenticates the complete message with a signed v2 payload.
  @Post('notifications')
  @HttpCode(200)
  async notifications(@Body(validate) input: NotificationDto) {
    await this.service.notify(input.signedPayload);
    return { received: true };
  }
}
