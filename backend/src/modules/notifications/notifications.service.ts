import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { HttpService } from '@nestjs/axios';
import { lastValueFrom } from 'rxjs';
import * as admin from 'firebase-admin';
import * as path from 'path';
import * as fs from 'fs';

export enum NotificationType {
  SMS = 'SMS',
  EMAIL = 'EMAIL',
  PUSH = 'PUSH',
}

export enum NotificationStatus {
  PENDING = 'PENDING',
  SENT = 'SENT',
  DELIVERED = 'DELIVERED',
  FAILED = 'FAILED',
}

interface NotificationRequest {
  recipientPhone?: string;
  recipientEmail?: string;
  recipientToken?: string; // FCM device token for push
  subject?: string;
  message: string;
  html?: string;
  type: NotificationType;
  priority?: 'LOW' | 'MEDIUM' | 'HIGH';
  metadata?: Record<string, any>;
}

interface PushNotificationRequest {
  token: string;
  title: string;
  body: string;
  data?: Record<string, string>;
}

@Injectable()
export class NotificationsService implements OnModuleInit {
  private readonly logger = new Logger(NotificationsService.name);
  private firebaseInitialized = false;

  constructor(
    private readonly configService: ConfigService,
    private readonly httpService: HttpService,
  ) {}

  onModuleInit() {
    this.initializeFirebase();
  }

  private initializeFirebase(): void {
    try {
      const serviceAccountPath = this.configService.get<string>(
        'FIREBASE_SERVICE_ACCOUNT_PATH',
        './firebase-service-account.json',
      );

      const absolutePath = path.resolve(serviceAccountPath);

      if (fs.existsSync(absolutePath)) {
        const serviceAccount = JSON.parse(
          fs.readFileSync(absolutePath, 'utf8'),
        );

        if (!admin.apps.length) {
          admin.initializeApp({
            credential: admin.credential.cert(serviceAccount),
          });
          this.logger.log('Firebase Admin SDK initialized successfully');
        }
        this.firebaseInitialized = true;
      } else {
        this.logger.warn(
          `Firebase service account file not found at ${absolutePath}. Push delivery is unavailable in production.`,
        );
      }
    } catch (error) {
      this.logger.error('Failed to initialize Firebase Admin SDK:', error);
    }
  }

  async sendNotification(notificationRequest: NotificationRequest): Promise<{
    success: boolean;
    messageId?: string;
    error?: string;
  }> {
    try {
      switch (notificationRequest.type) {
        case NotificationType.SMS:
          return await this.sendSMS(notificationRequest);
        case NotificationType.EMAIL:
          return await this.sendEmail(notificationRequest);
        case NotificationType.PUSH:
          return await this.sendPushNotification(notificationRequest);
        default:
          throw new Error(
            `Unsupported notification type: ${notificationRequest.type}`,
          );
      }
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : 'Unknown error';
      this.logger.error(
        `Failed to send ${notificationRequest.type} notification:`,
        error,
      );
      return {
        success: false,
        error: errorMessage,
      };
    }
  }

