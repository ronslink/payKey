import {
  Injectable,
  Logger,
  Inject,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import type { Cache } from 'cache-manager';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource } from 'typeorm';
import Redis from 'ioredis';
import * as os from 'os';
import { exec } from 'child_process';
import { promisify } from 'util';
import { ConfigService } from '@nestjs/config';
import Dockerode from 'dockerode';

import { User } from '../users/entities/user.entity';
import { Worker } from '../workers/entities/worker.entity';
import {
  Transaction,
  TransactionStatus,
  TransactionType,
} from '../payments/entities/transaction.entity';
import { Subscription } from '../subscriptions/entities/subscription.entity';
import { PayPeriod } from '../payroll/entities/pay-period.entity';
import { PayrollRecord } from '../payroll/entities/payroll-record.entity';
import { SupportTicket } from '../support/entities/support-ticket.entity';
import { AdminAuditLog } from './entities/audit-log.entity';
import { ExchangeRateService } from '../payments/exchange-rate.service';

const execAsync = promisify(exec);

/**
 * Docker access for the admin container and log views.
 *
 * Production never mounts the Docker socket into the backend. A dedicated
 * docker-socket-proxy sidecar exposes the container endpoints read-only on the
 * internal network and the backend talks to that over TCP. The raw socket is
 * still supported for local development, where no proxy is configured.
 */
function createDockerClient(): Dockerode {
  const proxyUrl = process.env.DOCKER_PROXY_URL;
  if (proxyUrl) {
    try {
      const url = new URL(proxyUrl);
      return new Dockerode({
        host: url.hostname,
        port: Number(url.port || 2375),
        protocol: url.protocol === 'https:' ? 'https' : 'http',
      });
    } catch {
      // Unusable URL: fall through to the socket path below.
    }
  }

  return new Dockerode({
    socketPath: process.env.DOCKER_SOCKET_PATH || '/var/run/docker.sock',
  });
}

const docker = createDockerClient();

/**
 * Container logs come back as a multiplexed stream: each frame is prefixed with
 * an 8 byte header (stream type, three padding bytes, big-endian payload
 * length). Containers created with a TTY send plain text instead, so the header
 * is stripped only while the buffer actually starts with one.
 */
function decodeDockerLogs(buffer: Buffer): string {
  const frames: string[] = [];
  let offset = 0;

  while (offset + 8 <= buffer.length) {
    const isFrameHeader =
      buffer[offset] <= 2 &&
      buffer[offset + 1] === 0 &&
      buffer[offset + 2] === 0 &&
      buffer[offset + 3] === 0;
    if (!isFrameHeader) break;

    const size = buffer.readUInt32BE(offset + 4);
    const start = offset + 8;
    const end = start + size;
    if (end > buffer.length) break;

    frames.push(buffer.subarray(start, end).toString('utf8'));
    offset = end;
  }

  return frames.length > 0 ? frames.join('') : buffer.toString('utf8');
}

@Injectable()
export class AdminService {
  private readonly logger = new Logger(AdminService.name);

  constructor(
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
    @InjectRepository(Worker)
    private readonly workerRepo: Repository<Worker>,
    @InjectRepository(Transaction)
    private readonly transactionRepo: Repository<Transaction>,
    @InjectRepository(Subscription)
    private readonly subscriptionRepo: Repository<Subscription>,
    @InjectRepository(PayPeriod)
    private readonly payPeriodRepo: Repository<PayPeriod>,
    @InjectRepository(PayrollRecord)
    private readonly payrollRecordRepo: Repository<PayrollRecord>,
    @InjectRepository(SupportTicket)
    private readonly supportTicketRepo: Repository<SupportTicket>,
    @InjectRepository(AdminAuditLog)
    private readonly auditLogRepo: Repository<AdminAuditLog>,
    private readonly dataSource: DataSource,
    private readonly configService: ConfigService,
    private readonly exchangeRateService: ExchangeRateService,
    @Inject(CACHE_MANAGER) private cacheManager: Cache,
  ) {}

  // ─── Analytics Dashboard ───────────────────────────────────────────────────

