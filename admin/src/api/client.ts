import axios from 'axios';

// baseURL must be empty/relative so the browser sends requests to its own
// origin (localhost:5174). The Vite dev server proxy then forwards /api/* to
// the backend (configured via VITE_API_URL in vite.config.ts).
export const api = axios.create({
    baseURL: '',
    headers: { 'Content-Type': 'application/json' },
});

// Discard persistent tokens created by older dashboard versions.
localStorage.removeItem('admin_token');
localStorage.removeItem('admin_user');

// Keep the current login in this tab only.
api.interceptors.request.use((config) => {
    const token = sessionStorage.getItem('admin_token');
    if (token) config.headers.Authorization = `Bearer ${token}`;
    return config;
});

// Redirect to login on 401
api.interceptors.response.use(
    (res) => res,
    (error) => {
        if (error.response?.status === 401 && error.config?.url !== '/api/auth/login') {
            sessionStorage.removeItem('admin_token');
            sessionStorage.removeItem('admin_user');
            window.location.href = '/login';
        }
        return Promise.reject(error);
    },
);

// ─── Auth ──────────────────────────────────────────────────────────────────
export const adminAuth = {
    logout: () => api.post('/api/auth/logout', {}, { timeout: 5000 }),
    login: (email: string, password: string) =>
        api.post('/api/auth/login', { email, password }).then(r => r.data),
    passwordResetEnabled: () =>
        api.get('/api/auth/password-reset/status').then(r => r.data.enabled === true),
    forgotPassword: (email: string) =>
        api.post('/api/auth/forgot-password', { email }).then(r => r.data),
    resetPassword: (data: { email: string; code: string; newPassword: string }) =>
        api.post('/api/auth/reset-password', data).then(r => r.data),
};

// ─── Analytics ─────────────────────────────────────────────────────────────
export const adminAnalytics = {
    dashboard: (currency?: string, includeTestAccounts?: boolean) =>
        api.get('/api/admin/analytics/dashboard', {
            params: {
                currency,
                ...(includeTestAccounts ? { includeTestAccounts: 'true' } : {}),
            },
        }).then(r => r.data),
    infra: () => api.get('/api/admin/analytics/infra').then(r => r.data),
};

// ─── Users ─────────────────────────────────────────────────────────────────
export const adminUsers = {
    list: (params?: { search?: string; page?: number; limit?: number; tier?: string; subscriptionStatus?: string; isTestAccount?: boolean }) =>
        api.get('/api/admin/users', { params }).then(r => r.data),
    detail: (id: string) => api.get(`/api/admin/users/${id}`).then(r => r.data),
    setTestAccount: (id: string, isTestAccount: boolean) =>
        api.patch(`/api/admin/users/${id}/test-account`, { isTestAccount }).then(r => r.data),
    sendPasswordReset: (id: string) =>
        api.post(`/api/admin/users/${id}/reset-password`).then(r => r.data),
};

// ─── Workers ───────────────────────────────────────────────────────────────
export const adminWorkers = {
    list: (params?: { search?: string; page?: number; limit?: number; isActive?: boolean; paymentMethod?: string; portalStatus?: string }) =>
        api.get('/api/admin/workers', { params }).then(r => r.data),
};

// ─── Transactions ───────────────────────────────────────────────────────────
export const adminTransactions = {
    list: (params?: { search?: string; status?: string; type?: string; page?: number; limit?: number; startDate?: string; endDate?: string }) =>
        api.get('/api/admin/transactions', { params }).then(r => r.data),
    refund: (data: { transactionId: string; amount?: number; reason: string }) =>
        api.post('/api/admin/refunds', data).then(r => r.data),
};

// ─── Payroll ────────────────────────────────────────────────────────────────
export const adminPayroll = {
    dashboard: () => api.get('/api/admin/payroll/dashboard').then(r => r.data),
    payPeriods: (params?: { search?: string; page?: number; limit?: number }) =>
        api.get('/api/admin/payroll/pay-periods', { params }).then(r => r.data),
    records: (payPeriodId: string) =>
        api.get(`/api/admin/payroll/records/${payPeriodId}`).then(r => r.data),
};

// ─── Subscription Plans ─────────────────────────────────────────────────────
export const adminPlans = {
    list: () => api.get('/api/admin/subscription-plans').then(r => r.data),
    update: (id: string, data: any) =>
        api.put(`/api/admin/subscription-plans/${id}`, data).then(r => r.data),
    subscribers: (includeTestAccounts?: boolean) =>
        api.get('/api/admin/subscription-plans/subscribers', {
            params: includeTestAccounts ? { includeTestAccounts: 'true' } : {},
        }).then(r => r.data),
    stats: (includeTestAccounts?: boolean) =>
        api.get('/api/admin/subscription-plans/stats', {
            params: includeTestAccounts ? { includeTestAccounts: 'true' } : {},
        }).then(r => r.data),
    dashboard: (includeTestAccounts?: boolean) =>
        api.get('/api/admin/subscription-plans/dashboard', {
            params: includeTestAccounts ? { includeTestAccounts: 'true' } : {},
        }).then(r => r.data),
    upgrades: (days?: number, includeTestAccounts?: boolean) =>
        api.get('/api/admin/subscription-plans/upgrades', {
            params: {
                ...(days ? { days } : {}),
                ...(includeTestAccounts ? { includeTestAccounts: 'true' } : {}),
            },
        }).then(r => r.data),
};