  private async sendSMS(notificationRequest: NotificationRequest): Promise<{
    success: boolean;
    messageId?: string;
    error?: string;
  }> {
    if (!notificationRequest.recipientPhone) {
      throw new Error(
        'Recipient phone number is required for SMS notifications',
      );
    }

    const smsProvider =
      (this.configService.get('SMS_PROVIDER') as string) || 'MOCK';

    const provider = smsProvider.toUpperCase();
    switch (provider) {
      case 'MOCK':
        if (this.configService.get('NODE_ENV') === 'production') {
          return { success: false, error: 'SMS delivery is not configured' };
        }
        this.logger.log(
          `MOCK SMS sent to ${notificationRequest.recipientPhone}: ${notificationRequest.message}`,
        );
        return {
          success: true,
          messageId: `sms_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
        };

      case 'AFRICANSTALKING':
        return await this.sendSMSViaAfricanStalking(notificationRequest);

      default:
        throw new Error(`Unsupported SMS provider: ${smsProvider}`);
    }
  }

  private async sendSMSViaAfricanStalking(
    notificationRequest: NotificationRequest,
  ): Promise<{
    success: boolean;
    messageId?: string;
    error?: string;
  }> {
    const apiKey = this.configService.get('AFRICANSTALKING_API_KEY') as string;
    const username = this.configService.get(
      'AFRICANSTALKING_USERNAME',
    ) as string;

    if (!apiKey || !username) {
      throw new Error("Africa's Talking credentials not configured");
    }

    try {
      // Use sandbox endpoint if username is 'sandbox'
      const isSandbox = username.toLowerCase() === 'sandbox';
      const apiUrl = isSandbox
        ? 'https://api.sandbox.africastalking.com/version1/messaging'
        : 'https://api.africastalking.com/version1/messaging';

      const response = await lastValueFrom(
        this.httpService.post(
          apiUrl,
          new URLSearchParams({
            username,
            to: notificationRequest.recipientPhone!,
            message: notificationRequest.message,
          }).toString(),
          {
            headers: {
              apiKey: apiKey,
              'Content-Type': 'application/x-www-form-urlencoded',
              Accept: 'application/json',
            },
          },
        ),
      );

      const result = response.data as {
        SMSMessageData: {
          Message: string;
          Recipients: Array<{ messageId: string; status: string }>;
        };
      };

      if (result.SMSMessageData?.Recipients?.[0]?.status === 'Success') {
        return {
          success: true,
          messageId: result.SMSMessageData.Recipients[0].messageId,
        };
      } else {
        return {
          success: false,
          error: result.SMSMessageData?.Message || 'Failed to send SMS',
        };
      }
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : 'Failed to send SMS';
      return {
        success: false,
        error: errorMessage,
      };
    }
  }

  private async sendEmail(notificationRequest: NotificationRequest): Promise<{
    success: boolean;
    messageId?: string;
    error?: string;
  }> {
    if (!notificationRequest.recipientEmail || !notificationRequest.subject) {
      throw new Error(
        'Recipient email and subject are required for email notifications',
      );
    }

    const emailProvider =
      (this.configService.get('EMAIL_PROVIDER') as string) || 'MOCK';

    switch (emailProvider.toUpperCase()) {
      case 'SENDGRID':
        return await this.sendEmailViaSendGrid(notificationRequest);

      case 'MOCK':
      default:
        if (this.configService.get('NODE_ENV') === 'production') {
          return { success: false, error: 'Email delivery is not configured' };
        }
        this.logger.log(
          `MOCK EMAIL sent to ${notificationRequest.recipientEmail}`,
        );
        this.logger.log(`Subject: ${notificationRequest.subject}`);
        return {
          success: true,
          messageId: `email_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
        };
    }
  }

  private async sendEmailViaSendGrid(
    notificationRequest: NotificationRequest,
  ): Promise<{
    success: boolean;
    messageId?: string;
    error?: string;
  }> {
    const apiKey = this.configService.get('SENDGRID_API_KEY') as string;
    const fromEmail = this.configService.get(
      'SENDGRID_FROM_EMAIL',
      'noreply@paydome.co',
    );

    if (!apiKey) {
      throw new Error('SendGrid API key not configured');
    }

    try {
      const response = await lastValueFrom(
        this.httpService.post(
          'https://api.sendgrid.com/v3/mail/send',
          {
            personalizations: [
              {
                to: [{ email: notificationRequest.recipientEmail }],
              },
            ],
            from: { email: fromEmail },
            subject: notificationRequest.subject,
            content: [
              {
                type: 'text/plain',
                value: notificationRequest.message,
              },
              ...(notificationRequest.html
                ? [{ type: 'text/html', value: notificationRequest.html }]
                : []),
            ],
          },
          {
            headers: {
              Authorization: `Bearer ${apiKey}`,
              'Content-Type': 'application/json',
            },
            timeout: 10000,
          },
        ),
      );

      return {
        success: true,
        messageId: response.headers['x-message-id'] || `sendgrid_${Date.now()}`,
      };
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : 'Failed to send email';
      return {
        success: false,
        error: errorMessage,
      };
    }
  }