  async getDashboardMetrics(
    displayCurrency: string = 'USD',
    includeTestAccounts: boolean = false,
  ) {
    const cacheKey = `admin_dashboard_metrics_${displayCurrency}_${includeTestAccounts ? 'all' : 'live'}`;
    const cached = await this.cacheManager.get(cacheKey);
    if (cached) {
      return { ...cached, displayCurrency };
    }

    const excludeTestUserClause = includeTestAccounts
      ? ''
      : 'AND u."isTestAccount" = false';
    const liveEmployerFilter = includeTestAccounts
      ? ''
      : `AND u."isTestAccount" = false AND u.role IN ('EMPLOYER', 'USER')`;

    const rates: Record<string, number> = {};
    const getRate = async (from: string, to: string) => {
      if (!from || from === to) return 1;
      const key = `${from}_${to}`;
      if (rates[key] !== undefined) return rates[key];
      try {
        const rate = await this.exchangeRateService.getLatestRate(from, to);
        rates[key] = rate;
        return rate;
      } catch (e) {
        this.logger.warn(
          `Could not get exchange rate for ${from} -> ${to}, using 1:1`,
        );
        rates[key] = 1;
        return 1;
      }
    };

    // Get exchange rate for conversions
    let exchangeRate = 1;
    let rateSource = 'USD';
    try {
      if (displayCurrency === 'KES') {
        // Convert USD to KES
        exchangeRate = await this.exchangeRateService.getLatestRate(
          'USD',
          'KES',
        );
        rateSource = 'USD';
      } else if (displayCurrency === 'EUR') {
        // Convert KES to EUR for display (KES is stored in DB)
        exchangeRate = await this.exchangeRateService.getLatestRate(
          'KES',
          'EUR',
        );
        rateSource = 'KES';
      }
    } catch (e) {
      this.logger.warn(
        `Could not get exchange rate for ${displayCurrency}, using 1:1`,
      );
    }

    const [
      totalUsers,
      testAccountCount,
      activeUsers30d,
      newUsers7d,
      totalWorkers,
      activeWorkers,
      totalRevenueData,
      monthlyRevenueData,
      subscriptionBreakdown,
      payrollsProcessed,
      totalPayrollVolume,
      openSupportTickets,
      totalPortalLinks,
      pendingPortalInvites,
    ] = await Promise.all([
      // Total registered employers
      this.dataSource
        .query<Array<{ count?: string }>>(
          `
        SELECT COUNT(*) as count
        FROM users u
        WHERE u.role IN ('EMPLOYER', 'USER')
          ${excludeTestUserClause}
      `,
        )
        .then((r) => parseInt(r[0]?.count || '0')),

      // Count of flagged test/team accounts
      this.dataSource
        .query<Array<{ count?: string }>>(
          `
        SELECT COUNT(*) as count
        FROM users u
        WHERE u.role IN ('EMPLOYER', 'USER')
          AND u."isTestAccount" = true
      `,
        )
        .then((r) => parseInt(r[0]?.count || '0')),

      // Active users in last 30 days (have a transaction or payroll in 30d)
      this.dataSource
        .query<Array<{ count?: string }>>(
          `
        SELECT COUNT(DISTINCT u.id)
        FROM users u
        WHERE u.role IN ('EMPLOYER', 'USER')
          ${excludeTestUserClause}
          AND u."updatedAt" > NOW() - INTERVAL '30 days'
      `,
        )
        .then((r) => parseInt(r[0]?.count || '0')),

      // New accounts registered in the last 7 days
      this.dataSource
        .query<Array<{ count?: string }>>(
          `
        SELECT COUNT(*) as count
        FROM users u
        WHERE u.role IN ('EMPLOYER', 'USER')
          ${excludeTestUserClause}
          AND u."createdAt" >= NOW() - INTERVAL '7 days'
      `,
        )
        .then((r) => parseInt(r[0]?.count || '0')),

      // Total workers
      this.dataSource
        .query<Array<{ count?: string }>>(
          `
        SELECT COUNT(*) as count
        FROM workers w
        JOIN users u ON u.id = w."userId"
        WHERE 1=1
          ${excludeTestUserClause}
      `,
        )
        .then((r) => parseInt(r[0]?.count || '0')),

      // Active workers
      this.dataSource
        .query<Array<{ count?: string }>>(
          `
        SELECT COUNT(*) as count
        FROM workers w
        JOIN users u ON u.id = w."userId"
        WHERE w."isActive" = true
          ${excludeTestUserClause}
      `,
        )
        .then((r) => parseInt(r[0]?.count || '0')),

      // All-time revenue from successful subscription payments
      this.dataSource
        .query<Array<{ currency?: string; total: string }>>(
          `
        SELECT sp.currency, COALESCE(SUM(sp.amount), 0) as total
        FROM subscription_payments sp
        JOIN users u ON u.id = sp."userId"::uuid
        WHERE sp.status = 'COMPLETED'
          ${liveEmployerFilter}
        GROUP BY sp.currency
      `,
        )
        .then(async (rows) => {
          let sum = 0;
          let originalSum = 0;
          for (const row of rows) {
            const amount = parseFloat(row.total);
            originalSum += amount;
            const rate = await getRate(row.currency || 'USD', displayCurrency);
            sum += amount * rate;
          }
          return { sum, originalSum };
        }),

      // Revenue this month
      this.dataSource
        .query<Array<{ currency?: string; total: string }>>(
          `
        SELECT sp.currency, COALESCE(SUM(sp.amount), 0) as total
        FROM subscription_payments sp
        JOIN users u ON u.id = sp."userId"::uuid
        WHERE sp.status = 'COMPLETED'
          AND sp."createdAt" >= DATE_TRUNC('month', NOW())
          ${liveEmployerFilter}
        GROUP BY sp.currency
      `,
        )
        .then(async (rows) => {
          let sum = 0;
          let originalSum = 0;
          for (const row of rows) {
            const amount = parseFloat(row.total);
            originalSum += amount;
            const rate = await getRate(row.currency || 'USD', displayCurrency);
            sum += amount * rate;
          }
          return { sum, originalSum };
        }),

      // Subscription tier distribution
      this.dataSource.query<Array<{ tier: string; count: string }>>(`
        SELECT s.tier, COUNT(*) as count
        FROM subscriptions s
        JOIN users u ON u.id = s."userId"
        WHERE s.status = 'ACTIVE'
          ${liveEmployerFilter}
        GROUP BY s.tier
        ORDER BY count DESC
      `),

      // Payrolls processed (pay periods that have been paid)
      this.dataSource
        .query<Array<{ count?: string }>>(
          `
        SELECT COUNT(*) as count
        FROM pay_periods pp
        JOIN users u ON u.id = pp."userId"
        WHERE pp.status = 'COMPLETED'
          ${excludeTestUserClause}
      `,
        )
        .then((r) => parseInt(r[0]?.count || '0')),

      // Total payroll volume (sum of net pay from paid payroll records)
      this.dataSource
        .query<Array<{ total?: string }>>(
          `
        SELECT COALESCE(SUM(pr."netSalary"), 0) as total
        FROM payroll_records pr
        JOIN users u ON u.id = pr."userId"
        WHERE pr.status IN ('paid', 'finalized')
          ${excludeTestUserClause}
      `,
        )
        .then((r) => parseFloat(r[0]?.total || '0')),

      // Open support tickets
      this.supportTicketRepo.count({ where: { status: 'OPEN' as any } }),

      // Employee Portal Connections
      this.dataSource
        .query(
          `
                SELECT COUNT(*) as count 
                FROM workers WHERE "linkedUserId" IS NOT NULL
            `,
        )
        .then((r) => parseInt(r[0]?.count || '0')),

      // Pending Portal Invites
      this.dataSource
        .query(
          `
                SELECT COUNT(*) as count 
                FROM workers WHERE "inviteCode" IS NOT NULL AND "linkedUserId" IS NULL
            `,
        )
        .then((r) => parseInt(r[0]?.count || '0')),
    ]);

    // Revenue chart — last 12 months
    const revenueChartRaw = await this.dataSource.query<
      Array<{
        month: string;
        month_date: Date;
        currency?: string;
        revenue: string;
      }>
    >(`
      SELECT
        TO_CHAR(DATE_TRUNC('month', sp."createdAt"), 'Mon YYYY') as month,
        DATE_TRUNC('month', sp."createdAt") as month_date,
        sp.currency,
        COALESCE(SUM(sp.amount), 0) as revenue
      FROM subscription_payments sp
      JOIN users u ON u.id = sp."userId"::uuid
      WHERE sp.status = 'COMPLETED'
        AND sp."createdAt" >= NOW() - INTERVAL '12 months'
        ${liveEmployerFilter}
      GROUP BY DATE_TRUNC('month', sp."createdAt"), TO_CHAR(DATE_TRUNC('month', sp."createdAt"), 'Mon YYYY'), sp.currency
      ORDER BY month_date ASC
    `);

    const revenueByMonthMap = new Map<
      string,
      { month: string; revenue: number; revenueOriginal: number }
    >();
    for (const row of revenueChartRaw) {
      const rate = await getRate(row.currency || 'USD', displayCurrency);
      const amount = parseFloat(row.revenue);
      const convertedAmount = amount * rate;

      const existing = revenueByMonthMap.get(row.month);
      if (!existing) {
        revenueByMonthMap.set(row.month, {
          month: row.month,
          revenue: convertedAmount,
          revenueOriginal: amount,
        });
      } else {
        existing.revenue += convertedAmount;
        existing.revenueOriginal += amount;
      }
    }
    const revenueChart = Array.from(revenueByMonthMap.values());

    // Payroll volume chart — last 12 months
    const payrollChart = await this.dataSource.query<
      Array<{
        month: string;
        month_date: Date;
        payrolls: string;
        volume: string;
      }>
    >(`
      SELECT
        TO_CHAR(DATE_TRUNC('month', pp."startDate"), 'Mon YYYY') as month,
        DATE_TRUNC('month', pp."startDate") as month_date,
        COUNT(*) as payrolls,
        COALESCE(SUM(pr."netSalary"), 0) as volume
      FROM pay_periods pp
      JOIN users u ON u.id = pp."userId"
      LEFT JOIN payroll_records pr ON pr."payPeriodId" = pp.id AND pr.status IN ('paid', 'finalized')
      WHERE pp.status IN ('COMPLETED', 'CLOSED')
        AND pp."startDate" >= NOW() - INTERVAL '12 months'
        ${excludeTestUserClause}
      GROUP BY DATE_TRUNC('month', pp."startDate")
      ORDER BY month_date ASC
    `);

    const result = {
      summary: {
        totalUsers,
        testAccountCount,
        includeTestAccounts,
        activeUsers30d,
        newUsers7d,
        totalWorkers,
        activeWorkers,
        totalRevenue: totalRevenueData.sum,
        monthlyRevenue: monthlyRevenueData.sum,
        payrollsProcessed,
        totalPayrollVolume,
        openSupportTickets,
        totalPortalLinks,
        pendingPortalInvites,
        // Original values before conversion
        totalRevenueOriginal: totalRevenueData.originalSum,
        monthlyRevenueOriginal: monthlyRevenueData.originalSum,
      },
      displayCurrency,
      exchangeRate: { rate: exchangeRate, source: rateSource },
      charts: {
        revenueByMonth: revenueChart,
        payrollByMonth: payrollChart.map((r: any) => ({
          month: r.month,
          payrolls: parseInt(r.payrolls),
          volume: parseFloat(r.volume),
        })),
        subscriptionBreakdown: subscriptionBreakdown.map((r: any) => ({
          tier: r.tier,
          count: parseInt(r.count),
        })),
      },
    };

    // Cache for 15 minutes (900000 milliseconds)
    await this.cacheManager.set(cacheKey, result, 900000);
    return result;
  }