// ─── Promotional Items ─────────────────────────────────────────────────────
export const adminPromotionalItems = {
    list: () => api.get('/api/admin/subscription-plans/promotional-items').then(r => r.data),
    get: (id: string) => api.get(`/api/admin/subscription-plans/promotional-items/${id}`).then(r => r.data),
    create: (data: any) => api.post('/api/admin/subscription-plans/promotional-items', data).then(r => r.data),
    update: (id: string, data: any) =>
        api.put(`/api/admin/subscription-plans/promotional-items/${id}`, data).then(r => r.data),
    delete: (id: string) => api.delete(`/api/admin/subscription-plans/promotional-items/${id}`).then(r => r.data),
};

// ─── Campaigns ─────────────────────────────────────────────────────────────
export const adminCampaigns = {
    list: () => api.get('/api/admin/subscription-plans/campaigns').then(r => r.data),
    get: (id: string) => api.get(`/api/admin/subscription-plans/campaigns/${id}`).then(r => r.data),
    getActive: () => api.get('/api/admin/subscription-plans/campaigns/active').then(r => r.data),
    create: (data: any) => api.post('/api/admin/subscription-plans/campaigns', data).then(r => r.data),
    update: (id: string, data: any) =>
        api.put(`/api/admin/subscription-plans/campaigns/${id}`, data).then(r => r.data),
    updateStatus: (id: string, status: string) =>
        api.put(`/api/admin/subscription-plans/campaigns/${id}/status`, { status }).then(r => r.data),
    delete: (id: string) => api.delete(`/api/admin/subscription-plans/campaigns/${id}`).then(r => r.data),
    trackImpression: (id: string) =>
        api.post(`/api/admin/subscription-plans/campaigns/${id}/impression`).then(r => r.data),
    trackClick: (id: string) =>
        api.post(`/api/admin/subscription-plans/campaigns/${id}/click`).then(r => r.data),
    trackConversion: (id: string) =>
        api.post(`/api/admin/subscription-plans/campaigns/${id}/conversion`).then(r => r.data),
};

// ─── Tax Configs ────────────────────────────────────────────────────────────
export const adminTaxConfigs = {
    list: () => api.get('/api/admin/tax-configs').then(r => r.data),
    create: (data: any) => api.post('/api/admin/tax-configs', data).then(r => r.data),
    update: (id: string, data: any) =>
        api.put(`/api/admin/tax-configs/${id}`, data).then(r => r.data),
    deactivate: (id: string) =>
        api.put(`/api/admin/tax-configs/${id}/deactivate`).then(r => r.data),
};

// ─── Support Tickets ────────────────────────────────────────────────────────
export const adminSupport = {
    list: (params?: { status?: string; category?: string; priority?: string; search?: string; page?: number }) =>
        api.get('/api/admin/support/tickets', { params }).then(r => r.data),
    detail: (id: string) =>
        api.get(`/api/admin/support/tickets/${id}`).then(r => r.data),
    update: (id: string, data: any) =>
        api.put(`/api/admin/support/tickets/${id}`, data).then(r => r.data),
    reply: (id: string, message: string) =>
        api.post(`/api/admin/support/tickets/${id}/messages`, { message }).then(r => r.data),
};

// ─── System Config ──────────────────────────────────────────────────────────
export const adminSystemConfig = {
    list: () => api.get('/api/admin/system-config').then(r => r.data),
    update: (key: string, data: { value: string; description?: string }) =>
        api.put(`/api/admin/system-config/${key}`, data).then(r => r.data),
};

// ─── Audit Logs ─────────────────────────────────────────────────────────────
export const adminAuditLogs = {
    list: (params?: { page?: number; entityType?: string; action?: string; adminEmail?: string; startDate?: string; endDate?: string; }) =>
        api.get('/api/admin/audit-logs', { params }).then(r => r.data),
};

// ─── Notifications ────────────────────────────────────────────────────────────
export const adminNotifications = {
    list: (params?: { page?: number; limit?: number; type?: string }) =>
        api.get('/api/admin/notifications', { params }).then(r => r.data),
    send: (data: { userIds?: string[]; broadcast?: boolean; type: string; subject?: string; message: string }) =>
        api.post('/api/admin/notifications/send', data).then(r => r.data),
};

// ─── Operations (Deletion, Queues, Cron) ────────────────────────────────────
export const adminOperations = {
    // Deletion requests
    listDeletions: (params?: { page?: number; limit?: number; status?: string }) =>
        api.get('/api/admin/operations/deletion-requests', { params }).then(r => r.data),
    triggerDeletion: (data: { email: string; reason?: string; processNow?: boolean }) =>
        api.post('/api/admin/operations/deletion-requests', data).then(r => r.data),
    retryDeletion: (id: string) =>
        api.post(`/api/admin/operations/deletion-requests/${id}/retry`).then(r => r.data),

    // Queue management
    listQueues: () =>
        api.get('/api/admin/operations/queues').then(r => r.data),
    pauseQueue: (name: string) =>
        api.post(`/api/admin/operations/queues/${name}/pause`).then(r => r.data),
    resumeQueue: (name: string) =>
        api.post(`/api/admin/operations/queues/${name}/resume`).then(r => r.data),
    drainQueue: (name: string) =>
        api.post(`/api/admin/operations/queues/${name}/drain`).then(r => r.data),

    // Cron jobs
    listCronJobs: () =>
        api.get('/api/admin/operations/cron-jobs').then(r => r.data),
};