  private async sendPushNotification(
    notificationRequest: NotificationRequest,
  ): Promise<{
    success: boolean;
    messageId?: string;
    error?: string;
  }> {
    if (!notificationRequest.recipientToken) {
      this.logger.warn('No FCM token provided for push notification');
      return {
        success: false,
        error: 'No FCM token provided',
      };
    }

    if (!this.firebaseInitialized) {
      if (this.configService.get('NODE_ENV') === 'production') {
        return { success: false, error: 'Push delivery is not configured' };
      }
      this.logger.log(
        `MOCK PUSH notification sent: ${notificationRequest.message}`,
      );
      return {
        success: true,
        messageId: `push_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
      };
    }

    try {
      const message: admin.messaging.Message = {
        token: notificationRequest.recipientToken,
        notification: {
          title: notificationRequest.subject || 'PayDome',
          body: notificationRequest.message,
        },
        data: notificationRequest.metadata as
          | Record<string, string>
          | undefined,
        android: {
          priority: 'high',
          notification: {
            sound: 'default',
          },
        },
        apns: {
          payload: {
            aps: {
              sound: 'default',
            },
          },
        },
      };

      const response = await admin.messaging().send(message);
      this.logger.log(`Push notification sent successfully: ${response}`);

      return {
        success: true,
        messageId: response,
      };
    } catch (error) {
      const errorMessage =
        error instanceof Error
          ? error.message
          : 'Failed to send push notification';
      this.logger.error('Push notification failed:', error);
      return {
        success: false,
        error: errorMessage,
      };
    }
  }

  // Public method for sending push to a specific device token
  async sendPushToDevice(request: PushNotificationRequest): Promise<{
    success: boolean;
    messageId?: string;
    error?: string;
  }> {
    return this.sendNotification({
      recipientToken: request.token,
      subject: request.title,
      message: request.body,
      type: NotificationType.PUSH,
      metadata: request.data,
    });
  }

  // Helper methods for common notifications

  async sendWorkerSalaryNotification(
    workerPhone: string,
    workerName: string,
    netSalary: number,
    month: string,
  ): Promise<{ success: boolean; error?: string }> {
    const message = `Hi ${workerName}, your salary for ${month} has been processed. Net amount: KES ${netSalary.toFixed(2)}. Thank you!`;

    const result = await this.sendNotification({
      recipientPhone: workerPhone,
      message,
      type: NotificationType.SMS,
      priority: 'MEDIUM',
    });

    return { success: result.success, error: result.error };
  }

  async sendLeaveApprovalNotification(
    workerPhone: string,
    workerName: string,
    leaveType: string,
    startDate: Date,
    endDate: Date,
    approved: boolean,
    reason?: string,
  ): Promise<{ success: boolean; error?: string }> {
    const dateRange = `${startDate.toDateString()} to ${endDate.toDateString()}`;
    const status = approved ? 'APPROVED' : 'REJECTED';

    let message = `Hi ${workerName}, your ${leaveType} leave request from ${dateRange} has been ${status}.`;

    if (!approved && reason) {
      message += ` Reason: ${reason}`;
    }

    const result = await this.sendNotification({
      recipientPhone: workerPhone,
      message,
      type: NotificationType.SMS,
      priority: 'MEDIUM',
    });

    return { success: result.success, error: result.error };
  }

  async sendPayrollReminderNotification(
    employerEmail: string,
    employerName: string,
    pendingWorkers: number,
    dueDate: Date,
  ): Promise<{ success: boolean; error?: string }> {
    const subject = 'PayDome - Payroll Processing Reminder';
    const message = `Hi ${employerName}, you have ${pendingWorkers} workers pending payroll processing. Due date: ${dueDate.toDateString()}. Please process payments to avoid delays.`;

    const result = await this.sendNotification({
      recipientEmail: employerEmail,
      subject,
      message,
      type: NotificationType.EMAIL,
      priority: 'HIGH',
    });

    return { success: result.success, error: result.error };
  }

  async sendWelcomeNotification(
    recipientPhone: string,
    recipientName: string,
    tier: string,
  ): Promise<{ success: boolean; error?: string }> {
    const message = `Welcome to PayDome, ${recipientName}! You're now on the ${tier} plan. Start by adding your first worker.`;

    const result = await this.sendNotification({
      recipientPhone,
      message,
      type: NotificationType.SMS,
      priority: 'LOW',
    });

    return { success: result.success, error: result.error };
  }

  /**
   * Send push notification when payment status changes
   * Called from IntaSend webhook handler
   */
  async sendPaymentStatusNotification(
    fcmToken: string | undefined,
    workerName: string,
    amount: number,
    status: 'PENDING' | 'CLEARING' | 'SUCCESS' | 'FAILED',
    transactionType: 'PAYOUT' | 'TOPUP' | 'SUBSCRIPTION' = 'PAYOUT',
  ): Promise<{ success: boolean; error?: string }> {
    if (!fcmToken) {
      this.logger.warn('No FCM token for payment status notification');
      return { success: false, error: 'No FCM token' };
    }

    const statusMessages: Record<string, { title: string; body: string }> = {
      PENDING: {
        title: '💳 Payment Initiated',
        body:
          transactionType === 'PAYOUT'
            ? `Payment of KES ${amount.toFixed(0)} to ${workerName} is processing`
            : `Top-up of KES ${amount.toFixed(0)} is processing`,
      },
      CLEARING: {
        title: '⏳ Payment Clearing',
        body:
          transactionType === 'PAYOUT'
            ? `Payment to ${workerName} sent to M-Pesa, awaiting confirmation`
            : `Your top-up is being processed by M-Pesa`,
      },
      SUCCESS: {
        title: '✅ Payment Complete',
        body:
          transactionType === 'PAYOUT'
            ? `KES ${amount.toFixed(0)} successfully sent to ${workerName}`
            : `KES ${amount.toFixed(0)} added to your wallet`,
      },
      FAILED: {
        title: '❌ Payment Failed',
        body:
          transactionType === 'PAYOUT'
            ? `Payment to ${workerName} failed. Please check and retry.`
            : transactionType === 'SUBSCRIPTION'
              ? `Subscription renewal failed. Amount: KES ${amount.toFixed(0)}`
              : `Top-up failed. Please try again.`,
      },
      SUBSCRIPTION_SUCCESS: {
        title: '✅ Subscription Active',
        body: `Your subscription has been renewed for KES ${amount.toFixed(0)}`,
      },
    };

    let { title, body } = statusMessages[status] || statusMessages.PENDING;

    if (transactionType === 'SUBSCRIPTION' && status === 'SUCCESS') {
      title = statusMessages.SUBSCRIPTION_SUCCESS.title;
      body = statusMessages.SUBSCRIPTION_SUCCESS.body;
    }

    const result = await this.sendPushToDevice({
      token: fcmToken,
      title,
      body,
      data: {
        type: 'PAYMENT_STATUS',
        status,
        amount: amount.toString(),
        workerName,
        transactionType,
      },
    });

    return { success: result.success, error: result.error };
  }

  async sendSubscriptionPaymentDueNotification(
    fcmToken: string | undefined,
    amount: number,
    checkoutUrl: string,
    dueDate?: Date,
  ): Promise<{ success: boolean; error?: string }> {
    if (!fcmToken) {
      this.logger.warn(
        'No FCM token for subscription payment due notification',
      );
      return { success: false, error: 'No FCM token' };
    }

    const dueText = dueDate
      ? ` Due by ${new Date(dueDate).toDateString()}.`
      : '';

    const result = await this.sendPushToDevice({
      token: fcmToken,
      title: 'Subscription Payment Due',
      body: `Your PayDome subscription renewal is ready. Amount: KES ${amount.toFixed(0)}.${dueText}`,
      data: {
        type: 'SUBSCRIPTION_PAYMENT_DUE',
        amount: amount.toString(),
        checkoutUrl,
        dueDate: dueDate ? new Date(dueDate).toISOString() : '',
        transactionType: 'SUBSCRIPTION',
      },
    });

    return { success: result.success, error: result.error };
  }

  private escapeHtml(value: string): string {
    return value
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  // Password mail is enabled independently of campaigns and payroll reminders.
  private get passwordProvider(): string {
    return (
      this.configService
        .get<string>('PASSWORD_EMAIL_PROVIDER')
        ?.trim()
        .toUpperCase() || ''
    );
  }

  isPasswordEmailConfigured(): boolean {
    if (this.passwordProvider === 'RESEND') {
      return !!this.resendCredentials();
    }
    if (this.passwordProvider) return false;
    return (
      this.configService.get<string>('NODE_ENV') !== 'production' ||
      (this.configService.get<string>('EMAIL_PROVIDER') === 'SENDGRID' &&
        !!this.configService.get<string>('SENDGRID_API_KEY')?.trim() &&
        !!this.configService.get<string>('SENDGRID_FROM_EMAIL')?.trim())
    );
  }

  private resendCredentials() {
    const key = this.configService.get<string>('RESEND_API_KEY')?.trim();
    const from = this.configService.get<string>('RESEND_FROM_EMAIL')?.trim();
    if (
      !key?.startsWith('re_') ||
      !from ||
      !/^[^\s<>,@]+@paydome\.co$/i.test(from)
    )
      return null;
    return { key, from };
  }

  private async sendPasswordEmail(
    request: NotificationRequest,
  ): Promise<{ success: boolean; error?: string }> {
    if (!this.passwordProvider) return this.sendNotification(request);
    const credentials = this.resendCredentials();
    if (
      this.passwordProvider !== 'RESEND' ||
      !credentials ||
      !request.recipientEmail
    ) {
      return { success: false, error: 'Email delivery is not configured' };
    }
    try {
      const response = await lastValueFrom(
        this.httpService.post<{ id?: string }>(
          'https://api.resend.com/emails',
          {
            from: `PayDome <${credentials.from}>`,
            to: [request.recipientEmail],
            subject: request.subject,
            text: request.message,
            ...(request.html ? { html: request.html } : {}),
          },
          {
            headers: { Authorization: `Bearer ${credentials.key}` },
            timeout: 10000,
            maxRedirects: 0,
          },
        ),
      );
      if (
        response.status >= 200 &&
        response.status < 300 &&
        response.data?.id
      ) {
        return { success: true };
      }
    } catch {
      // Axios errors contain request headers and reset codes. Never log the exception.
    }
    this.logger.warn('Resend did not accept a password email');
    return { success: false, error: 'Password email delivery failed' };
  }

  async sendPasswordResetCodeEmail(
    recipientEmail: string,
    recipientName: string,
    code: string,
    expiresInMinutes: number,
  ): Promise<{ success: boolean; error?: string }> {
    const safeDisplayName = recipientName?.trim() || 'there';
    const htmlName = this.escapeHtml(safeDisplayName);
    const htmlCode = this.escapeHtml(code);

    const subject = 'Your PayDome password reset code';
    const message = [
      `Hi ${safeDisplayName},`,
      '',
      'We received a request to reset the password for your PayDome account.',
      '',
      `Your 6-digit reset code is: ${code}`,
      '',
      `This code expires in ${expiresInMinutes} minutes. Enter it on the PayDome password reset screen along with your new password.`,
      '',
      'If you did not request a password reset, you can safely ignore this email — your password will remain unchanged.',
      '',
      '— The PayDome Team',
    ].join('\n');

    const html = `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 520px; margin: 0 auto; padding: 24px; color: #1e293b;">
        <h2 style="margin: 0 0 16px; color: #0f172a;">Reset your PayDome password</h2>
        <p style="margin: 0 0 16px; line-height: 1.5;">Hi ${htmlName},</p>
        <p style="margin: 0 0 16px; line-height: 1.5;">
          We received a request to reset the password for your PayDome account. Enter this code on the PayDome password reset screen.
        </p>
        <div style="margin: 24px 0; padding: 16px; background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; text-align: center;">
          <span style="font-size: 32px; font-weight: 700; letter-spacing: 6px; font-family: monospace; color: #0f172a;">${htmlCode}</span>
        </div>
        <p style="margin: 0 0 12px; line-height: 1.5; color: #475569; font-size: 14px;">
          This code expires in <strong>${expiresInMinutes} minutes</strong>.
        </p>
        <p style="margin: 0 0 24px; line-height: 1.5; color: #64748b; font-size: 13px;">
          If you didn't request a password reset, you can safely ignore this email — your password will not change.
        </p>
        <p style="margin: 0; color: #64748b; font-size: 13px;">— The PayDome Team</p>
      </div>
    `.trim();

    const result = await this.sendPasswordEmail({
      recipientEmail,
      subject,
      message,
      html,
      type: NotificationType.EMAIL,
      priority: 'HIGH',
    });

    return { success: result.success, error: result.error };
  }

  async sendPasswordChangedEmail(
    recipientEmail: string,
    recipientName: string,
  ): Promise<{ success: boolean; error?: string }> {
    const safeDisplayName = recipientName?.trim() || 'there';
    const subject = 'Your PayDome password was changed';
    const message = [
      `Hi ${safeDisplayName},`,
      '',
      'This is a confirmation that the password for your PayDome account was just updated.',
      '',
      'If you did not make this change, please contact PayDome support immediately.',
      '',
      '— The PayDome Team',
    ].join('\n');

    const result = await this.sendPasswordEmail({
      recipientEmail,
      subject,
      message,
      type: NotificationType.EMAIL,
      priority: 'HIGH',
    });

    return { success: result.success, error: result.error };
  }
}