  // ─── Infrastructure Health ─────────────────────────────────────────────────

  async getInfraHealth() {
    const [dbHealth, diskInfo, memInfo] = await Promise.all([
      this.getDbHealth(),
      this.getDiskInfo(),
      this.getMemoryInfo(),
    ]);

    const redisInfo = await this.getRedisInfo();
    const dockerInfo = await this.getDockerInfo();
    const serverInfo = this.getServerInfo();

    return {
      database: dbHealth,
      disk: diskInfo,
      memory: memInfo,
      redis: redisInfo,
      docker: dockerInfo,
      server: serverInfo,
      timestamp: new Date().toISOString(),
    };
  }

  private async getDbHealth() {
    try {
      const [sizeResult, connResult, tableStats] = await Promise.all([
        this.dataSource.query(`
          SELECT pg_size_pretty(pg_database_size(current_database())) as size,
                 pg_database_size(current_database()) as size_bytes
        `),
        this.dataSource.query(`
          SELECT COUNT(*) as active_connections,
                 MAX(EXTRACT(EPOCH FROM (NOW() - query_start))) as longest_query_seconds
          FROM pg_stat_activity
          WHERE state = 'active' AND pid <> pg_backend_pid()
        `),
        this.dataSource.query(`
          SELECT relname as table_name, n_live_tup as row_count
          FROM pg_stat_user_tables
          ORDER BY n_live_tup DESC
          LIMIT 10
        `),
      ]);

      return {
        status: 'healthy',
        size: sizeResult[0]?.size,
        sizeBytes: parseInt(sizeResult[0]?.size_bytes || '0'),
        activeConnections: parseInt(connResult[0]?.active_connections || '0'),
        longestQuerySeconds: parseFloat(
          connResult[0]?.longest_query_seconds || '0',
        ),
        topTables: tableStats.map((t: any) => ({
          table: t.table_name,
          rows: parseInt(t.row_count),
        })),
      };
    } catch (error) {
      this.logger.error('DB health check failed', error);
      return { status: 'unhealthy', error: error.message };
    }
  }

