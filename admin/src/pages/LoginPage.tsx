import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Card, Form, Input, Button, Typography, Alert } from 'antd';
import { LockOutlined, MailOutlined, KeyOutlined } from '@ant-design/icons';
import { useAuth } from '../contexts/AuthContext';
import { adminAuth } from '../api/client';

const { Title, Text } = Typography;

type ViewMode = 'login' | 'forgot' | 'reset';

export default function LoginPage() {
    const { login } = useAuth();
    const { data: resetEnabled } = useQuery({
        queryKey: ['password-reset-status'],
        queryFn: adminAuth.passwordResetEnabled,
        retry: false,
    });
    const [mode, setMode] = useState<ViewMode>('login');
    const [resetEmail, setResetEmail] = useState('');
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState('');
    const [info, setInfo] = useState('');

    const extractError = (err: unknown, fallback: string) => {
        const errorObj = err as { response?: { data?: { message?: string | string[] } }; message?: string };
        const msg = errorObj?.response?.data?.message;
        if (Array.isArray(msg)) return msg.join(', ');
        return msg || errorObj?.message || fallback;
    };

    const onLoginFinish = async (values: { email: string; password: string }) => {
        setLoading(true);
        setError('');
        setInfo('');
        try {
            await login(values.email, values.password);
            // App.tsx handles redirect via isAuthenticated
        } catch (err: unknown) {
            setError(extractError(err, 'Login failed'));
        } finally {
            setLoading(false);
        }
    };

    const onForgotFinish = async (values: { email: string }) => {
        setLoading(true);
        setError('');
        setInfo('');
        try {
            const res = await adminAuth.forgotPassword(values.email);
            setResetEmail(values.email.trim());
            setInfo(res?.message || 'If an account with that email exists, we have sent a password reset code.');
            setMode('reset');
        } catch (err: unknown) {
            setError(extractError(err, 'Could not request password reset'));
        } finally {
            setLoading(false);
        }
    };

    const onResetFinish = async (values: { email: string; code: string; newPassword: string }) => {
        setLoading(true);
        setError('');
        setInfo('');
        try {
            const res = await adminAuth.resetPassword({
                email: values.email.trim(),
                code: values.code.trim(),
                newPassword: values.newPassword,
            });
            setInfo(res?.message || 'Password updated. You can now sign in.');
            setMode('login');
        } catch (err: unknown) {
            setError(extractError(err, 'Could not reset password'));
        } finally {
            setLoading(false);
        }
    };

    const subtitle =
        mode === 'login'
            ? 'Sign in with your admin credentials'
            : mode === 'forgot'
                ? 'Enter your admin email to receive a 6-digit reset code'
                : 'Enter the 6-digit code from your email and set a new password';

    return (
        <div style={{
            minHeight: '100vh',
            background: 'linear-gradient(135deg, #0f172a 0%, #1e293b 100%)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
        }}>
            <Card
                style={{ width: 400, borderRadius: 16, boxShadow: '0 25px 50px rgba(0,0,0,.3)' }}
                styles={{ body: { padding: 40 } }}
            >
                <div style={{ textAlign: 'center', marginBottom: 32 }}>
                    <div style={{ fontSize: 32, fontWeight: 800, color: '#6366f1', marginBottom: 4 }}>
                        PayDome
                    </div>
                    <Title level={4} style={{ margin: 0, color: '#334155' }}>Admin Console</Title>
                    <Text type="secondary">{subtitle}</Text>
                </div>

                {info && <Alert title={info} type="success" style={{ marginBottom: 16 }} />}
                {error && <Alert title={error} type="error" style={{ marginBottom: 16 }} />}

                {mode === 'login' && (
                    <Form onFinish={onLoginFinish} layout="vertical" requiredMark={false}>
                        <Form.Item name="email" rules={[{ required: true, type: 'email' }]}>
                            <Input
                                prefix={<MailOutlined />}
                                placeholder="Admin email"
                                size="large"
                            />
                        </Form.Item>
                        <Form.Item name="password" rules={[{ required: true }]} style={{ marginBottom: 8 }}>
                            <Input.Password
                                prefix={<LockOutlined />}
                                placeholder="Password"
                                size="large"
                            />
                        </Form.Item>
                        {resetEnabled && <div style={{ textAlign: 'right', marginBottom: 16 }}>
                            <Button
                                type="link"
                                size="small"
                                style={{ padding: 0 }}
                                onClick={() => { setError(''); setInfo(''); setMode('forgot'); }}
                            >
                                Forgot password?
                            </Button>
                        </div>}
                        <Form.Item style={{ marginBottom: 0 }}>
                            <Button
                                type="primary"
                                htmlType="submit"
                                size="large"
                                block
                                loading={loading}
                                style={{ background: '#6366f1', borderColor: '#6366f1', fontWeight: 600 }}
                            >
                                Sign In
                            </Button>
                        </Form.Item>
                    </Form>
                )}

                {mode === 'forgot' && (
                    <Form onFinish={onForgotFinish} layout="vertical" requiredMark={false} initialValues={{ email: resetEmail }}>
                        <Form.Item name="email" rules={[{ required: true, type: 'email', message: 'Enter a valid email' }]}>
                            <Input
                                prefix={<MailOutlined />}
                                placeholder="Admin email"
                                size="large"
                            />
                        </Form.Item>
                        <Form.Item style={{ marginBottom: 12 }}>
                            <Button
                                type="primary"
                                htmlType="submit"
                                size="large"
                                block
                                loading={loading}
                                style={{ background: '#6366f1', borderColor: '#6366f1', fontWeight: 600 }}
                            >
                                Send Reset Code
                            </Button>
                        </Form.Item>
                        <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                            <Button type="link" size="small" style={{ padding: 0 }} onClick={() => { setError(''); setMode('reset'); }}>
                                Already have a code?
                            </Button>
                            <Button type="link" size="small" style={{ padding: 0 }} onClick={() => { setError(''); setInfo(''); setMode('login'); }}>
                                Back to sign in
                            </Button>
                        </div>
                    </Form>
                )}

                {mode === 'reset' && (
                    <Form onFinish={onResetFinish} layout="vertical" requiredMark={false} initialValues={{ email: resetEmail }}>
                        <Form.Item name="email" rules={[{ required: true, type: 'email', message: 'Enter a valid email' }]}>
                            <Input
                                prefix={<MailOutlined />}
                                placeholder="Admin email"
                                size="large"
                            />
                        </Form.Item>
                        <Form.Item
                            name="code"
                            rules={[
                                { required: true, message: 'Enter the 6-digit code' },
                                { pattern: /^\d{6}$/, message: 'Code must be 6 digits' },
                            ]}
                        >
                            <Input
                                prefix={<KeyOutlined />}
                                placeholder="6-digit reset code"
                                maxLength={6}
                                size="large"
                            />
                        </Form.Item>
                        <Form.Item
                            name="newPassword"
                            rules={[
                                { required: true, message: 'Enter a new password' },
                                { min: 8, message: 'Password must be at least 8 characters' },
                            ]}
                        >
                            <Input.Password
                                prefix={<LockOutlined />}
                                placeholder="New password (min 8 characters)"
                                size="large"
                            />
                        </Form.Item>
                        <Form.Item style={{ marginBottom: 12 }}>
                            <Button
                                type="primary"
                                htmlType="submit"
                                size="large"
                                block
                                loading={loading}
                                style={{ background: '#6366f1', borderColor: '#6366f1', fontWeight: 600 }}
                            >
                                Reset Password
                            </Button>
                        </Form.Item>
                        <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                            <Button type="link" size="small" style={{ padding: 0 }} onClick={() => { setError(''); setMode('forgot'); }}>
                                Request new code
                            </Button>
                            <Button type="link" size="small" style={{ padding: 0 }} onClick={() => { setError(''); setInfo(''); setMode('login'); }}>
                                Back to sign in
                            </Button>
                        </div>
                    </Form>
                )}
            </Card>
        </div>
    );
}
