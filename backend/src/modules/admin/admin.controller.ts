import {
  Controller,
  Get,
  Post,
  Patch,
  Body,
  Req,
  Query,
  Param,
  UseGuards,
  Logger,
} from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { AdminGuard } from '../auth/guards/admin.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { UserRole } from '../users/entities/user.entity';
import { AdminService } from './admin.service';

@Controller('api/admin')
@UseGuards(JwtAuthGuard, AdminGuard, RolesGuard)
export class AdminController {
  private readonly logger = new Logger(AdminController.name);

  constructor(private readonly adminService: AdminService) {}

  // ─── Analytics ──────────────────────────────────────────────────────────────

  @Get('analytics/dashboard')
  async getDashboard(
    @Query('currency') currency: string = 'USD',
    @Query('includeTestAccounts') includeTestAccounts?: string,
  ) {
    return this.adminService.getDashboardMetrics(
      currency,
      includeTestAccounts === 'true',
    );
  }

  @Get('analytics/infra')
  async getInfraHealth() {
    return this.adminService.getInfraHealth();
  }

  // ─── Users ──────────────────────────────────────────────────────────────────

  @Get('users')
  async getUsers(
    @Query('search') search?: string,
    @Query('page') page = '1',
    @Query('limit') limit = '20',
    @Query('isTestAccount') isTestAccount?: string,
  ) {
    return this.adminService.getUsers(
      search,
      parseInt(page),
      parseInt(limit),
      isTestAccount !== undefined ? isTestAccount === 'true' : undefined,
    );
  }

  @Get('users/:id')
  async getUserDetail(@Param('id') id: string) {
    return this.adminService.getUserDetail(id);
  }

  @Patch('users/:id/test-account')
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN)
  async setUserTestAccount(
    @Param('id') id: string,
    @Body() body: { isTestAccount: boolean },
    @Req() req: { user: { userId: string }; ip?: string },
  ) {
    return this.adminService.updateUserTestAccount(
      id,
      Boolean(body.isTestAccount),
      req.user.userId,
      req.ip,
    );
  }

  // ─── Workers ────────────────────────────────────────────────────────────────

  @Get('workers')
  async getWorkers(
    @Query('search') search?: string,
    @Query('page') page = '1',
    @Query('limit') limit = '10', // Changing default limit for groups to 10
    @Query('isActive') isActive?: string,
    @Query('paymentMethod') paymentMethod?: string,
    @Query('portalStatus') portalStatus?: string,
  ) {
    return this.adminService.getWorkers({
      search,
      page: parseInt(page),
      limit: parseInt(limit),
      isActive: isActive !== undefined ? isActive === 'true' : undefined,
      paymentMethod,
      portalStatus,
    });
  }

  // ─── Transactions ───────────────────────────────────────────────────────────

  @Get('transactions')
  async getTransactions(
    @Query('search') search?: string,
    @Query('status') status?: string,
    @Query('type') type?: string,
    @Query('page') page = '1',
    @Query('limit') limit = '20',
  ) {
    return this.adminService.getTransactions({
      search,
      status,
      type,
      page: parseInt(page),
      limit: parseInt(limit),
    });
  }

  // ─── Payroll ────────────────────────────────────────────────────────────────

  @Get('payroll/dashboard')
  async getPayrollDashboard() {
    return this.adminService.getPayrollDashboard();
  }

  @Get('payroll/pay-periods')
  async getPayPeriods(
    @Query('search') search?: string,
    @Query('page') page = '1',
    @Query('limit') limit = '20',
  ) {
    return this.adminService.getPayPeriods(
      search,
      parseInt(page),
      parseInt(limit),
    );
  }

  @Get('payroll/records/:payPeriodId')
  async getPayrollRecords(@Param('payPeriodId') payPeriodId: string) {
    return this.adminService.getPayrollRecords(payPeriodId);
  }

  // ─── Container Logs ─────────────────────────────────────────────────

  @Get('containers/logs')
  async getContainerLogs(
    @Query('container') container?: string,
    @Query('lines') lines = '100',
  ) {
    return this.adminService.getContainerLogs(container, parseInt(lines));
  }

  @Get('containers')
  async getContainers() {
    return this.adminService.getContainers();
  }

  @Post('containers/:name/restart')
  @Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
  async restartContainer(@Param('name') name: string) {
    return this.adminService.restartContainer(name);
  }

  @Post('containers/:name/stop')
  @Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
  async stopContainer(@Param('name') name: string) {
    return this.adminService.stopContainer(name);
  }
}