  private async getDiskInfo() {
    try {
      const { stdout } = await execAsync(
        "df -h / | tail -1 | awk '{print $2,$3,$4,$5}'",
      );
      const parts = stdout.trim().split(/\s+/);
      return {
        total: parts[0] || 'unknown',
        used: parts[1] || 'unknown',
        available: parts[2] || 'unknown',
        usedPercent: parts[3] || 'unknown',
      };
    } catch {
      // Fallback for Windows dev environments
      return {
        total: 'N/A',
        used: 'N/A',
        available: 'N/A',
        usedPercent: 'N/A',
      };
    }
  }

  private getMemoryInfo() {
    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    const usedMem = totalMem - freeMem;
    const processMemMB = Math.round(process.memoryUsage().rss / 1024 / 1024);

    return {
      totalMB: Math.round(totalMem / 1024 / 1024),
      usedMB: Math.round(usedMem / 1024 / 1024),
      freeMB: Math.round(freeMem / 1024 / 1024),
      usedPercent: Math.round((usedMem / totalMem) * 100),
      processRssMB: processMemMB,
    };
  }

  private async getRedisInfo() {
    try {
      // Use raw Redis connection from datasource config
      const host = this.configService.get('REDIS_HOST', 'localhost');
      const port = parseInt(this.configService.get('REDIS_PORT', '6379'));
      const password = this.configService.get('REDIS_PASSWORD');
      const tempClient = new Redis({ host, port, password, lazyConnect: true });
      await tempClient.connect();
      const info = await tempClient.info('all');
      await tempClient.quit();

      const parse = (key: string): string => {
        const match = info.match(new RegExp(`${key}:(.*?)\\r\\n`));
        return match ? match[1].trim() : 'N/A';
      };

      return {
        status: 'healthy',
        version: parse('redis_version'),
        usedMemoryHuman: parse('used_memory_human'),
        connectedClients: parse('connected_clients'),
        uptimeSeconds: parseInt(parse('uptime_in_seconds') || '0'),
        totalCommandsProcessed: parse('total_commands_processed'),
      };
    } catch (error) {
      return { status: 'unhealthy', error: error.message };
    }
  }

  private async getDockerInfo() {
    try {
      const containers = await docker.listContainers({ all: true });

      // Get detailed stats for each container
      const containerList = await Promise.all(
        containers.map(async (c) => {
          let cpu = 0;
          let memory = 0;

          if (c.State === 'running') {
            try {
              const stats = await docker
                .getContainer(c.Id)
                .stats({ stream: false });
              const cpuDelta =
                stats.cpu_stats.cpu_usage.total_usage -
                stats.precpu_stats.cpu_usage.total_usage;
              const systemDelta =
                stats.cpu_stats.system_cpu_usage -
                stats.precpu_stats.system_cpu_usage;
              const cpuCount = stats.cpu_stats.online_cpus || 1;
              cpu =
                systemDelta > 0
                  ? Math.round((cpuDelta / systemDelta) * cpuCount * 100)
                  : 0;

              const memUsage = stats.memory_stats.usage || 0;
              const memLimit = stats.memory_stats.limit || 1;
              memory = Math.round((memUsage / memLimit) * 100);
            } catch (e) {
              // Ignore stats errors
            }
          }

          return {
            name: c.Names[0]?.replace(/^\//, ''),
            status: c.Status,
            image: c.Image,
            healthy: c.State === 'running',
            cpu,
            memory,
          };
        }),
      );

      return { status: 'ok', containers: containerList };
    } catch (error: any) {
      this.logger.warn(`Failed to access Docker daemon: ${error.message}`);
      return { status: 'unavailable', containers: [] };
    }
  }

  private getServerInfo() {
    const uptime = os.uptime();
    const loadAvg = os.loadavg();

    return {
      uptime: Math.round(uptime),
      uptimeFormatted: `${Math.floor(uptime / 86400)}d ${Math.floor((uptime % 86400) / 3600)}h`,
      loadAvg: loadAvg.map((l) => Math.round(l * 100) / 100),
      cpuCount: os.cpus().length,
    };
  }

  // ─── Container Logs ─────────────────────────────────────────────────

  async getContainers() {
    try {
      const containers = await docker.listContainers({ all: true });

      const data = containers.map((c) => ({
        name: c.Names[0]?.replace(/^\//, ''),
        status: c.Status,
        image: c.Image,
        healthy: c.State === 'running',
      }));

      return { data };
    } catch (error: any) {
      return { data: [], error: error.message };
    }
  }

  /**
   * Container control needs write access to the Docker API. Production grants
   * the backend read-only access through docker-socket-proxy, which answers
   * 403, so say that plainly instead of surfacing the proxy's HTML body.
   */
  private containerControlFailure(
    action: 'restart' | 'stop',
    name: string,
    cause: unknown,
  ): never {
    const error = cause as { statusCode?: number; message?: string };
    const message =
      typeof error.message === 'string' ? error.message : 'unknown error';
    this.logger.error(`Failed to ${action} container ${name}: ${message}`);

    if (error.statusCode === 403 || /403|forbidden/i.test(message)) {
      throw new ServiceUnavailableException(
        `Container ${action} is disabled: this deployment gives the backend read-only Docker access, so containers cannot be ${action}ed from the admin dashboard.`,
      );
    }
    throw new ServiceUnavailableException(
      `Failed to ${action} container ${name}: ${message}`,
    );
  }

  async restartContainer(name: string) {
    try {
      const container = docker.getContainer(name);
      await container.restart();
      this.logger.log(`Container ${name} restarted by admin`);
      return { success: true, message: `Container ${name} restarted` };
    } catch (error) {
      this.containerControlFailure('restart', name, error);
    }
  }

  async stopContainer(name: string) {
    try {
      const container = docker.getContainer(name);
      await container.stop();
      this.logger.log(`Container ${name} stopped by admin`);
      return { success: true, message: `Container ${name} stopped` };
    } catch (error) {
      this.containerControlFailure('stop', name, error);
    }
  }

  async getContainerLogs(container?: string, lines = 100) {
    try {
      const safeLines = Math.min(lines, 1000);
      let logs: string;

      if (container) {
        // Get logs for specific container using dockerode
        const containerObj = docker.getContainer(container);
        const logStream = await containerObj.logs({
          stdout: true,
          stderr: true,
          tail: safeLines,
          timestamps: true,
        });
        // Convert buffer to string
        logs = decodeDockerLogs(logStream);
      } else {
        // Get logs from all running containers
        const containers = await docker.listContainers({ all: false });
        const logParts: string[] = [];

        for (const c of containers.slice(0, 5)) {
          const containerObj = docker.getContainer(c.Id);
          try {
            const logStream = await containerObj.logs({
              stdout: true,
              stderr: true,
              tail: Math.floor(safeLines / 5),
              timestamps: true,
            });
            logParts.push(
              `[${c.Names[0]?.replace(/^\//, '')}]\n${decodeDockerLogs(logStream)}`,
            );
          } catch (e) {
            // Skip containers that can't be accessed
          }
        }
        logs = logParts.join('\n');
      }

      // Parse logs - each line: timestamp level message
      const logLines = logs
        .split('\n')
        .filter((line) => line.trim())
        .slice(-safeLines)
        .reverse()
        .map((line) => {
          // Try to parse structured log (JSON)
          try {
            const parsed = JSON.parse(line);
            return {
              timestamp:
                parsed.timestamp ||
                parsed.time ||
                parsed.ts ||
                new Date().toISOString(),
              level: parsed.level || parsed.severity || 'LOG',
              message: parsed.message || parsed.msg || line,
              raw: line,
            };
          } catch {
            // Plain text log - try to detect level
            const upperLine = line.toUpperCase();
            let level = 'LOG';

            // TypeORM query logs should be INFO, not ERROR
            if (upperLine.startsWith('QUERY:')) {
              level = 'INFO';
            } else if (
              upperLine.includes('[ERROR]') ||
              upperLine.includes(' ERROR ') ||
              upperLine.match(/^(ERROR|ERR)\s/)
            ) {
              // Only mark as ERROR if it looks like an actual error log
              level = 'ERROR';
            } else if (
              upperLine.includes('[WARN]') ||
              upperLine.includes(' WARN ')
            ) {
              level = 'WARN';
            } else if (
              upperLine.includes('[DEBUG]') ||
              upperLine.includes(' DEBUG ')
            ) {
              level = 'DEBUG';
            } else if (
              upperLine.includes('[INFO]') ||
              upperLine.includes(' INFO ')
            ) {
              level = 'INFO';
            }

            // Try to extract timestamp
            const timestampMatch = line.match(
              /^(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2})/,
            );

            return {
              timestamp: timestampMatch
                ? timestampMatch[1]
                : new Date().toISOString(),
              level,
              message: line,
              raw: line,
            };
          }
        });

      return {
        data: logLines,
        container: container || 'all',
        lines: safeLines,
        total: logLines.length,
      };
    } catch (error) {
      return {
        data: [],
        error: error.message,
        container: container || 'all',
      };
    }
  }

  // ─── Users ──────────────────────────────────────────────────────────────────

  async getUsers(
    search?: string,
    page = 1,
    limit = 20,
    isTestAccount?: boolean,
  ) {
    const conditions: string[] = [`u.role IN ('EMPLOYER', 'USER')`];
    const params: Array<string | boolean> = [];
    let paramIdx = 1;

    if (search) {
      conditions.push(
        `(u.email ILIKE $${paramIdx} OR u."firstName" ILIKE $${paramIdx} OR u."lastName" ILIKE $${paramIdx} OR u."businessName" ILIKE $${paramIdx})`,
      );
      params.push(`%${search}%`);
      paramIdx++;
    }

    if (isTestAccount !== undefined) {
      conditions.push(`u."isTestAccount" = $${paramIdx}`);
      params.push(isTestAccount);
      paramIdx++;
    }

    const whereClause = conditions.join(' AND ');

    const query = this.dataSource.query<
      Array<{
        id: string;
        email: string;
        firstName?: string;
        lastName?: string;
        businessName?: string;
        role: string;
        tier: string;
        isTestAccount: boolean;
        walletBalance: string;
        createdAt: Date;
        subscription_status?: string;
        subscription_tier?: string;
        worker_count: string;
      }>
    >(
      `
      SELECT
        u.id,
        u.email,
        u."firstName",
        u."lastName",
        u."businessName",
        u.role,
        u.tier,
        u."isTestAccount",
        u."walletBalance",
        u."createdAt",
        s.status as subscription_status,
        s.tier as subscription_tier,
        COUNT(DISTINCT w.id) as worker_count
      FROM users u
      LEFT JOIN subscriptions s ON s."userId" = u.id AND s.status = 'ACTIVE'
      LEFT JOIN workers w ON w."userId" = u.id AND w."isActive" = true
      WHERE ${whereClause}
      GROUP BY u.id, s.status, s.tier
      ORDER BY u."createdAt" DESC
      LIMIT ${limit} OFFSET ${(page - 1) * limit}
    `,
      params,
    );

    const countQuery = this.dataSource.query<Array<{ total?: string }>>(
      `
      SELECT COUNT(*) as total FROM users u
      WHERE ${whereClause}
    `,
      params,
    );

    const [users, countResult] = await Promise.all([query, countQuery]);

    return {
      data: users.map((u) => ({
        ...u,
        workerCount: parseInt(u.worker_count),
        displayName:
          u.businessName ||
          `${u.firstName || ''} ${u.lastName || ''}`.trim() ||
          u.email,
      })),
      total: parseInt(countResult[0]?.total || '0'),
      page,
      limit,
    };
  }

  async updateUserTestAccount(
    userId: string,
    isTestAccount: boolean,
    adminUserId: string,
    ipAddress?: string,
  ) {
    const user = await this.userRepo.findOne({ where: { id: userId } });
    if (!user) {
      throw new NotFoundException(`User ${userId} not found`);
    }

    const oldValue = user.isTestAccount;
    await this.userRepo.update(userId, { isTestAccount });

    // Invalidate cached dashboard & subscription metrics so updated revenue shows immediately
    const currencies = ['USD', 'KES', 'EUR'];
    const modes = ['live', 'all'];
    await Promise.all(
      currencies.flatMap((currency) =>
        modes.flatMap((mode) => [
          this.cacheManager.del(`admin_dashboard_metrics_${currency}_${mode}`),
          this.cacheManager.del(
            `admin_subscription_dashboard_${currency}_${mode}`,
          ),
        ]),
      ),
    );

    await this.logAction({
      adminUserId,
      action: 'UPDATE_TEST_ACCOUNT_FLAG',
      entityType: 'USER',
      entityId: userId,
      oldValues: { isTestAccount: oldValue },
      newValues: { isTestAccount },
      ipAddress,
    });

    return {
      id: user.id,
      email: user.email,
      isTestAccount,
    };
  }

  async getUserDetail(userId: string) {
    const [user, workers, recentTransactions, subscription, payPeriods] =
      await Promise.all([
        this.userRepo.findOne({ where: { id: userId } }),
        this.workerRepo.find({
          where: { userId },
          order: { createdAt: 'DESC' },
        }),
        this.transactionRepo.find({
          where: { userId },
          order: { createdAt: 'DESC' },
          take: 20,
        }),
        this.subscriptionRepo.findOne({
          where: { userId, status: 'ACTIVE' as any },
        }),
        this.payPeriodRepo.find({
          where: { userId },
          order: { createdAt: 'DESC' } as any,
          take: 10,
        }),
      ]);

    return { user, workers, recentTransactions, subscription, payPeriods };
  }

  // ─── Workers ────────────────────────────────────────────────────────────────

  async getWorkers(filters: { search?: string; page?: number; limit?: number; isActive?: boolean; paymentMethod?: string; portalStatus?: string }) {
    const { search, page = 1, limit = 10, isActive, paymentMethod, portalStatus } = filters;

    const conditions: string[] = ['1=1'];
    const params: any[] = [];
    let paramIdx = 1;

    if (search) {
      conditions.push(`(w.name ILIKE $${paramIdx} OR u.email ILIKE $${paramIdx} OR u."businessName" ILIKE $${paramIdx})`);
      params.push(`%${search}%`);
      paramIdx++;
    }
    if (isActive !== undefined) {
      conditions.push(`w."isActive" = $${paramIdx}`);
      params.push(isActive);
      paramIdx++;
    }
    if (paymentMethod) {
      conditions.push(`w."paymentMethod" = $${paramIdx}`);
      params.push(paymentMethod);
      paramIdx++;
    }
    if (portalStatus === 'connected') {
      conditions.push(`w."linkedUserId" IS NOT NULL`);
    } else if (portalStatus === 'invited') {
      conditions.push(`w."linkedUserId" IS NULL AND w."inviteCode" IS NOT NULL`);
    }

    const whereClause = conditions.join(' AND ');

    // 1. Get total number of distinct employers matching the criteria
    const countResult = await this.dataSource.query(`
      SELECT COUNT(DISTINCT u.id) as total
      FROM workers w
      JOIN users u ON u.id = w."userId"
      WHERE ${whereClause}
    `, params);

    // 2. Paginate over employers (sorted by employer creation date)
    const employers = await this.dataSource.query(`
      SELECT DISTINCT u.id, u."createdAt"
      FROM workers w
      JOIN users u ON u.id = w."userId"
      WHERE ${whereClause}
      ORDER BY u."createdAt" DESC
      LIMIT ${limit} OFFSET ${(page - 1) * limit}
    `, params);

    let workers = [];

    if (employers.length > 0) {
      const employerIds = employers.map((e: any) => e.id);
      const employerPlaceholders = employerIds.map((_: any, i: number) => `$${paramIdx + i}`).join(',');

      // 3. Fetch all matching workers for those employers, preserving order
      workers = await this.dataSource.query(`
        SELECT
          w.id,
          w.name as worker_name,
          w."phoneNumber",
          w."salaryGross",
          w."isActive",
          w."paymentMethod",
          w."createdAt",
          w."linkedUserId",
          w."inviteCode",
          u.id as employer_id,
          u.email as employer_email,
          u."createdAt" as employer_created_at,
          COALESCE(u."businessName", CONCAT(u."firstName", ' ', u."lastName"), u.email) as employer_name
        FROM workers w
        JOIN users u ON u.id = w."userId"
        WHERE ${whereClause.replace(/\$\d+/g, (m) => m)} AND u.id IN (${employerPlaceholders})
        ORDER BY u."createdAt" DESC, w."createdAt" DESC
      `, [...params, ...employerIds]);
    }

    // 4. Compute global system stats for the dashboard summary cards
    const statsResult = await this.dataSource.query(`
      SELECT 
        COUNT(w.id) as total_workers,
        COUNT(CASE WHEN w."isActive" = true THEN 1 END) as active_count,
        COUNT(CASE WHEN w."isActive" = false THEN 1 END) as inactive_count,
        COUNT(CASE WHEN w."linkedUserId" IS NOT NULL THEN 1 END) as connected_count,
        COUNT(CASE WHEN w."linkedUserId" IS NULL AND w."inviteCode" IS NOT NULL THEN 1 END) as invited_count
      FROM workers w
      JOIN users u ON u.id = w."userId"
      WHERE ${whereClause}
    `, params);

    const stats = statsResult[0] || {};

    return {
      data: workers,
      totalEmployers: parseInt(countResult[0]?.total || '0'),
      totalWorkers: parseInt(stats.total_workers || '0'),
      activeCount: parseInt(stats.active_count || '0'),
      inactiveCount: parseInt(stats.inactive_count || '0'),
      connectedCount: parseInt(stats.connected_count || '0'),
      invitedCount: parseInt(stats.invited_count || '0'),
      page,
      limit,
    };
  }

  // ─── Transactions ───────────────────────────────────────────────────────────

  async getTransactions(filters: {
    search?: string;
    status?: string;
    type?: string;
    page?: number;
    limit?: number;
  }) {
    const { search, status, type, page = 1, limit = 20 } = filters;

    const conditions: string[] = [];
    const params: any[] = [];
    let paramIdx = 1;

    if (search) {
      conditions.push(`(
        COALESCE(u."businessName", CONCAT(u."firstName", ' ', u."lastName")) ILIKE $${paramIdx}
        OR u.email ILIKE $${paramIdx}
        OR w.name ILIKE $${paramIdx}
        OR t."providerRef" ILIKE $${paramIdx}
      )`);
      params.push(`%${search}%`);
      paramIdx++;
    }
    if (status) {
      conditions.push(`t.status = $${paramIdx}`);
      params.push(status);
      paramIdx++;
    }
    if (type) {
      conditions.push(`t.type = $${paramIdx}`);
      params.push(type);
      paramIdx++;
    }

    const whereClause =
      conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const [transactions, countResult] = await Promise.all([
      this.dataSource.query(
        `
        SELECT
          t.id,
          t.amount,
          t.currency,
          t.type,
          t.status,
          t."providerRef",
          t."paymentMethod",
          t."createdAt",
          COALESCE(u."businessName", CONCAT(u."firstName", ' ', u."lastName"), u.email) as employer_name,
          u.email as employer_email,
          u.id as employer_id,
          w.name as worker_name,
          w.id as worker_id
        FROM transactions t
        JOIN users u ON u.id = t."userId"
        LEFT JOIN workers w ON w.id = t."workerId"
        ${whereClause}
        ORDER BY t."createdAt" DESC
        LIMIT ${limit} OFFSET ${(page - 1) * limit}
      `,
        params,
      ),
      this.dataSource.query(
        `
        SELECT COUNT(*) as total
        FROM transactions t
        JOIN users u ON u.id = t."userId"
        LEFT JOIN workers w ON w.id = t."workerId"
        ${whereClause}
      `,
        params,
      ),
    ]);

    return {
      data: transactions,
      total: parseInt(countResult[0]?.total || '0'),
      page,
      limit,
    };
  }

  // ─── Payroll ────────────────────────────────────────────────────────────────

  async getPayrollDashboard() {
    const [
      totalPeriods,
      successfulPeriods,
      totalVolume,
      recentPeriods,
      topupMethods,
      payoutMethods,
    ] = await Promise.all([
      // Total Pay Periods
      this.payPeriodRepo.count(),
      // Successful Pay Periods
      this.payPeriodRepo.count({ where: { status: 'COMPLETED' as any } }),
      // Total net pay volume for all finalized/paid records
      this.dataSource
        .query(
          `
                SELECT COALESCE(SUM(pr."netSalary"), 0) as total
                FROM payroll_records pr
                WHERE pr.status IN ('paid', 'finalized')
            `,
        )
        .then((r) => parseFloat(r[0]?.total || '0')),
      // 5 most recent pay periods for a quick view
      this.dataSource.query(`
                SELECT
                    pp.id,
                    pp.status,
                    pp."startDate",
                    pp."endDate",
                    pp."createdAt",
                    COALESCE(u."businessName", CONCAT(u."firstName", ' ', u."lastName"), u.email) as employer_name,
                    COUNT(pr.id) as record_count,
                    COALESCE(SUM(pr."netSalary"), 0) as total_net_pay
                FROM pay_periods pp
                JOIN users u ON u.id = pp."userId"
                LEFT JOIN payroll_records pr ON pr."payPeriodId" = pp.id
                GROUP BY pp.id, u.id
                ORDER BY pp."createdAt" DESC
                LIMIT 5
            `),
      // Top-up Methods (from transactions where type = 'TOPUP' and status = 'SUCCESS')
      this.dataSource.query(`
                SELECT "paymentMethod" as method, COUNT(*) as count, COALESCE(SUM(amount), 0) as volume
                FROM transactions
                WHERE type = 'TOPUP' AND status = 'SUCCESS'
                GROUP BY "paymentMethod"
                ORDER BY volume DESC
            `),
      // Payout Methods (from workers linked to finalized/paid payroll records)
      this.dataSource.query(`
                SELECT w."paymentMethod" as method, COUNT(pr.id) as count, COALESCE(SUM(pr."netSalary"), 0) as volume
                FROM payroll_records pr
                JOIN workers w ON w.id = pr."workerId"
                WHERE pr.status IN ('paid', 'finalized')
                GROUP BY w."paymentMethod"
                ORDER BY volume DESC
            `),
    ]);

    return {
      summary: {
        totalPeriods,
        successfulPeriods,
        totalVolume,
        topupBreakdown: topupMethods.map((m: any) => ({
          method: m.method || 'Unknown',
          count: parseInt(m.count),
          volume: parseFloat(m.volume),
        })),
        payoutBreakdown: payoutMethods.map((m: any) => ({
          method: m.method || 'Unknown',
          count: parseInt(m.count),
          volume: parseFloat(m.volume),
        })),
      },
      recentPeriods: recentPeriods.map((p: any) => ({
        ...p,
        recordCount: parseInt(p.record_count),
        totalNetPay: parseFloat(p.total_net_pay),
      })),
    };
  }

  async getPayPeriods(search?: string, page = 1, limit = 20) {
    // Step 1: Paginate over Employers who have pay periods.
    const [employers, countResult] = await Promise.all([
      this.dataSource.query(
        `
                SELECT
                    u.id as employer_id,
                    u.email as employer_email,
                    COALESCE(u."businessName", CONCAT(u."firstName", ' ', u."lastName"), u.email) as employer_name,
                    COUNT(DISTINCT pp.id) as total_pay_periods,
                    COALESCE(SUM(pr."netSalary"), 0) as lifetime_net_pay
                FROM users u
                JOIN pay_periods pp ON pp."userId" = u.id
                LEFT JOIN payroll_records pr ON pr."payPeriodId" = pp.id
                ${search ? `WHERE COALESCE(u."businessName", CONCAT(u."firstName", ' ', u."lastName")) ILIKE $1 OR u.email ILIKE $1` : ''}
                GROUP BY u.id
                ORDER BY total_pay_periods DESC
                LIMIT ${limit} OFFSET ${(page - 1) * limit}
            `,
        search ? [`%${search}%`] : [],
      ),
      this.dataSource.query(
        `
                SELECT COUNT(DISTINCT u.id) as total 
                FROM users u
                JOIN pay_periods pp ON pp."userId" = u.id
                ${search ? `WHERE COALESCE(u."businessName", CONCAT(u."firstName", ' ', u."lastName")) ILIKE $1 OR u.email ILIKE $1` : ''}
            `,
        search ? [`%${search}%`] : [],
      ),
    ]);

    if (employers.length === 0) {
      return { data: [], total: 0, page, limit };
    }

    // Step 2: Fetch the top 3 pay periods for each employer
    const employerIds = employers.map((e: any) => e.employer_id);
    const placeholders = employerIds
      .map((_: any, i: number) => `$${i + 1}`)
      .join(',');

    const recentPayPeriods = await this.dataSource.query(
      `
            WITH RankedPeriods AS (
                SELECT 
                    pp.id,
                    pp."userId" as employer_id,
                    pp.status,
                    pp."startDate",
                    pp."endDate",
                    pp."createdAt",
                    ROW_NUMBER() OVER(PARTITION BY pp."userId" ORDER BY pp."createdAt" DESC) as rn
                FROM pay_periods pp
                WHERE pp."userId" IN (${placeholders})
            )
            SELECT 
                rp.*,
                COUNT(pr.id) as record_count,
                COALESCE(SUM(pr."netSalary"), 0) as total_net_pay
            FROM RankedPeriods rp
            LEFT JOIN payroll_records pr ON pr."payPeriodId" = rp.id
            WHERE rp.rn <= 3
            GROUP BY rp.id, rp.employer_id, rp.status, rp."startDate", rp."endDate", rp."createdAt", rp.rn
            ORDER BY rp.employer_id, rp.rn ASC
        `,
      employerIds,
    );

    // Map periods to employers
    const formattedData = employers.map((emp: any) => ({
      ...emp,
      totalPayPeriods: parseInt(emp.total_pay_periods),
      lifetimeNetPay: parseFloat(emp.lifetime_net_pay),
      recentPeriods: recentPayPeriods
        .filter((pp: any) => pp.employer_id === emp.employer_id)
        .map((pp: any) => ({
          id: pp.id,
          status: pp.status,
          startDate: pp.startDate,
          endDate: pp.endDate,
          createdAt: pp.createdAt,
          recordCount: parseInt(pp.record_count),
          totalNetPay: parseFloat(pp.total_net_pay),
        })),
    }));

    return {
      data: formattedData,
      total: parseInt(countResult[0]?.total || '0'),
      page,
      limit,
    };
  }

  async getPayrollRecords(payPeriodId: string) {
    return this.dataSource.query(
      `
      SELECT
        pr.id,
        pr.status,
        pr."grossSalary",
        pr."netSalary" as "netPay",
        pr."taxAmount" as "payeTax",
        pr."otherDeductions",
        pr."createdAt",
        w.name as worker_name,
        w."phoneNumber" as worker_phone,
        w."paymentMethod"
      FROM payroll_records pr
      JOIN workers w ON w.id = pr."workerId"
      WHERE pr."payPeriodId" = $1
      ORDER BY w.name ASC
    `,
      [payPeriodId],
    );
  }

  // ─── Audit Logs ─────────────────────────────────────────────────────────────

  async logAction(data: {
    adminUserId: string;
    action: string;
    entityType: string;
    entityId?: string;
    oldValues?: any;
    newValues?: any;
    ipAddress?: string;
    userAgent?: string;
  }) {
    try {
      const log = this.auditLogRepo.create(data);
      await this.auditLogRepo.save(log);
    } catch (error) {
      this.logger.error(
        `Failed to create audit log for ${data.action} on ${data.entityType}`,
        error,
      );
    }
  }

  async getAuditLogs(filters: {
    page?: number;
    limit?: number;
    entityType?: string;
    action?: string;
    adminEmail?: string;
    startDate?: string;
    endDate?: string;
  }) {
    const { page = 1, limit = 20 } = filters;
    const offset = (page - 1) * limit;

    const query = this.auditLogRepo
      .createQueryBuilder('log')
      .leftJoin('users', 'u', 'u.id = log."adminUserId"')
      .select([
        'log.id as id',
        'log.action as action',
        'log."entityType" as "entityType"',
        'log."entityId" as "entityId"',
        'log."oldValues" as "oldValues"',
        'log."newValues" as "newValues"',
        'log."ipAddress" as "ipAddress"',
        'log."createdAt" as "createdAt"',
        'u.email as "adminEmail"',
      ]);

    if (filters.entityType) {
      query.andWhere('log."entityType" = :entityType', {
        entityType: filters.entityType,
      });
    }
    if (filters.action) {
      query.andWhere('log.action = :action', { action: filters.action });
    }
    if (filters.adminEmail) {
      query.andWhere('u.email ILIKE :adminEmail', {
        adminEmail: `%${filters.adminEmail}%`,
      });
    }
    if (filters.startDate) {
      query.andWhere('log."createdAt" >= :startDate', {
        startDate: filters.startDate,
      });
    }
    if (filters.endDate) {
      query.andWhere('log."createdAt" <= :endDate', {
        endDate: filters.endDate,
      });
    }

    // Get total count before applying pagination
    const total = await query.getCount();

    query.orderBy('log."createdAt"', 'DESC').offset(offset).limit(limit);
    const logs = await query.getRawMany();

    return {
      data: logs,
      total,
      page,
      limit,
    };
  }
}
